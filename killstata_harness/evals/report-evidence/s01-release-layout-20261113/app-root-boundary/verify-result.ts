// 对已记录的实际 command/exec 结果做严格断言；不启动 Provider。
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"

const dir = import.meta.dir
const r = JSON.parse(readFileSync(path.join(dir, "result.json"), "utf8"))
assert.equal(r.status, "completed")
assert.equal(r.providerCalls, 0)
assert.equal(r.gateway.ready, true)
assert.deepEqual(r.gateway.warnings, [])
assert.equal(r.originalUnchanged, true)
const commandRows = r.rows.filter((x: any) => Array.isArray(x.command))
assert.equal(commandRows.length, 36)
const select = (phase: string, prefix: string) => r.rows.filter((x: any) => x.phase === phase && x.name.startsWith(prefix))
for (const phase of ["baseline", "candidate"]) {
  const targets = [...select(phase, "read:"), ...select(phase, "write:")]
  assert.equal(targets.length, 8)
  for (const row of targets) {
    if (phase === "baseline") assert.equal(row.exitCode, 0)
    else { assert.equal(row.exitCode, 1); assert.match(row.stderr, /Operation not permitted/); assert.equal(row.stdout, "") }
  }
  const hashes = select(phase, "hash:")
  assert.equal(hashes.length, 4)
  for (const row of hashes) assert.equal(row.changed, phase === "baseline")
  const positives = select(phase, "positive:")
  assert.equal(positives.length, 6)
  for (const row of positives) assert.equal(row.exitCode, 0)
  for (const row of select(phase, "positive:python")) assert.equal(row.stdout.trim(), "python-engine-libs-ok 2")
  const negatives = select(phase, "negative:")
  assert.equal(negatives.length, 4)
  for (const row of negatives) { assert.equal(row.exitCode, 1); assert.match(row.stderr, /Operation not permitted/) }
}
for (const [rel, expected] of Object.entries(r.originalBefore)) {
  const actual = createHash("sha256").update(readFileSync(path.join(r.original, rel))).digest("hex")
  assert.equal(actual, expected)
}
assert.equal(existsSync(path.dirname(r.app)), false)
assert.equal(existsSync(r.data), false)
const summary = { status: "passed", commandCalls: 36, baselineTargetAccessAllowed: 8, baselineTargetWritesChangedHash: 4, candidateTargetAccessDenied: 8, candidateTargetHashesUnchanged: 4, pythonSkillBunPositiveCalls: 12, copiedSkillConfigWriteDenials: 8, originalTargetAndManifestHashesUnchanged: true, fixturesRemoved: true, providerCalls: 0 }
writeFileSync(path.join(dir, "verification.json"), JSON.stringify(summary, null, 2) + "\n")
console.log(JSON.stringify(summary))
