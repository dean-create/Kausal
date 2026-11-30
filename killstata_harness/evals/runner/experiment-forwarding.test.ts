import { expect, test } from "bun:test"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import path from "node:path"
import { endpointId } from "../../packages/model-adapter/src/accounting"
const ROOT = path.resolve(import.meta.dir, "../..")

test("实际run-all通过有限spawn记录转交scnet-glm，摘要记录实际provider/model/endpoint且父0key/0fetch", () => {
  const dir = mkdtempSync(path.join(ROOT, ".cache/target-forwarding-")), out = path.join(dir, "out")
  const original = readFileSync(path.join(ROOT, "evals/runner/run-all.ts"), "utf8")
  expect(original.split('import { spawnSync } from "node:child_process"')).toHaveLength(2)
  const instrumented = original.replace('import { spawnSync } from "node:child_process"', 'const spawnSync = (globalThis as any).recordSyntheticSpawn')
    .replace('const root = path.resolve(import.meta.dir, "../..")', `const root = ${JSON.stringify(ROOT)}`)
    .replaceAll('"./scan"', JSON.stringify(path.join(ROOT, "evals/runner/scan"))).replaceAll('"./experiment-cli"', JSON.stringify(path.join(ROOT, "evals/runner/experiment-cli")))
    .replaceAll('"../../packages/model-adapter/src/accounting"', JSON.stringify(path.join(ROOT, "packages/model-adapter/src/accounting")))
    .replaceAll('"./experiment"', JSON.stringify(path.join(ROOT, "evals/runner/experiment"))).replaceAll('"./controlled-trial"', JSON.stringify(path.join(ROOT, "evals/runner/controlled-trial")))
  const entry = path.join(dir, "instrumented-run-all.ts"); writeFileSync(entry, instrumented)
  const code = `import {mock} from 'bun:test';import {mkdirSync,readFileSync} from 'node:fs';let keys=0,fetches=0,spawns=[];process.env=new Proxy(process.env,{get(t,k){if(k==='DEEPSEEK_API_KEY'||k==='SCNET_API_KEY'){keys++;throw Error('KEY')}return t[k]}});globalThis.fetch=async()=>{fetches++;throw Error('FETCH')};globalThis.recordSyntheticSpawn=(bin,args)=>{spawns.push({bin,args});return {status:1}};const manifest={provider:'zhipu',model:'GLM-5.3-Flash',baseURL:'https://api.scnet.cn/api/llm/v1',cases:[{id:'synthetic',directory:'unused',reps:1}],roles:['primary']};mock.module(${JSON.stringify(path.join(ROOT, "evals/runner/experiment-cli.ts"))},()=>({parseExperimentCLI(){return {factory:{prepare(){return {manifest,manifestSha256:'synthetic-manifest'}}},target:'scnet-glm',manifestPath:'synthetic-manifest',approvalPath:'synthetic-approval',outputDirectory:${JSON.stringify(out)},controlDirectory:'synthetic-unused-control',sourceRoot:'synthetic-source',scanLiterals:[]}},createExperimentOutputDirectory(p){mkdirSync(p);return p}}));const runner=await import(${JSON.stringify(entry)});await runner.runApprovedExperiment((await import(${JSON.stringify(path.join(ROOT, "evals/runner/experiment-cli.ts"))})).parseExperimentCLI([],"all"));process.exitCode=0;console.log(JSON.stringify({keys,fetches,spawns,summary:JSON.parse(readFileSync(${JSON.stringify(path.join(out, "summary.json"))},'utf8'))}))`
  const child = spawnSync(process.execPath, ["--no-env-file", "-e", code], { cwd: ROOT, env: { PATH: process.env.PATH }, encoding: "utf8", timeout: 10000 })
  expect(child.status).toBe(0); const result = JSON.parse(child.stdout.trim().split("\n").at(-1)!)
  expect({ keys: result.keys, fetches: result.fetches }).toEqual({ keys: 0, fetches: 0 }); expect(result.spawns).toHaveLength(1)
  const args: string[] = result.spawns[0].args
  expect(args[args.indexOf("--target") + 1]).toBe("scnet-glm"); expect(args).not.toContain("--offline-fixture")
  expect(result.summary[0]).toMatchObject({ provider: "zhipu", model: "GLM-5.3-Flash", endpointId: endpointId("https://api.scnet.cn/api/llm/v1"), failure: "runner_error", runnerExit: 1 })
})
