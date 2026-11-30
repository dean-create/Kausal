// Codex Stop Hook：本轮最终回答像在报告估计结果、却没有成功交付，就要求模型继续一次（完成交付或说明为什么不交付）。
// 不联网、不读密钥；任何异常都放行（退出 0、无输出），由 Gateway 在回合结束时标记。
// 用法：bun delivery-gate.ts <gate 目录>。gate 目录由 Gateway 写入，模型的沙箱写不到那里。
import { existsSync, writeFileSync } from "node:fs"
import path from "node:path"
import { looksLikeRegressionResult } from "../src/gate-rule"

try {
  const gate = process.argv[2]; if (!gate) process.exit(0)
  const input = JSON.parse(await Bun.stdin.text())
  const turn = String(input.turn_id ?? ""); if (!/^[0-9a-zA-Z-]+$/.test(turn)) process.exit(0)
  if (!looksLikeRegressionResult(input.last_assistant_message)) process.exit(0)
  if (existsSync(path.join(gate, `${turn}.delivered`))) process.exit(0)
  // 每个回合最多强制继续一次：既看 Codex 给的 stop_hook_active，也自己落一个标记，两者任一成立都放行。
  const blocked = path.join(gate, `${turn}.blocked`)
  if (input.stop_hook_active === true || existsSync(blocked)) process.exit(0)
  writeFileSync(blocked, "1")
  console.log(JSON.stringify({ decision: "block", reason: "你的回答里包含回归或估计结果，但本轮没有成功调用 research_deliver。请先用 research_deliver 交付结果文件（报告、表图、结果数据，并提供能从原始输入重新生成它们的 .py 入口脚本）；如果确实不应交付，请明确说明原因。不要修改已有结论。" }))
} catch {
  process.exit(0)
}
