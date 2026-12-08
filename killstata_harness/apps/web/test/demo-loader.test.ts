import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { DEMO_ID, DEMO_ROOT, type DemoManifest, type DemoRecording } from "../src/demo-format"
import { validateDemoManifest, validateDemoRecording, demoFileURL, fetchAndVerifyDemoFile, loadDemo } from "../src/demo-loader"
const encode = (x: unknown) => new TextEncoder().encode(JSON.stringify(x))
const sha = (x: Uint8Array) => createHash("sha256").update(x).digest("hex")
const thread = "demo-thread"
function recording(): DemoRecording {
  return { schema: "killstata_demo_recording", version: 1, meta: { id: DEMO_ID, title: "合成面板", source: "scripted-offline", thread, note: "离线预设流程。",
    toolchain: { codexVersion: "0.166.0", pythonVersion: "3.12.11", engineDigest: "a".repeat(64) },
    facts: { leftRows: 48, rightRows: 50, matchedRows: 48, entityCount: 8, years: [2015, 2020], feCoefficient: 2.5 } },
    events: [{ t: 0, ev: { seq: 1, type: "turn.started", threadId: thread, turnId: "turn" } },
      { t: 10, ev: { seq: 2, type: "item.completed", threadId: thread, turnId: "turn", item: { id: "answer", type: "agentMessage", text: "匹配48行。" } } },
      { t: 20, ev: { seq: 3, type: "turn.completed", threadId: thread, turnId: "turn", status: "completed" } }] }
}
function fixture() {
  const rec = recording(), body = encode(rec), input = new TextEncoder().encode("unit_id,year,x\nU1,2015,1\n")
  const manifest: DemoManifest = { schema: "killstata_demo_manifest", version: 1, id: DEMO_ID, recording: { path: "recording.json", sha256: sha(body), bytes: body.length }, files: [{ path: "inputs/合成 表.csv", sha256: sha(input), bytes: input.length, role: "input", rows: 1 }] }
  const responses = new Map<string, Uint8Array>([[`${DEMO_ROOT}/manifest.json`, encode(manifest)], [`${DEMO_ROOT}/recording.json`, body], [`${DEMO_ROOT}/inputs/${encodeURIComponent("合成 表.csv")}`, input]])
  const calls: string[] = []
  const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    const p = String(url); calls.push(p)
    if (init?.signal?.aborted) throw init.signal.reason
    const bytes = responses.get(p)
    return bytes ? new Response(bytes) : new Response("<!doctype html><html>fallback</html>")
  }) as typeof fetch
  return { rec, manifest, responses, calls, fetcher }
}

describe("公开演示验证", () => {
  test("接受受支持清单、录制及中文安全文件路径（含 outputs/package.zip，拒绝其他 zip）", () => {
    const f = fixture()
    const zipBytes = new TextEncoder().encode("PK\x03\x04demo")
    f.manifest.files.push({ path: "outputs/package.zip", sha256: sha(zipBytes), bytes: zipBytes.length, role: "output" })
    expect(validateDemoManifest(f.manifest)).toEqual(f.manifest)
    expect(validateDemoRecording(f.rec)).toEqual(f.rec)
    expect(demoFileURL(f.manifest, "inputs/合成 表.csv")).toBe(`${DEMO_ROOT}/inputs/${encodeURIComponent("合成 表.csv")}`)
    expect(demoFileURL(f.manifest, "outputs/package.zip")).toBe(`${DEMO_ROOT}/outputs/package.zip`)
    const badZip = fixture().manifest
    badZip.files[0]!.path = "outputs/other.zip"
    expect(() => validateDemoManifest(badZip)).toThrow()
  })
  test("清单拒绝未知版本、错ID、坏hash、重复文件、超额与坏行数", () => {
    const mutations = [(m: any) => m.version = 2, (m: any) => m.id = "other", (m: any) => m.recording.sha256 = "x", (m: any) => m.files.push(m.files[0]), (m: any) => m.recording.bytes = 100_000_000, (m: any) => m.files[0].rows = -1]
    for (const change of mutations) { const m = fixture().manifest; change(m); expect(() => validateDemoManifest(m)).toThrow() }
  })
  test("拒绝未声明、穿越、控制字符、反斜杠、百分号和外部地址", () => {
    const f = fixture()
    for (const p of ["inputs/missing.csv", "../private.csv", "/api/settings", "inputs/../x", "inputs/..", "inputs/a\\b", "inputs/%2e%2e/x", "inputs/a?x=1", "inputs/a#x", "https://evil.test/x", "inputs/a\u0000.csv"]) {
      expect(() => demoFileURL(f.manifest, p)).toThrow()
      const m = fixture().manifest; m.files[0]!.path = p
      if (p !== "inputs/missing.csv") expect(() => validateDemoManifest(m)).toThrow()
    }
  })
  test("录制拒绝错误来源、非有限facts、坏事件/时间顺序与错研究归属", () => {
    const changes = [(r: any) => r.meta.source = "real", (r: any) => r.meta.facts.feCoefficient = NaN, (r: any) => r.meta.facts.years = [2020, 2015], (r: any) => r.events[1].t = -1, (r: any) => r.events[1].t = 100_000_000, (r: any) => r.events[1].ev.threadId = "other", (r: any) => r.events[1].ev.item = null, (r: any) => r.events[1].ev.type = "unknown"]
    for (const change of changes) { const r = recording(); change(r); expect(() => validateDemoRecording(r)).toThrow() }
  })
  test("录制拒绝会让结果/提问渲染崩溃的嵌套结构", () => {
    for (const ev of [
      { seq: 2, type: "result.saved", result: { threadId: thread, summary: { terms: null } } },
      { seq: 2, type: "interaction.requested", interaction: { id: "i", threadId: thread, turnId: "turn", kind: "question", questions: [{ id: "q", options: null }] } },
      { seq: 2, type: "delivery.created", delivery: { threadId: thread, reproduction: { status: "unknown" } } },
    ]) { const r = recording(); r.events[1]!.ev = ev as any; expect(() => validateDemoRecording(r)).toThrow() }
  })
  for (const kind of ["permissions", "fileChange", "command"]) test(`${kind}说明接受可选文本并拒绝非文本值`, () => {
    const make = (reason: unknown) => {
      const r = recording()
      r.events[1]!.ev = { seq: 2, type: "interaction.requested", interaction: { id: "i", threadId: thread, turnId: "turn", kind, command: "python analysis.py", network: false, reason } } as any
      return r
    }
    for (const reason of [undefined, null, "录制时预设说明"]) expect(validateDemoRecording(make(reason))).toBeDefined()
    for (const reason of [{ broken: true }, [], 1, false]) expect(() => validateDemoRecording(make(reason))).toThrow("录制交互说明")
  })
  test("文件名中的C1控制字符与录制的负小数起点被拒绝", () => {
    const f = fixture(); f.manifest.files[0]!.path = "inputs/a\u0085.csv"
    expect(() => validateDemoManifest(f.manifest)).toThrow()
    const r = recording(); r.events[0]!.t = -0.5
    expect(() => validateDemoRecording(r)).toThrow()
  })
})

describe("公开演示加载", () => {
  test("重算SHA不能让坏交互说明通过播放前校验", async () => {
    for (const kind of ["permissions", "fileChange", "command"]) {
      const f = fixture()
      f.rec.events[1]!.ev = { seq: 2, type: "interaction.requested", interaction: { id: "i", threadId: thread, turnId: "turn", kind, command: "python analysis.py", network: false, reason: { broken: true } } } as any
      const bytes = encode(f.rec); f.manifest.recording = { path: "recording.json", sha256: sha(bytes), bytes: bytes.length }
      f.responses.set(`${DEMO_ROOT}/recording.json`, bytes); f.responses.set(`${DEMO_ROOT}/manifest.json`, encode(f.manifest))
      await expect(loadDemo(undefined, f.fetcher)).rejects.toThrow("录制交互说明")
    }
  })
  test("初始加载仅核清单与录制（不预先下载 package.zip 等附件），按需下载时校验 SHA/字节并防篡改", async () => {
    const f = fixture()
    const zipBytes = new TextEncoder().encode("PK\x03\x04synthetic-package")
    f.manifest.files.push({ path: "outputs/package.zip", sha256: sha(zipBytes), bytes: zipBytes.length, role: "output" })
    f.responses.set(`${DEMO_ROOT}/manifest.json`, encode(f.manifest))
    f.responses.set(`${DEMO_ROOT}/outputs/package.zip`, zipBytes)

    expect(await loadDemo(undefined, f.fetcher)).toEqual({ manifest: f.manifest, recording: f.rec })
    expect(f.calls).toEqual([`${DEMO_ROOT}/manifest.json`, `${DEMO_ROOT}/recording.json`])

    // 按需下载复现包时触发拉取并校验 SHA-256
    const verified = await fetchAndVerifyDemoFile(f.manifest, "outputs/package.zip", undefined, f.fetcher)
    expect(verified).toEqual(zipBytes)
    expect(f.calls).toEqual([`${DEMO_ROOT}/manifest.json`, `${DEMO_ROOT}/recording.json`, `${DEMO_ROOT}/outputs/package.zip`])

    // 篡改字节或缺失文件在按需下载时被拒
    f.responses.set(`${DEMO_ROOT}/outputs/package.zip`, new TextEncoder().encode("PK\x03\x04tampered-package!"))
    await expect(fetchAndVerifyDemoFile(f.manifest, "outputs/package.zip", undefined, f.fetcher)).rejects.toThrow("SHA")
    f.responses.delete(`${DEMO_ROOT}/outputs/package.zip`)
    await expect(fetchAndVerifyDemoFile(f.manifest, "outputs/package.zip", undefined, f.fetcher)).rejects.toThrow()
  })
  test("缺文件返回SPA HTML、坏JSON、错误SHA和不符字节均拒播或拒下载", async () => {
    for (const target of ["manifest", "recording", "json"]) {
      const f = fixture()
      if (target === "manifest") f.responses.delete(`${DEMO_ROOT}/manifest.json`)
      if (target === "recording") f.responses.set(`${DEMO_ROOT}/recording.json`, new TextEncoder().encode("tampered"))
      if (target === "json") f.responses.set(`${DEMO_ROOT}/manifest.json`, new TextEncoder().encode("{"))
      await expect(loadDemo(undefined, f.fetcher)).rejects.toThrow()
    }
    for (const target of ["file", "bytes"]) {
      const f = fixture(), file = [...f.responses.keys()].at(-1)!
      if (target === "file") f.responses.delete(file)
      if (target === "bytes") { f.manifest.files[0]!.bytes++; f.responses.set(`${DEMO_ROOT}/manifest.json`, encode(f.manifest)) }
      const { manifest } = await loadDemo(undefined, f.fetcher)
      await expect(fetchAndVerifyDemoFile(manifest, "inputs/合成 表.csv", undefined, f.fetcher)).rejects.toThrow()
    }
  })
  test("路径不合法时请求停在清单；取消不继续取素材", async () => {
    const f = fixture(); f.manifest.files[0]!.path = "../secret"; f.responses.set(`${DEMO_ROOT}/manifest.json`, encode(f.manifest))
    await expect(loadDemo(undefined, f.fetcher)).rejects.toThrow(); expect(f.calls).toEqual([`${DEMO_ROOT}/manifest.json`])
    const g = fixture(), c = new AbortController(); c.abort()
    await expect(loadDemo(c.signal, g.fetcher)).rejects.toThrow(); expect(g.calls).toHaveLength(0)
  })
  test("无Content-Length的过大流也提前停止读取", async () => {
    let cancelled = false, pulls = 0
    const fetcher = (async () => new Response(new ReadableStream({ pull(c) { pulls++; c.enqueue(new Uint8Array(40_000)) }, cancel() { cancelled = true } }))) as typeof fetch
    await expect(loadDemo(undefined, fetcher)).rejects.toThrow()
    expect(cancelled).toBe(true); expect(pulls).toBeLessThan(6)
  })
  test("声明超大文件时取消响应流，不继续保持下载", async () => {
    let cancelled = false
    const fetcher = (async () => new Response(new ReadableStream({ cancel() { cancelled = true } }), { headers: { "content-length": "100000000" } })) as typeof fetch
    await expect(loadDemo(undefined, fetcher)).rejects.toThrow()
    expect(cancelled).toBe(true)
  })
})
