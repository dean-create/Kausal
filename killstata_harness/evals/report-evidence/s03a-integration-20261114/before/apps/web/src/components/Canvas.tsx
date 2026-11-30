import { CheckCircle2, CircleAlert, CircleHelp, Download, Eye, Minus, FileSpreadsheet, FileText, Image as ImageIcon, PackageOpen, ShieldAlert, UserCheck, X } from "lucide-react"
import { useState } from "react"
import type { Delivery, FileEntry, LedgerDecision } from "../../../../packages/contract/src"
import { api } from "../api"
import { setCanvasTab, setPreview, useStore, type CanvasTab, type PreviewTarget } from "../store"
import { REPRO } from "./Items"
import { Preview, previewKind } from "./Preview"
import { ResultsCompare } from "./Results"

const size = (n: number) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(0)} KB` : `${(n / 1048576).toFixed(1)} MB`)

function Row({ path, bytes, onOpen, href }: { path: string; bytes: number; onOpen?: () => void; href?: string }) {
  const canPreview = !!onOpen && previewKind(path) !== null
  const Icon = previewKind(path) === "image" ? ImageIcon : /\.(csv|tsv|xlsx?|dta|parquet)$/i.test(path) ? FileSpreadsheet : FileText
  return (
    <div className="group flex items-center gap-1 rounded-md px-2 py-1.5 text-[13px] hover:bg-hover">
      <button onClick={onOpen} disabled={!canPreview} title={canPreview ? "预览" : onOpen ? "这种格式暂不支持预览" : undefined} className="flex min-w-0 flex-1 items-center gap-2 text-left disabled:cursor-default">
        <Icon size={14} className="shrink-0 text-mute" /><span className="min-w-0 flex-1 truncate font-mono text-[12.5px]" title={path}>{path}</span>
        <span className="num shrink-0 text-xs text-mute">{size(bytes)}</span>
        {canPreview ? <Eye size={13} aria-hidden className="hidden shrink-0 text-soft group-hover:block" /> : null}
      </button>
      {href ? <a href={href} download aria-label={`下载 ${path}`} className="shrink-0 rounded p-1 text-mute hover:text-ink"><Download size={13} /></a> : null}
    </div>
  )
}

const KIND_LABEL: Record<LedgerDecision["kind"], string> = { sample_filter: "样本筛选", variable_construction: "变量构造", missing_handling: "缺失处理", outliers: "极端值", treatment_definition: "处理定义", main_spec: "主规格", inference: "推断方式", other: "其他" }
const BY_LABEL: Record<LedgerDecision["decidedBy"], string> = { user: "你确认", convention: "研究约定", model_default: "模型默认" }

/** 一条研究决定：谁做的决定一眼可见；模型默认做出的决定用警示色，不让它混在“你确认”的里面。 */
function LedgerRow({ d }: { d: LedgerDecision }) {
  const model = d.decidedBy === "model_default"
  return (
    <li className={`rounded-lg border px-3 py-2 text-[13px] leading-relaxed ${model ? "border-warn/50 bg-warn-soft/40" : "border-line bg-card"}`}>
      <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
        <span className="rounded bg-hover px-1.5 py-px font-medium text-soft">{KIND_LABEL[d.kind]}</span>
        <span className={`inline-flex items-center gap-1 rounded px-1.5 py-px font-medium ${model ? "bg-warn-soft text-warn" : "bg-ok-soft text-ok"}`}>{model ? <ShieldAlert size={11} /> : <UserCheck size={11} />}{BY_LABEL[d.decidedBy]}</span>
        {d.claimed && !d.claimed.verified ? <span className="text-mute">模型称用户说过，但对不上原话</span> : null}
      </div>
      <p className="mt-1 font-medium">{d.content}</p>
      <p className="text-mute">依据：{d.basis}{d.impact ? ` · 影响：${d.impact}` : ""}</p>
    </li>
  )
}

/** 交付卡里的账本摘要：模型默认做出的研究决定在这里显著列出，用户一眼知道哪些不是自己确认的。 */
function LedgerSummary({ d }: { d: Delivery }) {
  const l = d.ledger; if (!l?.estimation) return null
  const model = l.decisions.filter((x) => x.decidedBy === "model_default" && x.kind !== "main_spec")
  const spec = l.decisions.find((x) => x.id === l.mainSpecId)
  return (
    <div className="mt-2 space-y-1.5 rounded-lg border border-line bg-sunk p-2.5 text-xs leading-relaxed">
      {spec ? <p className="flex items-start gap-1.5"><UserCheck size={13} className="mt-0.5 shrink-0 text-ok" /><span><span className="font-medium">你确认的主规格：</span>{spec.content}</span></p> : null}
      {l.sampleFlow ? <p className="text-soft">样本流转：{l.sampleFlow.startRows} → {l.sampleFlow.finalRows} 行，{l.sampleFlow.steps.length} 步</p> : null}
      {l.dataChecks?.merges.map((m, i) => <p key={i} className="text-soft">合并 {m.left} × {m.right}（{m.relationship}）：匹配 {m.matched}，仅左 {m.leftOnly}，仅右 {m.rightOnly}</p>)}
      {l.dataChecks?.variables.filter((v) => (v.magnitudeSpread ?? 0) >= 4 || v.belowMin || v.aboveMax || v.notAllowed).map((v) => (
        <p key={v.column} className="text-warn">变量 {v.column}：{(v.magnitudeSpread ?? 0) >= 4 ? `数值量级跨了 ${v.magnitudeSpread} 个数量级，可能混用了单位；` : ""}{v.belowMin ? `${v.belowMin} 个低于下限；` : ""}{v.aboveMax ? `${v.aboveMax} 个高于上限；` : ""}{v.notAllowed ? `${v.notAllowed} 个不在允许取值内；` : ""}</p>))}
      {l.method ? (
        <div className="space-y-1">
          <p className="text-soft"><span className="font-medium text-ink">方法：</span>{l.method.label} · {l.method.implementation === "handwritten" ? "自己手写的估计量" : `库实现${l.method.library ? `（${l.method.library}）` : ""}`}</p>
          {l.method.implementation === "handwritten" ? (
            <div className="rounded-md border border-warn/50 bg-warn-soft/50 px-2 py-1.5 text-warn">
              <p className="flex items-center gap-1 font-medium"><ShieldAlert size={13} />手写估计量，验证文件：</p>
              <ul className="mt-1 list-disc space-y-0.5 pl-4">{(l.method.validation ?? []).map((v) => <li key={v.kind}>{v.kind === "recovery" ? "模拟恢复真值" : "对照实现"}：{v.summary} · {v.recomputed ? <span className="text-ok">已在干净目录重算且一致</span> : <span className="font-medium">没有被重算确认</span>}</li>)}</ul>
              <p className="mt-1">验证只能说明估计量在这些情形下没有明显错误，验证设计本身是否合理需要你判断。</p>
            </div>
          ) : null}
          {l.method.diagnostics.some((d) => d.required && !d.present) ? (
            <p className="flex items-start gap-1 text-warn"><ShieldAlert size={13} className="mt-0.5 shrink-0" />缺少必做诊断：{l.method.diagnostics.filter((d) => d.required && !d.present).map((d) => d.name).join("、")}（当前严格程度：{l.method.strictness === "refuse" ? "缺了就拒绝交付" : "只标出，不拒绝"}）</p>
          ) : l.method.diagnostics.some((d) => d.required) ? <p className="text-soft">必做诊断已提供：{l.method.diagnostics.filter((d) => d.required).map((d) => d.name).join("、")}（后端只能检查有没有，检查不了做得对不对）</p> : null}
          {l.method.diagnostics.some((d) => d.required && d.present && d.recomputed) ? (
            <p className="text-soft">已由复现重跑确认（文件由入口脚本在干净目录重新生成且一致）：{l.method.diagnostics.filter((d) => d.required && d.present && d.recomputed).map((d) => d.name).join("、")}</p>) : null}
          {l.method.diagnostics.some((d) => d.required && d.present && !d.recomputed) ? (
            <p className="flex items-start gap-1 text-warn"><ShieldAlert size={13} className="mt-0.5 shrink-0" />只检查了文件存在，没有被复现重跑确认：{l.method.diagnostics.filter((d) => d.required && d.present && !d.recomputed).map((d) => d.name).join("、")}（文件可能不是入口脚本生成的）</p>) : null}
        </div>
      ) : null}
      {l.search && (l.search.saved > 0 || l.search.unreported.length > 0) ? (
        <p className={l.search.unreported.length ? "text-warn" : "text-soft"}>本研究用 save_result 保存了 {l.search.saved} 个规格，这次交付报告了 {l.search.reported} 个{l.search.unreported.length ? `；另有 ${l.search.unreported.length} 个没有交付：${l.search.unreported.slice(0, 4).map((u) => u.label ?? u.spec ?? u.path).join("、")}` : ""}</p>
      ) : null}
      {l.evidence?.length ? (
        <details className="rounded-md border border-line bg-card px-2 py-1.5">
          <summary className="cursor-pointer font-medium">证据清单（后端检查）：{l.evidence.filter((e) => e.status === "present").length} 项有，{l.evidence.filter((e) => e.status === "absent").length} 项没有，{l.evidence.filter((e) => e.status === "not_applicable").length} 项不适用</summary>
          <ul className="mt-1.5 space-y-1">
            {l.evidence.map((e) => (
              <li key={e.name} className="flex items-start gap-1.5">
                {e.status === "present" ? <CheckCircle2 size={13} aria-label="有" className="mt-0.5 shrink-0 text-ok" /> : e.status === "absent" ? <CircleAlert size={13} aria-label="没有" className="mt-0.5 shrink-0 text-warn" /> : <Minus size={13} aria-label="不适用" className="mt-0.5 shrink-0 text-mute" />}
                <span><span className="font-medium">{e.label}</span><span className="text-mute"> · {e.note}</span></span>
              </li>))}
          </ul>
          <p className="mt-1.5 text-mute">后端只能检查“有没有”，检查不了“做得对不对”；“有”不等于结论成立。</p>
        </details>
      ) : null}
      {l.checks.filter((c) => c.name === "merge_evidence" && !c.ok).map((c) => <p key={c.name} className="flex items-start gap-1 text-warn"><ShieldAlert size={13} className="mt-0.5 shrink-0" />{c.note}</p>)}
      {model.length ? (
        <div className="rounded-md border border-warn/50 bg-warn-soft/50 px-2 py-1.5 text-warn">
          <p className="flex items-center gap-1 font-medium"><ShieldAlert size={13} />模型默认做出的 {model.length} 项研究决定，不是你确认的：</p>
          <ul className="mt-1 list-disc space-y-0.5 pl-4">{model.slice(0, 8).map((x) => <li key={x.id}>{KIND_LABEL[x.kind]}：{x.content}{x.impact ? `（${x.impact}）` : ""}</li>)}</ul>
          {model.length > 8 ? <p className="mt-1">另有 {model.length - 8} 项见“决定”标签页。</p> : null}
        </div>
      ) : <p className="text-soft">没有记录到模型默认做出的研究决定。</p>}
    </div>
  )
}

function DeliveryPanelCard({ ws, d }: { ws: string; d: Delivery }) {
  const r = REPRO[d.reproduction.status]
  // 没通过的复现默认展开原因，不要求用户自己去点。
  const [detail, setDetail] = useState(["mismatch", "failed", "not_comparable"].includes(d.reproduction.status))
  const images = d.files.filter((f) => previewKind(f.path) === "image")
  const results = d.files.filter((f) => f.role !== "code"); const code = d.files.filter((f) => f.role === "code")
  const open = (path: string) => setPreview({ title: path, url: api.deliveryFileUrl(ws, d.id, path, true), download: api.deliveryFileUrl(ws, d.id, path) })
  const row = (f: Delivery["files"][number]) => <Row key={f.path} path={f.path} bytes={f.size} href={api.deliveryFileUrl(ws, d.id, f.path)} onOpen={() => open(f.path)} />
  return (
    <article className="rounded-xl border border-line bg-card p-3.5 shadow-card">
      <h3 className="text-[14px] leading-snug font-semibold">{d.title}</h3>
      <p className="mt-1 text-[13px] leading-relaxed text-soft">{d.summary}</p>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <span className={`rounded-md px-1.5 py-0.5 text-xs font-medium ${r.cls}`}>{r.label}</span>
        <span className="rounded-md bg-hover px-1.5 py-0.5 text-xs text-soft">结论未经独立核验</span>
        <button aria-expanded={detail} onClick={() => setDetail(!detail)} className="text-xs text-soft underline underline-offset-2 hover:text-ink">{detail ? "收起说明" : "查看说明"}</button>
      </div>
      <LedgerSummary d={d} />
      {detail ? (
        <div className="rise mt-2 space-y-1.5 rounded-lg bg-sunk p-2.5 text-xs leading-relaxed text-soft">
          <p>{d.reproduction.reason}</p>
          {d.reproduction.files.map((f) => <p key={f.path} className="font-mono">{f.path}：{{ match: "一致", mismatch: "不一致", missing: "缺失", unchecked: "未比较" }[f.result]}</p>)}
          {d.reproduction.stderrTail ? <pre className="max-h-32 overflow-auto font-mono whitespace-pre-wrap">{d.reproduction.stderrTail}</pre> : null}
          <p className="text-mute">{d.reproduction.note}</p>
        </div>
      ) : null}
      {images.length ? (
        <div className="mt-2.5 grid grid-cols-2 gap-2">
          {images.slice(0, 2).map((f) => <button key={f.path} aria-label={`放大 ${f.path}`} onClick={() => open(f.path)} className="overflow-hidden rounded-lg border border-line"><img src={api.deliveryFileUrl(ws, d.id, f.path, true)} alt={f.path} className="h-28 w-full bg-card object-contain" /></button>)}
        </div>
      ) : null}
      <div className="mt-2 -mx-1">{results.map(row)}</div>
      {code.length ? <><p className="mt-2 px-1 text-[11px] font-medium text-mute">复现程序</p><div className="-mx-1">{code.map(row)}</div></> : null}
      <a href={api.bundleUrl(ws, d.id)} download className="mt-2 flex items-center justify-center gap-1.5 rounded-lg border border-line px-2.5 py-1.5 text-[13px] font-medium hover:bg-hover"><PackageOpen size={14} />下载复现包</a>
      {d.environment?.harnessVersion ? <p className="mt-1.5 px-1 text-[11px] text-mute" title="技能、系统提示词和方法诊断表的内容哈希；用来追溯这份结果是哪一版得到的">技能与提示词版本 {d.environment.harnessVersion}</p> : null}
    </article>
  )
}

const empty = (t: string) => <p className="px-1 py-2 text-[13px] leading-relaxed text-mute">{t}</p>

/** 画布：按需打开的工作台。对话在中间，这里放结果、交付、数据、过程文件和你做过的决定。 */
export function Canvas({ onClose }: { onClose: () => void }) {
  const ws = useStore((s) => s.workspaceId); const threadId = useStore((s) => s.threadId); const tab = useStore((s) => s.canvasTab)
  const deliveries = useStore((s) => s.deliveries); const outputs = useStore((s) => s.files.outputs); const inputs = useStore((s) => s.files.inputs)
  const results = useStore((s) => s.results); const decisions = useStore((s) => (s.threadId ? s.decisions[s.threadId] : undefined)) ?? []; const ledger = useStore((s) => (s.threadId ? s.ledger[s.threadId] : undefined)) ?? []
  const view: PreviewTarget | undefined = useStore((s) => s.preview)
  const mine = deliveries.filter((d) => d.threadId === threadId)
  const myResults = results.filter((r) => r.threadId === threadId).length
  if (view) return <Preview title={view.title} url={view.url} downloadUrl={view.download} onBack={() => setPreview(undefined)} onClose={onClose} />
  const list: FileEntry[] = [...outputs].sort((a, b) => b.modifiedAt - a.modifiedAt)
  const tabs: [CanvasTab, string, number][] = [["results", "模型结果", myResults], ["delivery", "交付", mine.length], ["data", "数据", inputs.length], ["files", "过程文件", outputs.length], ["decisions", "决定", decisions.length]]
  return (
    <div className="flex h-full flex-col bg-sunk">
      <div className="flex h-11 shrink-0 items-center gap-1 border-b border-line pr-1.5 pl-2">
        <div role="tablist" aria-label="画布" className="thin-scroll flex min-w-0 flex-1 gap-0.5 overflow-x-auto">
          {tabs.map(([id, label, n]) => (
            <button key={id} role="tab" aria-selected={tab === id} onClick={() => setCanvasTab(id)}
              className={`shrink-0 rounded-md px-2.5 py-1 text-[13px] whitespace-nowrap ${tab === id ? "bg-card font-medium text-ink shadow-card" : "text-soft hover:bg-hover hover:text-ink"}`}>
              {label}{n ? <span className="num ml-1 text-xs text-mute">{n}</span> : null}
            </button>
          ))}
        </div>
        <button aria-label="关闭面板" onClick={onClose} className="grid size-7 shrink-0 place-items-center rounded-md text-soft hover:bg-hover hover:text-ink"><X size={16} /></button>
      </div>
      <div className="thin-scroll flex-1 space-y-2.5 overflow-y-auto p-3">
        {tab === "results" ? <ResultsCompare />
          : tab === "delivery" ? (mine.length ? mine.map((d) => <DeliveryPanelCard key={d.id} ws={ws!} d={d} />) : empty("模型正式交付后，报告、表图和复现程序会出现在这里。交付会在干净目录里重跑一遍核对。"))
          : tab === "data" ? (inputs.length ? <div className="-mx-1">{inputs.map((f) => <Row key={f.path} path={f.path} bytes={f.size} />)}<p className="mt-2 px-1 text-[11px] text-mute">原始数据只读，模型不能修改。</p></div> : empty("还没有数据。把文件拖进窗口，或用输入框的“添加数据”。"))
          : tab === "files" ? (list.length ? <div className="-mx-1">{list.map((f) => <Row key={f.path} path={f.path} bytes={f.size} href={api.outputUrl(ws!, f.path)} onOpen={() => setPreview({ title: f.path, url: api.outputUrl(ws!, f.path, true), download: api.outputUrl(ws!, f.path) })} />)}</div> : empty("运行产生的文件会出现在这里。"))
          : ledger.length || decisions.length ? (
            <ol className="space-y-2">
              {ledger.length ? <li className="list-none px-1 text-[11px] font-medium text-mute">研究决定账本（由后端记录）</li> : null}
              {ledger.map((d) => <LedgerRow key={d.id} d={d} />)}
              {decisions.length ? <li className="list-none px-1 pt-1 text-[11px] font-medium text-mute">你回答过的问题</li> : null}
              {decisions.map((d, i) => <li key={i} className="rounded-lg border border-line bg-card px-3 py-2 text-[13px] leading-relaxed"><p className="text-mute">{d.question}</p><p className="mt-0.5 font-medium">{d.answer}</p></li>)}
              {decisions.length ? <li className="list-none px-1 text-[11px] text-mute">问答记录只保存在这台电脑的浏览器里。</li> : null}
            </ol>
          ) : <p className="flex items-start gap-2 px-1 py-2 text-[13px] leading-relaxed text-mute"><CircleHelp size={14} className="mt-0.5 shrink-0" />模型拿不准时会停下来问你，你的选择会原文记在这里。</p>}
      </div>
    </div>
  )
}
