/**
 * Codex PreToolUse（Bash）前置硬阻断规则（零副作用纯函数，便于单测）。
 * 仅拦截明确违规的高危/无意义 shell 操作；检测 shell 命令时先剥离 heredoc 与 python -c 内联代码体，
 * 严防多行实证脚本中的 Python 变量（如 rm = mkt - rf、pip = 0.0001）被误判为 shell 命令。
 */
const PYTHON_INLINE_C_RE = /\bpython3?(?:\.\d+)?\s+(?:-[A-Za-z0-9]+\s+)*-c\s+(['"])(?:\\.|(?!\1)[\s\S])*\1/g
const HEREDOC_OP_RE = /^<<(-)?\s*(?:\\([A-Za-z_]\w*)|'([A-Za-z_]\w*)'|"([A-Za-z_]\w*)"|([A-Za-z_]\w*))/

const POSIX_RM_CMD_RE = /(?:^|[;&|(\n]\s*)(?:(?:\/usr\/bin\/|\/bin\/)?\brm\b\s+)/
const WIN_DEL_CMD_RE = /(?:^|[;&|(\n]\s*)(?:(?:del|erase)\s+(?:\/[a-z]\s+)*\S|Remove-Item\s+)/i
const OPT_FLAGS = "(?:--?[A-Za-z0-9][A-Za-z0-9_-]*(?:=\\S+)?\\s+)*"
const BIN_PATH = "(?:[^\\s;&|()\"']*[\\\\/])?"
const ENV_PREFIX = `(?:${BIN_PATH}env\\s+${OPT_FLAGS})?(?:[A-Za-z_]\\w*=\\S*\\s+)*`
const PKG_INSTALL_RE = new RegExp(
  `(?:^|[;&|(\\n]\\s*)${ENV_PREFIX}(?:(?:${BIN_PATH}pip3?(?:\\.exe)?|${BIN_PATH}python3?(?:\\.\\d+)?(?:\\.exe)?\\s+${OPT_FLAGS}-m\\s+pip)\\s+${OPT_FLAGS}(?:install|uninstall|download|wheel)|${BIN_PATH}uv(?:\\.exe)?\\s+${OPT_FLAGS}(?:pip\\s+${OPT_FLAGS}(?:install|uninstall)|add|remove))\\b`,
  "i",
)
const GETSOURCE_RE = /\binspect\.getsource\s*\(/

/** 仅剥离行外真实未加引号、不在 `#` 注释内且存在闭合定界符行的 heredoc 正文；未闭合时 fail-closed 保留原文。 */
function stripClosedHeredocs(cmd: string): string {
  const lines = cmd.split("\n")
  const out: string[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]!
    out.push(line)
    const heredocs: { delim: string; stripTabs: boolean }[] = []
    let inSingle = false
    let inDouble = false
    for (let j = 0; j < line.length; j++) {
      const ch = line[j]!
      if (inSingle) {
        if (ch === "'") inSingle = false
        continue
      }
      if (inDouble) {
        if (ch === "\\" && j + 1 < line.length) { j++; continue }
        if (ch === '"') inDouble = false
        continue
      }
      if (ch === "\\" && j + 1 < line.length) { j++; continue }
      if (ch === "'") { inSingle = true; continue }
      if (ch === '"') { inDouble = true; continue }
      if (ch === "#" && (j === 0 || /[\s;&|(]/.test(line[j - 1]!))) break
      if (ch === "<" && line[j + 1] === "<" && line[j + 2] !== "<") {
        const m = HEREDOC_OP_RE.exec(line.slice(j))
        if (m) {
          heredocs.push({ delim: (m[2] ?? m[3] ?? m[4] ?? m[5])!, stripTabs: m[1] === "-" })
          j += m[0].length - 1
        }
      }
    }
    i++
    if (!heredocs.length) continue
    let cursor = i
    let allClosed = true
    for (const hd of heredocs) {
      let found = -1
      for (let k = cursor; k < lines.length; k++) {
        const candidate = lines[k]!.replace(/\r$/, "")
        const trimmed = hd.stripTabs ? candidate.replace(/^\t+/, "") : candidate
        if (trimmed === hd.delim) { found = k; break }
      }
      if (found === -1) { allClosed = false; break }
      cursor = found + 1
    }
    if (allClosed) i = cursor
  }
  return out.join("\n")
}

function stripEmbeddedScriptBodies(cmd: string): string {
  return stripClosedHeredocs(cmd).replace(PYTHON_INLINE_C_RE, "python -c ''")
}

export function evaluatePretoolCommand(command: string | undefined): string | null {
  if (!command || typeof command !== "string") return null
  const cmd = command.trim()
  if (!cmd) return null
  const shellSkeleton = stripEmbeddedScriptBodies(cmd)
  if (POSIX_RM_CMD_RE.test(shellSkeleton) || WIN_DEL_CMD_RE.test(shellSkeleton)) {
    return "禁止在 shell 中使用 rm 删除文件（会触发沙箱外审批挂起或误删产物）；修改脚本或结果请直接覆写原文件。"
  }
  if (PKG_INSTALL_RE.test(shellSkeleton)) {
    return "禁止在 shell 中直接运行 pip / uv 安装依赖（研究环境禁网）；如需安装扩展包，请改用 research_packages 工具。"
  }
  if (GETSOURCE_RE.test(cmd)) {
    return "禁止调用 inspect.getsource 翻查库源码；查询计量方法签名与可运行骨架请调用 research_inspect(action=\"methods\")。"
  }
  return null
}
