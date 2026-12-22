import type {
  FastifyReply,
  FastifyRequest,
  FastifyServerOptions,
} from "fastify"
import { LogController } from "fastify"

// Privacy rule: logs never contain client addresses, hosts, headers, URLs,
// bodies or anything else a client sent. Error messages can quote all of these.

export interface ErrorDescription {
  code?: string
  stack?: string
  statusCode: number
  type: string
}

function isErrorStatus(status: unknown): status is number {
  return typeof status === "number" && status >= 400 && status <= 599
}

/**
 * As Fastify's default: the error's `statusCode`, its `status`, the status
 * already set on the reply, or 500.
 */
export function errorStatus(error: unknown, replyStatus?: number): number {
  const { status, statusCode } = (error ?? {}) as {
    status?: unknown
    statusCode?: unknown
  }

  return [statusCode, status, replyStatus].find(isErrorStatus) ?? 500
}

/** An error to be logged with the status it was answered with. */
export class AnsweredError {
  constructor(
    readonly error: unknown,
    readonly statusCode: number,
  ) {}
}

/** What may be logged about an error: never its message. */
export function describeError(
  error: unknown,
  statusCode = errorStatus(error),
): ErrorDescription {
  if (!(error instanceof Error)) return { type: typeof error, statusCode }

  const { code } = error as { code?: unknown }
  const stack = statusCode >= 500 ? stackFrames(error) : undefined

  return {
    type: error.constructor?.name ?? "Error",
    ...(typeof code === "string" && { code }),
    statusCode,
    ...(stack && { stack }),
  }
}

/**
 * The stack without its `name: message` header. A message can span lines and
 * imitate a frame, so if the exact header is not there, nothing is kept.
 */
function stackFrames({ message, name, stack }: Error): string | undefined {
  const header = message ? `${name}: ${message}\n` : `${name}\n`

  if (!stack?.startsWith(header)) return undefined

  return stack
    .slice(header.length)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("at "))
    .join("\n")
}

class PrivateLogController extends LogController {
  constructor() {
    super({ disableRequestLogging: true })
  }

  // The default line quotes the URL, and is not covered by disableRequestLogging.
  override headersAlreadySent(
    _error: Error,
    _request: FastifyRequest,
    reply: FastifyReply,
  ) {
    reply.log.warn("reply was already sent")
  }
}

export function loggingOptions(level: string) {
  return {
    logController: new PrivateLogController(),
    logger: {
      level,
      serializers: {
        // Fastify's type demands the message and stack that are left out here.
        err: (error: unknown) =>
          (error instanceof AnsweredError
            ? describeError(error.error, error.statusCode)
            : describeError(error)) as Required<ErrorDescription> & {
            message: string
          },
        req: (request: FastifyRequest) => ({
          method: request.method,
          route: request.routeOptions?.url,
        }),
      },
      hooks: {
        // Without a message of its own, a line gets the error's message.
        // Never pass error text as the message: log.error(err, err.message)
        // would leak it, because this hook leaves given messages alone.
        logMethod(args, method) {
          const [first, message] = args as unknown[]
          const hasError =
            first instanceof Error ||
            (first as { err?: unknown } | null | undefined)?.err !== undefined

          if (hasError && message === undefined) {
            method.apply(this, [first, "error"] as unknown as typeof args)
          } else {
            method.apply(this, args)
          }
        },
      },
    },
  } satisfies FastifyServerOptions
}
