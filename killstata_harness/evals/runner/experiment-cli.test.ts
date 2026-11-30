import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { parseExperimentCLI } from "./experiment-cli"
const ROOT = path.resolve(import.meta.dir, "../..")
function fixture(extra: object = {}) {
  const dir = mkdtempSync(path.join(ROOT, ".cache/experiment-cli-test-")), sourceRoot = path.join(dir, "source"), controlDirectory = path.join(dir, "control")
  mkdirSync(sourceRoot); mkdirSync(controlDirectory)
  const policy = { schema: "killstata_offline_experiment_fixture", version: 1, sourceRoot, controlDirectory, ownerId: "synthetic-test-owner", limit: 1000, sourcePaths: ["main.ts"], allowedBaseURL: "http://127.0.0.1:12345/v1", ...extra }
  const file = path.join(dir, "fixture.json"); writeFileSync(file, JSON.stringify(policy))
  writeFileSync(path.join(dir, "manifest.json"), "{}")
  mkdirSync(path.join(controlDirectory, "approvals")); writeFileSync(path.join(controlDirectory, "approvals/a.json"), "{}")
  const args = ["--offline-fixture", file, "--manifest", path.join(dir, "manifest.json"), "--approval", path.join(controlDirectory, "approvals/a.json"), "--out", path.join(dir, "out"), "--case", "c1", "--rep", "1", "--role", "primary"]
  return { dir, args }
}

test("真实入口无审批/未知owner参数均拒绝，不读key", () => {
  expect(() => parseExperimentCLI([], "one")).toThrow()
  expect(() => parseExperimentCLI(["--owner", "new-owner"], "all")).toThrow()
  expect(() => parseExperimentCLI(["--manifest", "x", "--approval", "y", "--out", "z", "--limit", "10000000"], "all")).toThrow()
})
test("offline fixture仅自有.cache小synthetic owner，key固定synthetic", () => {
  const f = fixture(), cli = parseExperimentCLI(f.args, "one")
  expect(cli.offline).toBe(true); expect(cli.selection).toEqual({ caseId: "c1", rep: 1, role: "primary" })
  expect(cli.readKey()).toBe("synthetic-offline-runner-key")
})
test("offline不接受非HTTP127、userinfo、query/redirect地址或真实owner", () => {
  for (const extra of [{ allowedBaseURL: "https://api.deepseek.com/v1" }, { allowedBaseURL: "http://localhost:12345/v1" }, { allowedBaseURL: "http://u:p@127.0.0.1:12345/v1" }, { allowedBaseURL: "http://127.0.0.1:12345/v1?redirect=x" }, { ownerId: "harness-local-web-2026-11-13" }, { limit: 10001 }, { controlDirectory: path.join(ROOT, "evals") }]) expect(() => parseExperimentCLI(fixture(extra).args, "one")).toThrow()
})
test("one必须显式case/rep/role，all次数只来自manifest", () => {
  const f = fixture()
  expect(() => parseExperimentCLI(f.args.filter((_, i, a) => a[i - 1] !== "--rep" && a[i] !== "--rep"), "one")).toThrow()
  expect(() => parseExperimentCLI([...f.args, "--reps", "2"], "all")).toThrow()
})
test("实际runner入口无manifest时0key读取、0fetch", () => {
  for (const entry of ["run-one", "run-all"]) {
    const modulePath = path.join(ROOT, "evals/runner", `${entry}.ts`)
    const invoke = entry === "run-all" ? `const {parseExperimentCLI}=await import(${JSON.stringify(path.join(ROOT, "evals/runner/experiment-cli.ts"))});await runner.runApprovedExperiment(parseExperimentCLI([],"all"));` : ""
    const code = `let keys=0,fetches=0;process.env=new Proxy(process.env,{get(t,k){if(k==='DEEPSEEK_API_KEY'){keys++;throw Error('KEY_READ')}return t[k]}});globalThis.fetch=async()=>{fetches++;throw Error('FETCH')};let error;try{const runner=await import(${JSON.stringify(modulePath)});${invoke}}catch(e){error=e.code}console.log(JSON.stringify({keys,fetches,error}))`
    const result = spawnSync(process.execPath, ["--no-env-file", "-e", code], { cwd: ROOT, env: { PATH: process.env.PATH }, encoding: "utf8", timeout: 10000 })
    expect({ status: result.status, value: JSON.parse(result.stdout.trim()) }).toEqual({ status: 0, value: { keys: 0, fetches: 0, error: "ARGS" } })
  }
})
test("真实target仅deepseek/scnet-glm，fixture不得与任何显式target混用", () => {
  const real = ["--manifest", "m", "--approval", "a", "--out", path.join(ROOT, ".cache/target-output")]
  expect(parseExperimentCLI(real, "all").target).toBe("deepseek")
  expect(parseExperimentCLI([...real, "--target", "scnet-glm"], "all").target).toBe("scnet-glm")
  for (const value of ["glm", "zhipu", "https://api.scnet.cn/api/llm/v1"]) expect(() => parseExperimentCLI([...real, "--target", value], "all")).toThrow()
  for (const target of ["deepseek", "scnet-glm"]) expect(() => parseExperimentCLI([...fixture().args, "--target", target], "one")).toThrow()
})
test("fixture显式厂商/prefix只用固定fakekey，坏provider/prefix真拒", () => {
  for (const provider of ["deepseek", "zhipu", "qwen", "moonshot", "minimax"]) {
    const cli = parseExperimentCLI(fixture({ provider, modelPrefix: "synthetic-" }).args, "one")
    expect(cli.offline).toBe(true); expect(cli.readKey()).toBe("synthetic-offline-runner-key")
  }
  for (const extra of [{ provider: null }, { provider: "glm" }, { provider: "unregistered" }, { modelPrefix: "" }, { modelPrefix: null }]) expect(() => parseExperimentCLI(fixture(extra).args, "one")).toThrow()
})
test("target key闭包parse时0读取；SCNet只读SCNET且scanner不借DEE，缺SCNET不fallback", () => {
  const code = `import {parseExperimentCLI} from ${JSON.stringify(path.join(ROOT, "evals/runner/experiment-cli.ts"))};let reads=[];const env={PATH:process.env.PATH,DEEPSEEK_API_KEY:'synthetic-deepseek-key',SCNET_API_KEY:'synthetic-scnet-key'};process.env=new Proxy(env,{get(t,k){if(k==='DEEPSEEK_API_KEY'||k==='SCNET_API_KEY')reads.push(k);return t[k]}});const args=['--manifest','m','--approval','a','--out',${JSON.stringify(path.join(ROOT, ".cache/target-key-out"))}];const glm=parseExperimentCLI([...args,'--target','scnet-glm'],'all');const before=[...reads],scanBefore=[...glm.scanLiterals];const key=glm.readKey(),scanAfter=[...glm.scanLiterals];delete env.SCNET_API_KEY;const absent=glm.readKey();const defaultCLI=parseExperimentCLI(args,'all');const defaultKey=defaultCLI.readKey();console.log(JSON.stringify({before,scanBefore,key,scanAfter,absent,defaultKey,reads}))`
  const child = spawnSync(process.execPath, ["--no-env-file", "-e", code], { cwd: ROOT, env: { PATH: process.env.PATH }, encoding: "utf8", timeout: 10000 })
  expect(child.status).toBe(0); expect(JSON.parse(child.stdout.trim())).toEqual({ before: [], scanBefore: [], key: "synthetic-scnet-key", scanAfter: ["synthetic-scnet-key"], absent: "", defaultKey: "synthetic-deepseek-key", reads: ["SCNET_API_KEY", "SCNET_API_KEY", "DEEPSEEK_API_KEY"] })
})
