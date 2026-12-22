import { type AddressInfo, connect, createServer, type Socket } from "node:net"

import { sql } from "kysely"
import { afterEach, describe, expect, it, vi } from "vitest"

import { createDb } from "./client"

const databaseUrl = process.env["DATABASE_URL"]

const cleanups: (() => Promise<unknown>)[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function open(...args: Parameters<typeof createDb>) {
  const db = createDb(...args)
  cleanups.push(() => db.destroy())
  return db
}

describe("connect deadline", () => {
  it("gives up on a server that accepts but never answers", async () => {
    const sockets: Socket[] = []
    const server = createServer((socket) => sockets.push(socket))
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", () => resolve()),
    )
    cleanups.push(async () => {
      for (const socket of sockets) socket.destroy()
      server.close()
    })
    const { port } = server.address() as AddressInfo
    const db = open(`postgres://u:p@127.0.0.1:${port}/d`, {
      connectTimeoutMs: 100,
    })
    await expect(sql`select 1`.execute(db)).rejects.toThrow(/timeout/i)
  })
})

describe.skipIf(!databaseUrl)("against Postgres", () => {
  it("gives up on a slow query and does not reuse its connection", async () => {
    const db = open(databaseUrl ?? "", { queryTimeoutMs: 500 })
    await expect(sql`select pg_sleep(5)`.execute(db)).rejects.toThrow(
      /timeout/i,
    )
    const { rows } = await sql`select 1 as one`.execute(db)
    expect(rows).toEqual([{ one: 1 }])
  })

  it("reuses the connection after a query that finished in time", async () => {
    const db = open(databaseUrl ?? "", { queryTimeoutMs: 5000 })
    const pid = async () =>
      (await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(db))
        .rows[0]?.pid
    const first = await pid()
    await expect(sql`select 1 / 0`.execute(db)).rejects.toThrow(/division/)
    expect(await pid()).toBe(first)
  })

  it("rejects a query whose connection drops, without crashing the process", async () => {
    const target = new URL(databaseUrl ?? "")
    const sockets: Socket[] = []
    const proxy = createServer((socket) => {
      const upstream = connect(Number(target.port || 5432), target.hostname)
      for (const end of [socket, upstream]) end.on("error", () => undefined)
      socket.pipe(upstream).pipe(socket)
      sockets.push(socket, upstream)
    })
    await new Promise<void>((resolve) =>
      proxy.listen(0, "127.0.0.1", () => resolve()),
    )
    const dropConnections = () => {
      for (const socket of sockets.splice(0)) socket.destroy()
    }
    cleanups.push(async () => {
      dropConnections()
      proxy.close()
    })
    const uncaught = vi.fn()
    // Vitest's own listeners would fail the run before the assertion below.
    const listeners = process.listeners("uncaughtException")
    process.removeAllListeners("uncaughtException")
    process.on("uncaughtException", uncaught)
    cleanups.push(async () => {
      process.removeListener("uncaughtException", uncaught)
      for (const listener of listeners) {
        process.on("uncaughtException", listener)
      }
    })

    const viaProxy = new URL(target)
    viaProxy.hostname = "127.0.0.1"
    viaProxy.port = String((proxy.address() as AddressInfo).port)
    const db = open(viaProxy.toString())
    await sql`select 1`.execute(db)
    const query = expect(sql`select pg_sleep(2)`.execute(db)).rejects.toThrow(
      /terminated/i,
    )
    await new Promise((resolve) => setTimeout(resolve, 100))
    dropConnections()
    await query
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(uncaught).not.toHaveBeenCalled()

    const { rows } = await sql`select 1 as one`.execute(db)
    expect(rows).toEqual([{ one: 1 }])
  })

  it("reports a lost idle connection to the given handler only", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined)
    const onIdleError = vi.fn()
    const db = open(databaseUrl ?? "", { onIdleError })
    const other = open(databaseUrl ?? "")
    const { rows } = await sql<{ pid: number }>`
      select pg_backend_pid() as pid
    `.execute(db)
    await sql`select pg_terminate_backend(${rows[0]?.pid}::int)`.execute(other)
    await vi.waitFor(() => expect(onIdleError).toHaveBeenCalledOnce(), 5000)
    expect(onIdleError).toHaveBeenCalledWith(expect.any(Error))
    expect(log).not.toHaveBeenCalled()
  })
})
