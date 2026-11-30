// FD3由实际Node消费者持有，Bun测试宿主仅接收普通stdout/stderr。
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"

assert.equal(process.versions.bun, undefined, "FD3 consumer must run in Node")
const [selected, root, bun, runtime, python] = process.argv.slice(2)
assert(["ready", "invalid", "occupied"].includes(selected), "Unknown ready fixture case")

async function childEnv(fd = "3", port = 0) {
  const data = mkdtempSync(path.join(root, ".cache/ready-node-fd-"))
  const child = spawn(bun, ["--no-env-file", path.join(root, "apps/gateway/src/main.ts")], {
    cwd: data, env: { PATH: "/usr/bin:/bin", PORT: String(port), KILLSTATA_READY_FD: fd, KILLSTATA_DATA_DIR: data, KILLSTATA_RUNTIME_DIR: runtime, KILLSTATA_PYTHON: python },
    stdio: ["ignore", "pipe", "pipe", "pipe"], timeout: 5000, killSignal: "SIGKILL",
  })
  let stdout = "", stderr = "", ipc = "", spawnError
  child.stdout.on("data", (b) => stdout += b.toString()); child.stderr.on("data", (b) => stderr += b.toString())
  child.stdio[3].on("data", (b) => ipc += b.toString())
  child.on("error", (e) => { spawnError = e })
  const closed = new Promise((resolve) => child.once("close", (code) => resolve(code)))
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM")
    const timer = setTimeout(() => child.kill("SIGKILL"), 3000)
    await closed; clearTimeout(timer); rmSync(data, { recursive: true, force: true })
  }
  const wait = async () => {
    const started = Date.now()
    while (!ipc.includes("\n")) {
      if (spawnError) throw spawnError
      assert(child.exitCode === null && child.signalCode === null, "Gateway exited before ready")
      assert(Date.now() - started <= 3000, "Gateway did not send ready IPC")
      await sleep(20)
    }
    return JSON.parse(ipc.trim())
  }
  return { child, closed, stop, wait, output: () => ({ stdout, stderr, ipc }) }
}

if (selected === "ready") {
  const fixture = await childEnv()
  try {
    const ready = await fixture.wait()
    assert.equal(ready.schema, "killstata_gateway_ready"); assert.equal(ready.version, 1); assert.equal(ready.pid, fixture.child.pid)
    assert.match(ready.origin, /^http:\/\/127\.0\.0\.1:\d+$/)
    assert.equal(new URL(ready.launchUrl).origin, ready.origin)
    assert.equal((await fetch(ready.origin + "/api/health")).status, 401)
    assert.equal((await fetch(ready.launchUrl, { redirect: "manual" })).status, 302)
    assert.equal((await fetch(ready.launchUrl, { redirect: "manual" })).status, 401)
    assert.equal(fixture.output().ipc.trim().split("\n").length, 1)
  } finally { await fixture.stop() }
} else if (selected === "invalid") {
  for (const fd of ["1", "bad", "3.5"]) {
    const fixture = await childEnv(fd)
    try {
      assert.notEqual(await fixture.closed, 0)
      assert.match(fixture.output().stderr, /ready.*FD/i)
      assert(!fixture.output().stdout.includes("http://"), "Invalid FD printed a startup URL")
    } finally { await fixture.stop() }
  }
} else {
  const occupied = createServer((_request, response) => response.end("original-listener"))
  await new Promise((resolve) => occupied.listen(0, "127.0.0.1", resolve))
  const port = occupied.address().port, fixture = await childEnv("3", port)
  try {
    assert.notEqual(await fixture.closed, 0); assert.equal(fixture.output().ipc, "")
    assert.equal(await (await fetch(`http://127.0.0.1:${port}`)).text(), "original-listener")
  } finally {
    await fixture.stop(); occupied.closeAllConnections(); await new Promise((resolve) => occupied.close(resolve))
  }
}
console.log(JSON.stringify({ case: selected, passed: true, host: "node" }))
