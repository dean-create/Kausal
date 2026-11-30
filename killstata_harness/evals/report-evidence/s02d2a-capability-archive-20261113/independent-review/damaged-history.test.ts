import {expect,test} from 'bun:test'
import {mkdirSync,mkdtempSync,readFileSync,renameSync,writeFileSync,existsSync} from 'node:fs'
import path from 'node:path'
import {CapabilityStore} from '../s02d2a-capability-archive-20261113/source/apps/gateway/src/capabilities'
const A='a'.repeat(64)
test('history already observed as corrupt cannot become fresh when its file disappears',()=>{
const root=mkdtempSync(path.join(import.meta.dir,'damaged-'));mkdirSync(path.join(root,'capabilities'),{mode:0o700});const file=path.join(root,'capabilities',A+'.json');const bytes='{"schema":"killstata_capability_snapshot","version":99}\n';writeFileSync(file,bytes,{mode:0o600})
const store=new CapabilityStore(root);expect(store.read(A).availability).toBe('unavailable');renameSync(file,file+'.preserved')
const accepted=store.begin(A,'fresh-after-damage',0),view=store.read(A)
console.log(JSON.stringify({accepted,availability:view.availability,revision:view.revision,newFileCreated:existsSync(file),originalPreserved:readFileSync(file+'.preserved','utf8')===bytes}))
expect(accepted).toBe(false);expect(existsSync(file)).toBe(false)
})
