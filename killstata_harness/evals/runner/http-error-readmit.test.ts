import { expect, test } from "bun:test"
import * as fs from "node:fs"
import path from "node:path"
import { createHash } from "node:crypto"
import type { BudgetSnapshot } from "./budget"

const ROOT = path.resolve(import.meta.dir, "../.."), entry = path.join(import.meta.dir, "http-error-readmit.ts"), cache = path.resolve(import.meta.dir, "../..", ".cache/http-error-cli-main-test")
async function api() { expect(fs.existsSync(entry), "HTTP error operator is missing").toBe(true); return import("./http-error-readmit") }
const valid = ["--readmit-approved", "--target", "deepseek", "--manifest", "m.json", "--approval", "a.json", "--authorization", "r.json", "--reviewed-sha256", "a".repeat(64)]
test("精确CLI只接固定deepseek与M/A/R/S，不接受重复/未知/越权参数", async () => {
  const s = await api(), parsed = s.parseHttpErrorReadmitCLI(valid)
  expect(parsed).toEqual({ target: "deepseek", manifestPath: path.resolve("m.json"), approvalPath: path.resolve("a.json"), authorizationPath: path.resolve("r.json"), reviewedManifestSHA256: "a".repeat(64) })
  for (const args of [[], valid.slice(1), [...valid, "--owner", "arbitrary"], [...valid, "--limit", "1"], [...valid, "--expected-seq", "1"], [...valid, "--manifest", "other"], valid.map(v => v === "deepseek" ? "scnet-glm" : v), valid.map(v => v === "a".repeat(64) ? "A".repeat(64) : v), [...valid, "--readmit-approved"], [...valid.slice(0, -1)], [...valid, "--reason", "http_401"]]) expect(() => s.parseHttpErrorReadmitCLI(args)).toThrow()
})

test("main只核reviewed SHA并调用固定factory四参数准入，不读key/start", async () => {
  const s = await api(); fs.mkdirSync(cache, { recursive: true }); const dir = fs.mkdtempSync(path.join(cache, "cli-")), manifest = path.join(dir, "manifest.json"), raw = Buffer.from('{"synthetic":true}')
  fs.writeFileSync(manifest, raw); const sha = createHash("sha256").update(raw).digest("hex"), args = valid.map(v => v === "m.json" ? manifest : v === "a".repeat(64) ? sha : v), calls: unknown[] = [], snapshot: BudgetSnapshot = { ownerId: "synthetic-cli-only", limit: null, seq: 0, knownSpent: 0, outstandingReservation: 0, availableTokens: null, blocked: false, blockedReasons: [], requestCount: 0, batches: [], requests: [] }
  const result = s.main(args, ((target: string) => { calls.push(target); return { readmitHttpError(...input: unknown[]) { calls.push(input); return snapshot } } }) as any)
  expect(result).toBe(snapshot); expect(calls).toEqual(["deepseek", [manifest, path.resolve("a.json"), path.resolve("r.json"), sha]])
  let factories = 0; expect(() => s.main(valid.map(v => v === "m.json" ? manifest : v), (() => { factories++; throw Error("factory must not run") }) as any)).toThrow(); expect(factories).toBe(0)
})

test("纯import即便argv看似准入也不打开owner/读key/fetch", () => {
  expect(fs.existsSync(entry), "HTTP error operator is missing").toBe(true)
  const core = path.join(ROOT, ".cache/http-error-readmission-core-20261116/source/evals/runner/budget.ts"), usage = path.join(ROOT, "packages/model-adapter/src/usage.ts")
  const script = `import fs from 'node:fs';Bun.plugin({name:'fixed-core-usage',setup(b){b.onLoad({filter:/http-error-readmission-core-20261116\\/source\\/evals\\/runner\\/budget\\.ts$/},()=>({contents:fs.readFileSync(${JSON.stringify(core)},'utf8').replace('"../../packages/model-adapter/src/usage"',JSON.stringify(${JSON.stringify(usage)})),loader:'ts'}))}});const {BudgetOwner}=await import(${JSON.stringify(path.join(import.meta.dir, "budget.ts"))});let owners=0,keys=0,fetches=0;BudgetOwner.open=()=>{owners++;throw Error('OWNER_MUST_NOT_OPEN')};const env=process.env;process.env=new Proxy(env,{get(t,k){if(typeof k==='string'&&/(API_KEY|TOKEN)$/.test(k)){keys++;throw Error('KEY_MUST_NOT_READ')}return t[k]}});globalThis.fetch=async()=>{fetches++;throw Error('FETCH_MUST_NOT_RUN')};process.argv=['bun','operator',...${JSON.stringify(valid)}];await import(${JSON.stringify(entry)});console.log(JSON.stringify({owners,keys,fetches}));`
  const child = Bun.spawnSync([process.execPath, "--no-env-file", "-e", script], { cwd: ROOT, env: { PATH: process.env.PATH }, stdout: "pipe", stderr: "pipe" })
  expect(child.exitCode, child.stderr.toString()).toBe(0); expect(JSON.parse(child.stdout.toString())).toEqual({ owners: 0, keys: 0, fetches: 0 })
})
