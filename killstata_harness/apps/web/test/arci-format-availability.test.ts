import { afterEach, expect, test } from "bun:test"
import * as React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { reportDraft, ReportExport } from "../src/components/ReportExport"
import { ReproductionDownload } from "../src/components/ReproductionDownload"
import { api } from "../src/api"
const originals={candidates:api.reportModelCandidates,reports:api.reports}
afterEach(()=>{api.reportModelCandidates=originals.candidates;api.reports=originals.reports})
function render(Component:any){const effects:(()=>void)[]=[],internal=(React as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE,old=internal.H
 internal.H={useState:(value:any)=>[typeof value==='function'?value():value,()=>{}],useRef:(value:any)=>({current:value}),useEffect:(effect:()=>void)=>effects.push(effect),useSyncExternalStore:(_subscribe:any,snapshot:any)=>snapshot()}
 let tree:any;try{tree=Component({workspaceId:'workspace',delivery:{id:'delivery',title:'AR-F',summary:'声明',environment:{ar_f:'killstata.ar_f@1'},ledger:{managed:{runId:'run'}}}})}finally{internal.H=old}
 for(const effect of effects)effect();return renderToStaticMarkup(tree)
}
test("AR-F交付使用置信集报告与完整包按钮，默认固定CI并关闭星号",()=>{
 let calls=0;api.reportModelCandidates=(()=>{calls++;return Promise.resolve([])}) as any;api.reports=(()=>{calls++;return Promise.resolve([])}) as any
 const report=render(ReportExport),bundle=render(ReproductionDownload)
 expect(report).not.toContain('生成论文表图');expect(report).toContain('AR-F 置信集报告');expect(calls).toBe(0)
 expect(bundle).toContain('<button');expect(bundle).toContain('完整研究复现包')
 const draft=reportDraft('workspace',{id:'delivery',title:'AR-F',summary:'合成',environment:{ar_f:'killstata.ar_f@1'}} as any,[{path:'model.result.json',label:'AR-F',role:'main'}])
 expect(draft.options).toMatchObject({uncertainty:'ci',stars:false});expect(draft.models).toHaveLength(1)
})
