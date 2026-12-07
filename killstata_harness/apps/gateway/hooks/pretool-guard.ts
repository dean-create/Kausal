// Codex PreToolUse Hook（Codex 0.174+ hookSpecificOutput.permissionDecision: "deny"）：
// 确定性事前阻断高危或违规 shell 命令（rm/del/Remove-Item 删文件、直接 pip/uv 装包、inspect.getsource 翻库源码）。
// 不联网、不读密钥；任何解析异常均安全放行（退出 0、无输出），不阻塞正常研究流程。
import { evaluatePretoolCommand } from "../src/pretool-rule"

try {
  const input = JSON.parse(await Bun.stdin.text())
  const toolInput = input?.tool_input
  const cmd = typeof toolInput?.command === "string"
    ? toolInput.command
    : typeof toolInput?.cmd === "string"
      ? toolInput.cmd
      : ""
  const reason = evaluatePretoolCommand(cmd)
  if (reason) {
    console.log(JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: reason,
      },
    }))
  }
} catch {
  process.exit(0)
}
