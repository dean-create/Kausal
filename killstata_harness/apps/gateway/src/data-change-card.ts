// 仅投影已校验的私有预览事实；确认参数仍由原主规格卡完整展示。
import type { QuestionCard } from "../../../packages/contract/src"
import type { DataChangePreviewReceipt } from "./data-changes"

const text = (value: unknown, limit = 80) => { const s = String(value ?? "null").replace(/\s+/g, " "); return s.length > limit ? s.slice(0, limit) + "…（截断）" : s }
const limited = (items: any[], render: (item: any) => string, max = 3) => items.slice(0, max).map(render).join("；") + (items.length > max ? `；另${items.length - max}项未展示（截断）` : "")
const value = (item: any) => text(item.value) + (item.truncated ? "（截断）" : "")

/** 从已经核验的完整预览提取合并事实。来源坐标是样例，不是键值。 */
export function managedMergePreview(preview: DataChangePreviewReceipt["preview"]) {
  const merges = preview.steps.filter((step: any) => step.parameters.kind === "merge")
  if (!merges.length) return undefined
  const steps = merges.slice(0, 4).map((step: any) => {
    const { left, right, leftOn, rightOn, how, relationship } = step.parameters
    const input = (name: string, columns: string[]) => {
      const statistics = step.before[name].statistics
      const key = statistics.keys.find((item: any) => JSON.stringify(item.columns) === JSON.stringify(columns))
      return { name, rows: statistics.rows, nullKeyRows: key?.nullKeyRows ?? null, duplicateKeyRows: key?.duplicateRows ?? null,
        distinctNonNullKeys: key?.distinctNonNullKeys ?? null, unique: key?.fullTableUnique ?? null }
    }
    const sources = step.identityDelta.sources
    const sourceRows = sources.slice(0, 4).map((source: any) => {
      const positions = source.examples.removed.slice(0, 2).flatMap((id: string) => {
        const match = /^row:v2:([a-f0-9]{64}):([1-9][0-9]{0,18})$/.exec(id)
        return match && match[1] === source.namespace ? [match[2]!] : []
      })
      return { name: source.source_ref as string, removed: source.removed as number, positions, omittedPositions: source.removed - positions.length }
    })
    return { step: step.index + 1, how, relationship, left: input(left, leftOn), right: input(right, rightOn), outputRows: step.after.statistics.rows,
      sourceRows, omittedSources: sources.length - sourceRows.length }
  })
  return { schema: "killstata_managed_merge_preview" as const, version: 1 as const, steps, omittedSteps: merges.length - steps.length }
}

function statistics(state: any): string {
  const s = state.statistics, missing = s.columns.reduce((n: number, c: any) => n + c.missing, 0)
  const columns = s.columns.filter((c: any) => c.missing || c.numeric)
  return `N=${s.rows}；缺失单元格=${missing}；重复行=${s.duplicateRows}（多余=${s.duplicateExcessRows}）；单位数未知（未声明单位键）`
    + (columns.length ? "；" + limited(columns, c => `${text(c.name)}缺失${c.missing}` + (c.numeric ? `，分布float64 min/Q1/median/Q3/max=${[c.numeric.min, c.numeric.q25, c.numeric.median, c.numeric.q75, c.numeric.max].map(v => text(v, 32)).join("/")}，mean=${text(c.numeric.mean, 32)}` : "")) : "")
}
function keys(before: Record<string, any>): string {
  const facts = Object.entries(before).flatMap(([name, state]) => state.statistics.keys.map((key: any) => ({ name, ...key })))
  return facts.length ? "；显式键：" + limited(facts, k => `${k.name}[${k.columns.map((v: string) => text(v)).join(",")}] 空键${k.nullKeyRows}、重复${k.duplicateRows}（多余${k.duplicateExcessRows}）、非空不同键${k.distinctNonNullKeys ?? "未知"}`
    + (k.examples.length ? "；冲突例 " + limited(k.examples, e => `[${e.values.map(value).join(",")}]（派生行${e.framePosition}）`, 2) : ""), 2) : ""
}
function cutoffs(effective: any): string {
  return effective.cutoffs.length ? "；实际cutoff：" + limited(effective.cutoffs, c => `${text(c.column)} 分组[${c.by.map((v: string) => text(v)).join(",")}] `
    + limited(c.groups, g => `[${g.values.map(value).join(",")}] ${value(g.lower)}~${value(g.upper)}（N=${g.rows}）`, 2), 2) : ""
}
function identity(delta: any): string {
  return "；原ID：" + limited(delta.sources, s => `${text(s.source_ref)} 保留${s.retained}、丢弃${s.removed}、新增${s.added}、展开${s.expanded}`
    + (s.examples.removed.length ? "；丢弃例 " + limited(s.examples.removed, (v: string) => text(v), 1) : ""))
}
/** 最多10读取+30步骤+4摘要行；连同原卡最多98行，长文本由通用卡换行。 */
export function dataChangeRows(receipt: Pick<DataChangePreviewReceipt, "preview" | "prepared" | "previewDigest" | "code" | "python">, previous?: DataChangePreviewReceipt): QuestionCard["rows"] {
  const p = receipt.preview
  const rows: QuestionCard["rows"] = p.reads.map((r: any) => {
    const input = receipt.prepared.inputs.find(v => v.inputName === r.inputName)
    return { label: `预览读取 ${r.name}`, value: `${r.inputName}；源 SHA256=${input?.sha256 ?? "未知"}；bytes=${input?.bytes ?? "未知"}；读取确认 SHA256=${input?.confirmation?.sha256 ?? "无（默认读取）"}；有效读取 SHA256=${r.receipt.rowIdentity?.readSha256 ?? "未知"}；${statistics(r.state)}` }
  })
  for (const step of p.steps) rows.push({ label: `预览 ${step.index + 1} · ${step.parameters.kind}`, value: Object.entries(step.before).map(([name, state]) => `${name}：${statistics(state)}`).join("；")
    + ` → ${step.parameters.output}：${statistics(step.after)}；改变值${step.changed.cells}格/${step.changed.rows}行` + keys(step.before) + cutoffs(step.effective) + identity(step.identityDelta) })
  if (previous) {
    let prefix = 0
    while (prefix < Math.min(previous.preview.steps.length, p.steps.length) && previous.preview.steps[prefix].prefixHash === p.steps[prefix].prefixHash) prefix++
    rows.push({ label: "与上次预览比较", value: prefix < Math.max(previous.preview.steps.length, p.steps.length) ? `前${prefix}步前缀未变；首个实变为第${prefix + 1}步，此后重新预览。仍确认完整方案。` : `${prefix}步前缀未变；其他规格或实现变化仍需确认完整方案。` })
  }
  rows.push({ label: "预览候选表", value: `${p.plan.data}：${statistics(p.final)}；` + (p.plan.codeRef ? "只预览供给候选的完整数据，尚未执行候选；候选内部实际用行未知。" : p.plan.model.engine === "killstata.ar_f@1" ? "尚未计算AR-F；四角色使用完整候选行，缺失或非有限直接拒绝，不自动删行。" : "尚未估计，模型缺失、singleton与共线剔除以后续实际拟合为准。") },
    { label: "本次实现版本", value: `${p.plan.codeRef ? "预览固定代码" : "固定代码"} SHA256=${receipt.code.digest}；Python二进制 SHA256=${receipt.python.sha256}` },
    { label: "预览完整性", value: `语义摘要 SHA256=${receipt.previewDigest}；分布为float64展示摘要，完整内容另有私有hash核验；本卡一次确认整个处理方案。` })
  return rows
}
