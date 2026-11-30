import { afterEach, describe, expect, test } from "bun:test"
import { api, isDemoReadOnly, setDemoReadOnly } from "../src/api"

afterEach(() => setDemoReadOnly(false))
describe("演示API边界", () => {
  test("显式只读状态拒绝读取、写入和事件流", async () => {
    setDemoReadOnly(true)
    expect(isDemoReadOnly()).toBe(true)
    await expect(api.workspaces()).rejects.toThrow("录制演示只供查看")
    await expect(api.createWorkspace("不应创建")).rejects.toThrow("录制演示只供查看")
    await expect(api.startTurn("w", "t", "不应执行")).rejects.toThrow("录制演示只供查看")
    await expect(api.reply("w", "i", { kind: "decision", approve: true })).rejects.toThrow("录制演示只供查看")
    expect(() => api.events("w", () => {}, () => {})).toThrow("录制演示只供查看")
    setDemoReadOnly(false)
    expect(isDemoReadOnly()).toBe(false)
  })
})
