/**
 * Codex PreToolUse（Bash）前置硬阻断规则（零副作用纯函数，便于单测）。
 * 仅拦截明确违规的高危/无意义 shell 操作；检测 shell 命令时先剥离 heredoc 与 python -c 内联代码体，
 * 严防多行实证脚本中的 Python 变量（如 rm = mkt - rf、pip = 0.0001）被误判为 shell 命令。
 */
const HEREDOC_BODY_RE = /<<[-~]?\s*(['"]?)([A-Za-z_]\w*)\1[^\n]*\n[\s\S]*?(?:\n\2(?=\r?\n|$)|$)/g
const PYTHON_INLINE_C_RE = /\bpython3?(?:\.\d+)?\s+(?:-[A-Za-z0-9]+\s+)*-c\s+(['"])(?:\\.|(?!\1)[\s\S])*\1/g

const RM_CMD_RE = /(?:^|[;&|(\n]\s*)(?:(?:\/usr\/bin\/|\/bin\/)?rm\s+|(?:del|erase)\s+(?:\/[a-z]\s+)*\S|Remove-Item\s+)/i
const PKG_INSTALL_RE = /(?:^|[;&|(\n]\s*)(?:(?:pip3?|python3?(?:\.\d+)?\s+-m\s+pip)\s+(?:install|uninstall|download|wheel)|uv\s+(?:pip\s+(?:install|uninstall)|add|remove))\b/i
const GETSOURCE_RE = /\binspect\.getsource\s*\(/

function stripEmbeddedScriptBodies(cmd: string): string {
  return cmd
    .replace(HEREDOC_BODY_RE, "<<HEREDOC_STRIPPED\n")
    .replace(PYTHON_INLINE_C_RE, "python -c ''")
}

export function evaluatePretoolCommand(command: string | undefined): string | null {
  if (!command || typeof command !== "string") return null
  const cmd = command.trim()
  if (!cmd) return null
  const shellSkeleton = stripEmbeddedScriptBodies(cmd)
  if (RM_CMD_RE.test(shellSkeleton)) {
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
