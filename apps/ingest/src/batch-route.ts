import { METHODS } from "node:http"

import cors from "@fastify/cors"
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify"
import { z } from "zod"

import { EventWriteError, type EventWriter } from "@baliset/clickhouse"

import type { Rejection } from "./check-batch"
import type { KeyAccess, KeyStore } from "./keys"
import type { PlanStore } from "./plans"

import { checkBatch } from "./check-batch"
import { answerError } from "./error-handlers"
import { errorStatus } from "./logging"

// The version of the contract is part of the media type, not of the path.
const MEDIA_TYPE = "application/vnd.baliset.v1+json"
const MAX_BODY_BYTES = 1024 * 1024
const MAX_EVENTS = 500
const RETRY_AFTER_SECONDS = 5
// Batches are held in memory until ClickHouse has written them, so this bounds
// their bodies. A batch takes about five times its body: with 200 MiB a process
// reached 1.4 GiB, and with 64 MiB it ran out of a 256 MiB heap. Uploads are not
// counted, so slow ones cannot use up the room.
const MAX_BYTES_IN_PROGRESS = 32 * MAX_BODY_BYTES
// What a request takes besides its body, so that small ones are bounded too.
const MIN_BATCH_BYTES = 16 * 1024
// All that Node can receive, to refuse with 405. OPTIONS is CORS's, HEAD comes
// with GET, and CONNECT never reaches a route.
const OTHER_METHODS = METHODS.filter(
  (method) => !["CONNECT", "HEAD", "OPTIONS", "POST"].includes(method),
)

const statusCodes = {
  body_too_large: 413,
  invalid_body: 400,
  invalid_json: 400,
  invalid_key: 401,
  method_not_allowed: 405,
  not_acceptable: 406,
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

/** Whether an `Accept` header allows our answer (RFC 9110, 12.5.1). */
function acceptsAnswer(header: string | undefined) {
  if (header === undefined) return true

  const qualities = new Map(
    // A quoted parameter value can hold a comma or a semicolon. The closing quote
    // is optional so that the pattern cannot fail and be retried at every quote.
    header
      .replace(/"(?:[^"\\]|\\.)*"?/g, '""')
      .split(",")
      .map((range) => {
        const [type, ...parameters] = range
          .split(";")
          .map((part) => part.trim().toLowerCase())
        const quality = parameters.find((part) => part.startsWith("q="))

        return [type, quality ? Number(quality.slice(2)) : 1]
      }),
  )
  // The most specific range that matches decides.
  const quality =
    qualities.get(MEDIA_TYPE) ??
    qualities.get("application/*") ??
    qualities.get("*/*") ??
    0

  return quality > 0
}

const UTF8 = new TextDecoder("utf-8", { fatal: true })

// The events are checked one by one, so that a bad one is rejected alone.
const Batch = z.strictObject({ events: z.array(z.unknown()).min(1) })

const ACCESS = "keyAccess"
const BODY_BYTES = "bodyBytes"

interface BatchRouteOptions {
  keys: KeyStore
  /** Resolves the project plan once for each request. */
  plans: PlanStore
  /** Bytes of request bodies that are checked or written at once. */
  maxBytesInProgress?: number
  /** Whether the stores can take events. Until then, every batch gets 503. */
  ready: () => Promise<boolean>
  writer: EventWriter
}

/** `POST /events`, with its own body parser, error codes and CORS headers. */
export async function batchRoute(
  app: FastifyInstance,
  {
    keys,
    plans,
    maxBytesInProgress = MAX_BYTES_IN_PROGRESS,
    ready,
    writer,
  }: BatchRouteOptions,
) {
  app.setErrorHandler(handleBatchError)

  // Only our media type, and without Fastify's guard against `__proto__` and
  // `constructor.prototype`, which would refuse the whole batch: checkBatch
  // rejects just the event. So never merge a body into another object.
  app.removeAllContentTypeParsers()
  app.addContentTypeParser(
    MEDIA_TYPE,
    { parseAs: "buffer" },
    async (request: FastifyRequest, body: Buffer): Promise<unknown> => {
      request.setDecorator<number>(BODY_BYTES, body.length)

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
    // Browsers send some `Accept` values without asking, but not all.
    allowedHeaders: ["Accept", "Authorization", "Content-Type"],
    exposedHeaders: ["Retry-After", "Accept-Post"],
    methods: ["POST"],
    origin: "*",
    // Its refusal of an incomplete preflight is plain text.
    strictPreflight: false,
  })

  app.decorateRequest(ACCESS, null)
  app.decorateRequest(BODY_BYTES, 0)

  let bytesInProgress = 0

  async function checkReady() {
    if (!(await ready())) throw new BatchError("unavailable")
  }

  async function requireAccess(request: FastifyRequest) {
    const { authorization } = request.headers
    const key = /^Bearer +(\S+)$/i.exec(authorization ?? "")?.[1]
    const access = key && (await keys.find(key).catch(unavailable))

    if (!access) throw new BatchError("invalid_key")

    request.setDecorator<KeyAccess>(ACCESS, access)
  }

  async function checkAccess(request: FastifyRequest) {
    await requireAccess(request)

    const { headers } = request
    const encoding = headers["content-encoding"] ?? "identity"

    // Fastify refuses other types itself, but not a missing one without a body.
    if (!headers["content-type"] || encoding.toLowerCase() !== "identity") {
      throw new BatchError("unsupported_media_type")
    }
  }

  async function checkPlan(request: FastifyRequest) {
    const { projectId } = request.getDecorator<KeyAccess>(ACCESS)
    return plans.find(projectId).catch(unavailable)
  }

  // Not before the body is read, so that an unknown version gets 415 first.
  async function checkAccept(request: FastifyRequest) {
    if (!acceptsAnswer(request.headers.accept)) {
      throw new BatchError("not_acceptable")
    }
  }

  const options = {
    bodyLimit: MAX_BODY_BYTES,
    // These run before the body is read.
    onRequest: [checkReady, checkAccess],
    preHandler: checkAccept,
    // The plugin's prefix is the whole path: no `/events/`.
    prefixTrailingSlash: "no-slash" as const,
  }

  // The framework knows only some, and would answer 404 to the rest.
  for (const method of OTHER_METHODS) {
    if (!app.supportedMethods.includes(method)) app.addHttpMethod(method)
  }

  // Refused before the body is read too.
  app.route({
    method: OTHER_METHODS,
    url: "/",
    prefixTrailingSlash: "no-slash",
    onRequest: async () => {
      throw new BatchError("method_not_allowed")
    },
    handler: async () => {},
  })

  // Apart from the handler, so that nothing there holds on to the parsed body:
  // it takes as much memory as the checked events, until the batch is written.
  function takeBatch(request: FastifyRequest, bytes: number) {
    const body = Batch.safeParse(request.body)

    request.body = undefined

    if (!body.success) throw new BatchError("invalid_body")
    if (body.data.events.length > MAX_EVENTS) {
      throw new BatchError("too_many_events")
    }
    if (bytesInProgress + bytes > maxBytesInProgress) {
      throw new BatchError("unavailable")
    }

    // Taken before any wait, which must not move an event out of the window.
    return {
      inputs: body.data.events,
      receivedAt: new Date(),
    }
  }

  app.post("/", options, async (request, reply) => {
    const bytes = Math.max(
      request.getDecorator<number>(BODY_BYTES),
      MIN_BATCH_BYTES,
    )
    const { inputs, receivedAt } = takeBatch(request, bytes)

    // Counted from here: the batch stays in memory until it is written.
    bytesInProgress += bytes

    try {
      // The key and the gate again: the body can have taken a while to arrive.
      await requireAccess(request)
      await checkReady()

      const match = await checkPlan(request)
      const { events, indexes, rejected, metadata, heldIndexes } = checkBatch(
        inputs,
        {
          match,
          ...request.getDecorator<KeyAccess>(ACCESS),
          receivedAt,
        },
      )

      const refused = await writer
        .write(events, metadata)
        .catch((error: unknown) => {
          // Anything else is a bug.
          if (error instanceof EventWriteError) return unavailable(error)
          throw error
        })
      const unstorable = refused.map((position) => indexes[position]!)

      if (unstorable.length > 0) {
        // checkBatch should have rejected these.
        request.log.error({ indexes: unstorable }, "ClickHouse refused events")
      }

      const refusedIndexes = new Set(unstorable)
      const quarantined = heldIndexes.filter(
        (index) => !refusedIndexes.has(index),
      )
      reply.type(`${MEDIA_TYPE}; charset=utf-8`)

      return {
        accepted: indexes.length - unstorable.length,
        ...(quarantined.length && { quarantined }),
        rejected: [
          ...rejected,
          ...unstorable.map((index): Rejection => ({
            index,
            code: "unstorable_event",
          })),
        ].sort((a, b) => a.index - b.index),
      }
    } finally {
      bytesInProgress -= bytes
    }
  })
}
