import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"

const dir = import.meta.dir, root = path.resolve(dir, "../../../../..")
const load = (rel: string) => JSON.parse(readFileSync(path.join(dir, rel), "utf8"))
const log = (rel: string) => readFileSync(path.join(dir, rel), "utf8")
assert.match(log("red-pinned.log"), /6 pass\s+6 fail/)
assert.match(log("runtime-red.log"), /14 pass\s+4 fail/)
assert.match(log("runtime-green.log"), /18 pass\s+0 fail/)
assert.match(log("related-runtime.log"), /56 pass\s+0 fail/)
assert.match(log("overlap-red.log"), /18 pass\s+1 fail/)
assert.match(log("overlap-red.log"), /Cannot redefine key/)
assert.match(log("related-overlap.log"), /57 pass\s+0 fail/)
const final = load("final-overlap-green/commands.json")
assert.equal(final.modelRequests, 0); assert.deepEqual(final.cleaned, { base: true, temp: true })
assert.equal(existsSync(final.app), false); assert.equal(existsSync(final.data), false); assert.equal(existsSync(final.temporaryRuntime), false)
const calls = final.records.filter((r: any) => r.command)
assert.equal(calls.length, 44)
assert.equal(calls.filter((r: any) => r.exitCode === 0).length, 12)
assert.equal(calls.filter((r: any) => r.exitCode !== 0).length, 32)
for (const r of calls.filter((r: any) => r.exitCode !== 0)) assert.match(r.stderr, /Operation not permitted/)
const protectedHashes = final.records.filter((r: any) => r.target || r.control || r.overlapControl)
assert.equal(protectedHashes.length, 12)
assert(protectedHashes.every((r: any) => r.beforeSha256 === r.afterSha256))
for (const kind of ["app", "runtime"]) {
  const m = load(`isolated-${kind}-root-mutation-summary.json`)
  assert.equal(m.status, "passed"); assert.equal(m.exitCode, 1); assert.equal(m.controlFileWritesChangedHash, 4)
  assert.equal(m.modelRequests, 0); assert.equal(m.productionUnchanged, true); assert.equal(m.sourceFixtureRemoved, true)
  assert.match(log(`isolated-${kind}-root-mutation.log`), /14 pass\s+4 fail/)
}
const bunMutation = load("isolated-bun-exception-mutation-summary.json")
assert.equal(bunMutation.status, "passed"); assert.equal(bunMutation.exitCode, 1)
assert.equal(bunMutation.productionUnchanged, true); assert.equal(bunMutation.sourceFixtureRemoved, true)
assert.match(log("isolated-bun-exception-mutation.log"), /18 pass\s+1 fail/)
assert.match(log("isolated-bun-exception-mutation.log"), /Cannot redefine key/)
const pins = load("final-overlap-green/source-pins.json")
for (const rel of ["apps/gateway/src/codex-home.ts", "packages/codex-client/test/tmp-app-boundary.test.ts"]) {
  assert.equal(createHash("sha256").update(readFileSync(path.join(root, rel))).digest("hex"), pins[rel])
}
const original = JSON.parse(readFileSync(path.join(dir, "../result.json"), "utf8"))
for (const [rel, expected] of Object.entries(original.originalBefore)) assert.equal(createHash("sha256").update(readFileSync(path.join(original.original, rel))).digest("hex"), expected)
const summary = { status: "passed", appInitialRed: "6 pass / 6 fail", runtimeInitialRed: "14 pass / 4 fail", overlapInitialRed: "18 pass / 1 fail: Cannot redefine key", regression: "19 pass / 0 fail: included in related run", related: "57 pass / 0 fail", isolatedMutations: { appAtRuntimeFix: "14 pass / 4 fail", runtimeAtRuntimeFix: "14 pass / 4 fail", finalBunException: "18 pass / 1 fail" }, commandCalls: 44, positiveCalls: 12, deniedCalls: 32, protectedHashesUnchanged: 12, sourcePins: { codexHome: pins["apps/gateway/src/codex-home.ts"], test: pins["packages/codex-client/test/tmp-app-boundary.test.ts"] }, originalArtifactUnchanged: true, fixturesRemoved: true, providerCalls: 0, excludedEvidence: ["mutation.log: shared-source mutation was restored but not accepted", "isolated-config-mutation-setup-failure.log", "isolated-config-mutation-path-setup-failure.log"] }
writeFileSync(path.join(dir, "verification.json"), JSON.stringify(summary, null, 2) + "\n")
console.log(JSON.stringify(summary))
