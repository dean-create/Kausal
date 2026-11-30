import { expect, test } from "bun:test"
import { observeOciCpu, ociCreateArgs } from "./oci-offline-canary"

const IMAGE = `sha256:${"1".repeat(64)}`
const ID = "479a6b18-8878-4b2f-a238-fc4684f0d85c"

test("fixed OCI arguments do not attach the repository or allow a movable image tag", () => {
  const args = ociCreateArgs("desktop-linux", IMAGE, ID, "boundary")
  expect(args).toContain("--read-only")
  expect(args).toContain("--cap-drop=ALL")
  expect(args).toContain("--network=none")
  expect(args).toContain("--pull=never")
  expect(args).toContain("--user=1000:1000")
  expect(args).toContain("--pids-limit=16")
  expect(args.some(arg => arg.startsWith("--tmpfs=/app:ro,"))).toBe(true)
  expect(args.some(arg => arg.startsWith("--mount") || arg.startsWith("--volume") || arg === "--privileged")).toBe(false)
  expect(() => ociCreateArgs("desktop-linux", "image:latest", ID, "boundary")).toThrow()
  expect(() => ociCreateArgs("--context=remote", IMAGE, ID, "cpu")).toThrow()
})

test("normal exit, killed client, OOM, missing soft marker or uncleared container cannot certify CPU", () => {
  const frame = (event: string, cpuSeconds: number | null) => ({ schema: "killstata_offline_resource_canary", version: 1, mode: "cpu", attempted: true, childCreated: false, childWaited: false, childExitCode: null,
    bytes: null, soft: 1, hard: 2, event, result: null, reason: event === "armed" ? "limit_armed" : "soft_signal", cpuSeconds })
  const lines = [frame("armed", null), frame("soft", 0.999)].map(value => JSON.stringify(value)).join("\n") + "\n"
  const run = { status: 137, exitCode: 137, oomKilled: false, cleanup: true, stdout: lines, error: false }
  expect(observeOciCpu(run)).toBe(true)
  for (const mutation of [{ exitCode: 0 }, { status: null, error: true }, { oomKilled: true }, { cleanup: false }, { stdout: JSON.stringify(frame("armed", null)) }, { stdout: lines + "{}\n" }]) {
    expect(observeOciCpu({ ...run, ...mutation })).toBe(false)
  }
})
