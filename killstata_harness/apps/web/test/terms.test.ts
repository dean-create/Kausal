// 文案规则：界面文字里不能出现内部标识符，用词统一。完整清单见 docs/ui-strings.md（bun scripts/ui-strings.ts 生成）。
import { describe, expect, test } from "bun:test"
import { collect } from "../../../scripts/ui-strings"

const all = collect(); const flat = Object.entries(all).flatMap(([f, list]) => list.map((s) => ({ f, s })))
const hits = (re: RegExp) => flat.filter(({ s }) => re.test(s)).map(({ f, s }) => `${f}: ${s.slice(0, 60)}`)

describe("界面文案", () => {
  test("清单不是空的（提取规则没坏）", () => { expect(flat.length).toBeGreaterThan(200) })
  test("界面文字里没有内部标识符（工具名、协议字段名）", () => {
    expect(hits(/research_deliver|save_result|exec_command|request_user_input|apply_patch|update_plan|commandExecution|dynamicToolCall|threadId|turnId|reasoning_content|app-server|Codex/)).toEqual([])
  })
  test("用词统一：停止（不说中断/终止）、密钥（不说令牌/token）、研究/这一轮（不说线程/回合）、重试（不说重新尝试）", () => {
    expect(hits(/中断|终止|令牌|线程|回合|重新尝试/)).toEqual([])
  })
  test("失败的命令说“失败 · 退出码”，不用裸的“退出 N”", () => {
    expect(hits(/退出 \d/)).toEqual([])
  })
})
