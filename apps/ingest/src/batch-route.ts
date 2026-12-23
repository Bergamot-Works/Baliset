import cors from "@fastify/cors"
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify"
import { z } from "zod"

import { EventWriteError, type EventWriter } from "@baliset/clickhouse"

import type { Rejection } from "./check-batch"
import type { KeyAccess, KeyStore } from "./keys"

import { checkBatch } from "./check-batch"
import { answerError } from "./error-handlers"
import { errorStatus } from "./logging"

// The version of the contract is part of the media type, not of the path.
const MEDIA_TYPE = "application/vnd.baliset.v1+json"
const MAX_BODY_BYTES = 1024 * 1024
const MAX_EVENTS = 500
const RETRY_AFTER_SECONDS = 5

const statusCodes = {
  body_too_large: 413,
  invalid_body: 400,
  invalid_json: 400,
  invalid_key: 401,
  method_not_allowed: 405,
  too_many_events: 413,
  unavailable: 503,
  unsupported_media_type: 415,
}

type BatchErrorCode = keyof typeof statusCodes

class BatchError extends Error {
  override name = "BatchError"

  constructor(
    readonly code: BatchErrorCode,
    /** `cause` is logged in place of this error. */
    options?: ErrorOptions,
  ) {
    super(code, options)
  }
}

// What Fastify itself refuses before the handler runs.
const fastifyErrorCodes: Record<number, BatchErrorCode> = {
  400: "invalid_body",
  413: "body_too_large",
  415: "unsupported_media_type",
}

function handleBatchError(
  error: unknown,
  request: FastifyRequest,
  reply: FastifyReply,
) {
  if (!(error instanceof BatchError)) {
    const statusCode = errorStatus(error, reply.statusCode)

    // Fastify refuses an unknown media type itself.
    if (statusCode === 415) reply.header("accept-post", MEDIA_TYPE)

    answerError(
      error,
      statusCode,
      request,
      reply,
      fastifyErrorCodes[statusCode],
    )
    return
  }

  const { cause = error, code } = error

  if (code === "method_not_allowed") reply.header("allow", "POST")
  if (code === "invalid_key") reply.header("www-authenticate", "Bearer")
  if (code === "unsupported_media_type") {
    reply.header("accept-post", MEDIA_TYPE)
  }
  if (code === "unavailable") reply.header("retry-after", RETRY_AFTER_SECONDS)

  answerError(cause, statusCodes[code], request, reply, code)
}

const unavailable = (cause: unknown) => {
  throw new BatchError("unavailable", { cause })
}

const UTF8 = new TextDecoder("utf-8", { fatal: true })

// The events are checked one by one, so that a bad one is rejected alone.
const Batch = z.strictObject({ events: z.array(z.unknown()).min(1) })

const ACCESS = "keyAccess"

interface BatchRouteOptions {
  keys: KeyStore
  /** Whether the stores can take events. Until then, every batch gets 503. */
  ready: () => Promise<boolean>
  writer: EventWriter
}

/** `POST /events`, with its own body parser, error codes and CORS headers. */
export async function batchRoute(
  app: FastifyInstance,
  { keys, ready, writer }: BatchRouteOptions,
) {
  app.setErrorHandler(handleBatchError)

  // Only our media type, and without Fastify's guard against `__proto__` and
  // `constructor.prototype`, which would refuse the whole batch: checkBatch
  // rejects just the event. So never merge a body into another object.
  app.removeAllContentTypeParsers()
  app.addContentTypeParser(
    MEDIA_TYPE,
    { parseAs: "buffer" },
    async (_request: FastifyRequest, body: Buffer): Promise<unknown> => {
      try {
        // Decoded here because Fastify would replace invalid bytes silently.
        return JSON.parse(UTF8.decode(body))
      } catch {
        // The parser's own message quotes the body.
        throw new BatchError("invalid_json")
      }
    },
  )

  // Its hook comes before the key check: a preflight request has no key, and
  // refusals need the headers too.
  await app.register(cors, {
    allowedHeaders: ["Authorization", "Content-Type"],
    exposedHeaders: ["Retry-After"],
    methods: ["POST"],
    origin: "*",
  })

  app.decorateRequest(ACCESS, null)

  async function checkReady() {
    if (!(await ready())) throw new BatchError("unavailable")
  }

  async function checkAccess(request: FastifyRequest) {
    const { authorization, ...headers } = request.headers
    const key = /^Bearer +(\S+)$/i.exec(authorization ?? "")?.[1]
    const access = key && (await keys.find(key).catch(unavailable))

    if (!access) throw new BatchError("invalid_key")

    const encoding = headers["content-encoding"] ?? "identity"

    // Fastify refuses other types itself, but not a missing one without a body.
    if (!headers["content-type"] || encoding.toLowerCase() !== "identity") {
      throw new BatchError("unsupported_media_type")
    }

    request.setDecorator<KeyAccess>(ACCESS, access)
  }

  const options = {
    bodyLimit: MAX_BODY_BYTES,
    // These run before the body is read.
    onRequest: [checkReady, checkAccess],
    // The plugin's prefix is the whole path: no `/events/`.
    prefixTrailingSlash: "no-slash" as const,
  }

  // Refused before the body is read too. HEAD comes with GET.
  app.route({
    method: ["GET", "PUT", "PATCH", "DELETE"],
    url: "/",
    prefixTrailingSlash: "no-slash",
    onRequest: async () => {
      throw new BatchError("method_not_allowed")
    },
    handler: async () => {},
  })

  app.post("/", options, async (request, reply) => {
    const body = Batch.safeParse(request.body)

    if (!body.success) throw new BatchError("invalid_body")
    if (body.data.events.length > MAX_EVENTS) {
      throw new BatchError("too_many_events")
    }

    const { events, indexes, rejected } = checkBatch(body.data.events, {
      ...request.getDecorator<KeyAccess>(ACCESS),
      receivedAt: new Date(),
    })
    const refused = await writer.write(events).catch((error: unknown) => {
      // Anything else is a bug.
      if (error instanceof EventWriteError) return unavailable(error)
      throw error
    })

    const unstorable = refused.map((position) => indexes[position]!)

    if (unstorable.length > 0) {
      // checkBatch should have rejected these.
      request.log.error({ indexes: unstorable }, "ClickHouse refused events")
    }

    reply.type(`${MEDIA_TYPE}; charset=utf-8`)

    return {
      accepted: events.length - unstorable.length,
      rejected: [
        ...rejected,
        ...unstorable.map((index): Rejection => ({
          index,
          code: "unstorable_event",
        })),
      ].sort((a, b) => a.index - b.index),
    }
  })
}
