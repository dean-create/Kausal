// 信息卫生：界面上不该出现的内部实现细节（数据目录的绝对路径、工作区 ID、运行环境路径）改写成用户的语言。
// 只改“显示”，Gateway 与 Codex 里的原始内容不动。规则写在 apps/web/AGENTS.md；真实命令样本见 test/hygiene.test.ts。
const SEP = "[\\\\/]"
const SEG = "[^\\s'\"`:;,()<>|&/\\\\]+" // 路径段里的字符：遇到空白、引号、命令分隔符或路径分隔符就结束
const WIN_SEG = "[^\\s'\"`:;,<>|&/%\\\\]+(?: +[^\\s'\"`:;,<>|&/%\\\\]+)*" // Windows 盘符/UNC/%ENV% 路径段可含空格与括号（如 Program Files (x86)）
const WIN_PREFIX = `(?:[A-Za-z]:|%[A-Za-z_][A-Za-z0-9_]*%(?=${SEP})|${SEP}${SEP}${SEG})(?:${SEP}${WIN_SEG})*?`
const POSIX_PREFIX = `(?<![^\\s'"\`:;,()<>|&=\\[\\]{}：；，。（）【】「」『』“”‘’、])(?:${SEP}private)?(?:${SEP}${SEG})*?`
const PREFIX = `(?:${WIN_PREFIX}|${POSIX_PREFIX})` // 任意前缀（含 Windows 盘符/UNC/%ENV% 与 macOS /private）
const END = `(?=${SEP}|$|[^\\w.-])`
const WS = `${PREFIX}${SEP}workspaces${SEP}[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}`

const LABELS: [string, RegExp, string][] = [
  ["workspaces", new RegExp(`${WS}${SEP}inputs${END}`, "g"), "输入目录"],
  ["workspaces", new RegExp(`${WS}${SEP}outputs${END}`, "g"), "输出目录"],
  ["workspaces", new RegExp(`${WS}${SEP}repro(?:${SEP}[0-9a-f-]+)?${END}`, "g"), "复现目录"],
  ["workspaces", new RegExp(`${WS}${SEP}codex-home${SEP}skills${END}`, "g"), "技能目录"],
  ["workspaces", new RegExp(`${WS}${SEP}codex-home${END}`, "g"), "内部目录"],
  ["workspaces", new RegExp(`${WS}${END}`, "g"), "工作区"],
  [".killstata-harness", new RegExp(`${PREFIX}${SEP}\\.killstata-harness${SEP}runtime(?:${SEP}venv)?${END}`, "g"), "运行环境"],
  [".kausal", new RegExp(`${PREFIX}${SEP}\\.kausal(?:-app)?${SEP}runtime(?:${SEP}venv)?${END}`, "g"), "运行环境"],
  ["killstata_harness", new RegExp(`${PREFIX}${SEP}killstata_harness${SEP}engine${END}`, "g"), "计量引擎"],
]

/** 把工作区内部路径改写成“输入目录/输出目录/…”。不认识的路径（比如用户自己的文件名）原样保留。 */
export function tidyPaths(text: string): string {
  if (!text || (!text.includes("/") && !text.includes("\\"))) return text
  if (
    !text.includes("workspaces") &&
    !text.includes(".killstata-harness") &&
    !text.includes(".kausal") &&
    !text.includes("killstata_harness")
  ) return text
  let out = text
  for (const [kw, re, label] of LABELS) {
    if (out.includes(kw)) out = out.replace(re, label)
  }
  return out
}

/** 命令在哪个目录运行：给展开的步骤做一句说明。 */
export function whereLabel(cwd: unknown): string | undefined {
  if (typeof cwd !== "string" || !cwd) return undefined
  const t = tidyPaths(cwd); return t === cwd ? undefined : t
}
