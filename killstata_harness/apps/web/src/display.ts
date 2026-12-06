// 过程显示的纯函数（只管“怎么写成文字”，不碰数据）：思考预览、过程组标题、已用时间。
// 参考了 deepseek-harness 的聊天前端（思考行只取首行预览、过程组按类别写标题、运行中显示已用时间），文字和规则按我们的场景重写。

const clean = (s: string) => s.replace(/\*\*/g, "").replace(/^#{1,6}\s+/, "").trim()

/**
 * 思考折叠行里的一行预览。
 * 已完成：第一个非空行。流式：最近一个“首行已经写完”的段落的首行（最后一行还在写，不显示，避免预览逐字跳动）。
 * 不在这里截断长度：整行返回，界面用省略号截。
 */
export function reasoningPreview(raw: string, streaming: boolean): string {
  const lines = raw.split("\n")
  if (!streaming) {
    for (const line of lines) { const c = clean(line); if (c) return c }
    return ""
  }
  const done = lines.slice(0, -1) // 最后一个元素还没遇到换行：未写完
  let preview = ""
  for (let i = 0; i < done.length; i++) {
    const c = clean(done[i]!)
    if (c && (i === 0 || !done[i - 1]!.trim())) preview = c
  }
  return preview
}

export type StepKind = "look" | "run" | "organize" | "exec" | "edit" | "spec" | "deliver" | "tool"
const LABEL: Record<StepKind, string> = { look: "查看了文件", run: "运行了程序", organize: "整理了文件", exec: "执行了命令", edit: "修改了文件", spec: "提交了主规格卡", deliver: "校验交付", tool: "调用了工具" }

/** 命令（已还原成用户写的原命令）属于哪一类。 */
export function commandKind(cmd: string): Extract<StepKind, "look" | "run" | "organize" | "exec"> {
  if (/^(ls|cat|head|tail|wc|find|stat|file)\b/.test(cmd)) return "look"
  if (/python|\.py\b/.test(cmd)) return "run"
  if (/^(mkdir|cp|mv|touch)\b/.test(cmd)) return "organize"
  return "exec"
}

/** 过程组收起后的标题：按做了什么的类别写，最多三类（数量多的在前，同数量按出现顺序），超过三类加“等”。 */
export function groupTitle(kinds: StepKind[]): string {
  if (!kinds.length) return "思考过程"
  const count = new Map<StepKind, number>()
  for (const k of kinds) count.set(k, (count.get(k) ?? 0) + 1)
  const ranked = [...count.entries()].sort((a, b) => b[1] - a[1]) // Array.sort 稳定：同数量保持出现顺序
  const title = ranked.slice(0, 3).map(([k]) => LABEL[k]).join("、")
  return ranked.length > 3 ? `${title}等` : title
}

const LIVE_LABEL: Record<StepKind, string> = {
  look: "正在查看数据与文件",
  run: "正在运行分析程序",
  organize: "正在整理过程文件",
  exec: "正在执行研究命令",
  edit: "正在更新分析脚本",
  spec: "正在整理主规格卡",
  deliver: "正在校验并复现交付",
  tool: "正在执行研究检查",
}

/** 运行中默认极简一行摘要。 */
export function liveActionText(kind?: StepKind): string {
  return kind ? LIVE_LABEL[kind] : "正在思考分析"
}

/** 已用时间：整秒，最少 1 秒，不补前导零；满 60 分钟改用小时。 */
export function formatElapsed(ms: number): string {
  const s = Math.max(1, Math.floor(ms / 1000))
  if (s < 60) return `${s}秒`
  if (s < 3600) return `${Math.floor(s / 60)}分${s % 60}秒`
  return `${Math.floor(s / 3600)}小时${Math.floor((s % 3600) / 60)}分`
}
