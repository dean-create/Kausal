import { expect, test } from "bun:test"
import { TurnMonitor } from "../src/circuit"

function fixture() { let time = 0; const monitor = new TurnMonitor(() => {}, () => time); return { monitor, at: (n: number) => time = n } }
test("结束前不足tick的尾段也计入同一个活动时钟", () => {
  const f = fixture(); f.monitor.begin("t", "u"); f.at(2000); f.monitor.tick(() => false); f.at(2350)
  expect(f.monitor.end("t")?.activeMs).toBe(2350)
})
test("等待边界及时推进；重复waiting不双计，读取与结束一致", () => {
  const f = fixture(); f.monitor.begin("t", "u"); f.at(1250); f.monitor.setWaiting("t", true)
  f.at(1750); f.monitor.setWaiting("t", true)
  f.at(2250); expect(f.monitor.timing("t")).toMatchObject({ phase: "waiting", activeMs: 1250, waitingMs: 1000 })
  f.monitor.setWaiting("t", false); f.at(2500)
  const end = f.monitor.end("t")!
  expect(end.activeMs).toBe(1500); expect(end.timing).toMatchObject({ turnId: "u", phase: "ended", startedAt: 0, activeMs: 1500, waitingMs: 1000, observedAt: 2500 })
  expect(f.monitor.timing("t")).toBeUndefined()
})
test("重复turn.started不能重置已记录时长或命令预算", () => {
  const f = fixture(); f.monitor.begin("t", "u"); f.monitor.command("t"); f.at(500); f.monitor.begin("t", "u"); f.at(1000)
  const end = f.monitor.end("t")!
  expect(end.commands).toBe(1); expect(end.activeMs).toBe(1000)
})
test("各研究时钟互不串线，旧结束记录不会继续累积", () => {
  const f = fixture(); f.monitor.begin("a", "u1"); f.at(500); f.monitor.begin("b", "u2"); f.monitor.setWaiting("a", true)
  f.at(1000); const a = f.monitor.end("a")!
  expect(a.timing).toMatchObject({ activeMs: 500, waitingMs: 500 }); expect(f.monitor.timing("b")).toMatchObject({ activeMs: 500, waitingMs: 0 })
  f.at(2000); expect(a.activeMs).toBe(500); expect(f.monitor.timing("b")?.activeMs).toBe(1500)
})
test("系统时间回退不会产生负数或重复累计同一段", () => {
  const f = fixture(); f.monitor.begin("t", "u"); f.at(1000); expect(f.monitor.timing("t")?.activeMs).toBe(1000)
  f.at(900); expect(f.monitor.timing("t")?.activeMs).toBe(1000)
  f.at(1100); expect(f.monitor.end("t")?.activeMs).toBe(1100)
})
