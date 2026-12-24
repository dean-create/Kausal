import { randomBytes, timingSafeEqual } from "node:crypto"
import { createConnection, createServer } from "node:net"

export type ReopenAddress = { port: number; key: string }

export function isReopenAddress(value: unknown): value is ReopenAddress {
  if (!value || typeof value !== "object") return false
  const { port, key } = value as ReopenAddress
  return Number.isSafeInteger(port) && port > 0 && port <= 65535 && typeof key === "string" && /^[a-f0-9]{64}$/.test(key)
}

// This channel asks the lock owner to open its own browser. It never returns a launch URL.
export async function serveReopen(open: () => Promise<boolean>) {
  const secret = randomBytes(32).toString("hex")
  const expected = Buffer.from(`${secret}\n`)
  let pending: Promise<boolean> | undefined
  const server = createServer((socket) => {
    let body = Buffer.alloc(0)
    socket.setTimeout(3000, () => socket.destroy())
    socket.on("error", () => socket.destroy())
    socket.on("data", (chunk: Buffer) => {
      if (body.length + chunk.length > expected.length) { socket.destroy(); return }
      body = Buffer.concat([body, chunk])
      if (body.length < expected.length) return
      if (!timingSafeEqual(body, expected)) { socket.destroy(); return }
      pending ??= open().catch(() => false).finally(() => { pending = undefined })
      void pending.then((ok) => socket.end(ok ? "opened\n" : "unavailable\n"))
    })
  })
  server.maxConnections = 8
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve() })
  })
  const address = server.address()
  if (!address || typeof address === "string") { server.close(); throw new Error("本机启动通信未就绪。") }
  return { address: { port: address.port, key: secret }, close: () => server.close() }
}

export function requestReopen(address: ReopenAddress): Promise<boolean> {
  if (!isReopenAddress(address)) return Promise.resolve(false)
  return new Promise((resolve) => {
    const socket = createConnection({ host: "127.0.0.1", port: address.port }, () => socket.write(`${address.key}\n`))
    let response = ""
    socket.setTimeout(4500, () => socket.destroy())
    socket.on("data", (chunk: Buffer) => {
      if (response.length + chunk.length > 16) { socket.destroy(); return }
      response += chunk.toString("ascii")
    })
    socket.on("error", () => socket.destroy())
    socket.on("close", () => resolve(response === "opened\n"))
  })
}
