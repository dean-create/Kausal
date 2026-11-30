import {mkdtempSync,readFileSync,writeFileSync} from 'node:fs'
import path from 'node:path'
import {CapabilityStore} from '../s02d2a-capability-archive-20261113/source/apps/gateway/src/capabilities'
import {CapabilityStore as MutantStore} from './run-guard-mutant'
const A='a'.repeat(64),root=mkdtempSync(path.join(import.meta.dir,'cas-')),file=path.join(root,'capabilities',A+'.json'),store=new CapabilityStore(root,()=>1000)
if(!store.begin(A,'run1',0)||!store.begin(A,'run2',1))throw Error('setup failed')
const check={status:'verified',reasonCode:'probe_passed',checkedAt:1000,evidence:{modelRequests:1,toolReceipts:0}} as const
const before=readFileSync(file,'utf8'),original=store.record(A,'run1','text_reply',check),unchanged=before===readFileSync(file,'utf8')
const mutant=new MutantStore(root,()=>1000),accepted=mutant.record(A,'run1','text_reply',check),value=mutant.read(A)
const result={originalOldRunRejected:!original,originalBytesUnchanged:unchanged,isolatedMutationAcceptedOldRun:accepted,currentRun:value.runId,overwrittenStatus:value.checks.text_reply.status}
writeFileSync(path.join(import.meta.dir,'cas-mutation-result.json'),JSON.stringify(result,null,2)+'\n');console.log(JSON.stringify(result))
if(original||!unchanged||!accepted||value.runId!=='run2'||value.checks.text_reply.status!=='verified')process.exitCode=1
