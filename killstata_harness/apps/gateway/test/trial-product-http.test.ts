import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import path from "node:path"
import { captureProductSnapshot } from "../src/execution-snapshot"

import { afterAll as __ksAfterAll } from "bun:test"
import { captureEnvSnapshot as __ksCaptureEnv, restoreEnvSnapshot as __ksRestoreEnv } from "../../../scripts/test-env-isolation"
const __ksEnvSnapshot = __ksCaptureEnv()
test("trusted Trial product wins over a browser-supplied product without starting a worker", () => {
  const root = path.resolve(import.meta.dir, "../../.."), dir = mkdtempSync(path.join(root, ".cache/trial-product-http-"))
  mkdirSync(path.join(dir, "skills")); mkdirSync(path.join(dir, "control"))
  writeFileSync(path.join(dir, "base.md"), "Synthetic approved instructions.\n"); writeFileSync(path.join(dir, "compact.md"), "Synthetic compact.\n")
  const product = captureProductSnapshot(path.join(dir, "product"), { baseInstructions: path.join(dir, "base.md"), compactPrompt: path.join(dir, "compact.md"), skills: path.join(dir, "skills") }, { kind: "none" })
  const code = `process.env.KILLSTATA_DATA_DIR=${JSON.stringify(path.join(dir, "data"))};
const {startGateway}=await import(${JSON.stringify(path.join(root, "apps/gateway/src/http.ts"))});
const {workspacePaths}=await import(${JSON.stringify(path.join(root, "apps/gateway/src/workspaces.ts"))});
const {readProductSnapshot}=await import(${JSON.stringify(path.join(root, "apps/gateway/src/execution-snapshot.ts"))});
const path=await import('node:path');let reserves=0;const g=startGateway({port:0,experiment:{accounting:{reserve(){reserves++;throw Error('unexpected model request')},settle(){throw Error('unexpected settlement')}},upstream:{model:'synthetic-trial-model',baseURL:'http://127.0.0.1:1/v1',apiKey:'synthetic-not-a-secret'},controlDir:${JSON.stringify(path.join(dir, "control"))},product:${JSON.stringify({ directory: product.directory, expectedDigest: product.digest })}}});
try{const base='http://127.0.0.1:'+g.server.port,launch=await fetch(g.launchUrl,{redirect:'manual'}),cookie=(launch.headers.get('set-cookie')??'').split(';')[0];
const r=await fetch(base+'/api/workspaces',{method:'POST',headers:{cookie,origin:base,'content-type':'application/json'},body:JSON.stringify({name:'Synthetic trial',product:{directory:'/unapproved-client-path',expectedDigest:'0'.repeat(64)}})}),ws=await r.json(),actual=readProductSnapshot(path.join(workspacePaths(ws.id).codexHome,'harness-product'));
console.log(JSON.stringify({status:r.status,actualDigest:actual.digest,actualBase:actual.baseInstructions,workers:g.workers.size,reserves}));}finally{g.dropEventStreams();g.stop();}`
  const child = spawnSync(process.execPath, ["--no-env-file", "-e", code], { cwd: root, env: { PATH: process.env.PATH }, encoding: "utf8", timeout: 20000 })
  expect(child.status, child.stderr).toBe(0)
  const result = JSON.parse(child.stdout.trim().split("\n").at(-1)!)
  expect(result).toEqual({ status: 201, actualDigest: product.digest, actualBase: "Synthetic approved instructions.\n", workers: 0, reserves: 0 })
})
__ksAfterAll(() => __ksRestoreEnv(__ksEnvSnapshot))
