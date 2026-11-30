import assert from "node:assert/strict"
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs"
import path from "node:path"
import { summarize, scanResults, snapshotOutputs, listResults } from "../../apps/gateway/src/results"
const input=process.argv[2]!, rec=JSON.parse(readFileSync(input,"utf8"))
assert.equal(rec.schema_version,2,"projection acceptance requires a real producer-v2 document")
assert.equal(rec.inference.distribution,"t");assert.equal(rec.inference.df,7);assert.equal(rec.inference.ci_level,.95)
assert.equal(rec.analysis_sample.alignment,"unknown");assert.equal(rec.analysis_sample.ordered_hash,null)
assert.deepEqual(rec.identity,{run_id:null,spec_id:null,spec_revision:null,inputs:[],code_sha256:null})
const summary=summarize(rec)!;assert.ok(summary);assert.equal(summary.nobs,48);assert.equal(summary.termCount,1)
assert.deepEqual(summary.fixedEffects,["unit_id","year"]);assert.deepEqual(summary.clusters.counts,{unit_id:8})
assert.equal(summary.terms[0]!.name,"x");assert.ok(Math.abs(summary.terms[0]!.estimate!-2.5)<1e-12)
const root=mkdtempSync(path.join(import.meta.dir,"projection-")), outputs=path.join(root,"outputs");mkdirSync(outputs)
const w={root,outputs,inputs:path.join(root,"inputs"),deliveries:path.join(root,"deliveries"),repro:path.join(root,"repro"),codexHome:path.join(root,"codex-home")}
const before=snapshotOutputs(w);copyFileSync(input,path.join(outputs,"model.json"));const now=Date.now()
const fresh=scanResults(w,"11111111-1111-4111-8111-111111111111","22222222-2222-4222-8222-222222222222",before,{itemId:"synthetic-v2-command",startedAt:now-2000,endedAt:now})
assert.equal(fresh.length,1);assert.deepEqual(fresh[0]!.summary,summary);assert.equal(fresh[0]!.itemId,"synthetic-v2-command")
assert.deepEqual(listResults(w),fresh);assert.deepEqual(scanResults(w,fresh[0]!.threadId,fresh[0]!.turnId,snapshotOutputs(w)),[])
console.log(JSON.stringify({schemaVersion:rec.schema_version,summary,persistedProcessResults:listResults(w).length,unchangedRescan:0,syntheticContext:true,formalDeliveryValidated:false,realProviderRequests:0}))
