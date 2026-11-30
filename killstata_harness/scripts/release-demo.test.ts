import { afterEach, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { createHash } from "node:crypto"
import path from "node:path"
import { DEMO_ID } from "../apps/web/src/demo-format"

const root = path.resolve(import.meta.dir, ".."), dirs: string[] = []
afterEach(() => { for (const p of dirs.splice(0)) rmSync(p, { recursive: true, force: true }) })
const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")
async function fixture() {
  const release = await import("./release")
  expect(typeof (release as any).collectDemoAssets, "demo release preflight is missing").toBe("function")
  const base = mkdtempSync(path.join(root, ".cache/release-demo-")); dirs.push(base)
  const dist = path.join(base, "dist"), demo = path.join(dist, "demos", DEMO_ID), canonical = path.join(root, "engine/tests/fixtures")
  mkdirSync(demo, { recursive: true })
  const add = (name: string, bytes: Uint8Array, role: string, rows?: number) => { const full = path.join(demo, name); mkdirSync(path.dirname(full), { recursive: true }); writeFileSync(full, bytes); return { path: name, sha256: hash(bytes), bytes: bytes.length, role, ...(rows === undefined ? {} : { rows }) } }
  const files = [add("inputs/synthetic_panel_predictors.csv", readFileSync(path.join(canonical, "synthetic_panel_predictors.csv")), "input", 48), add("inputs/synthetic_panel_outcomes.csv", readFileSync(path.join(canonical, "synthetic_panel_outcomes.csv")), "input", 50), add("README.md", Buffer.from("public synthetic fixture"), "output"), add("outputs/report.md", Buffer.from("synthetic report"), "output")]
  const recording: any = { schema: "killstata_demo_recording", version: 1, meta: { id: DEMO_ID, title: "合成单元夹具", source: "scripted-offline", thread: "demo-thread", note: "Not a research acceptance", toolchain: { codexVersion: "0.166.0", pythonVersion: "3.12.13", engineDigest: "a".repeat(64) }, facts: { leftRows: 48, rightRows: 50, matchedRows: 48, entityCount: 8, years: [2015, 2020], feCoefficient: 2.5 } }, events: [
    { t: 0, ev: { seq: 1, type: "result.saved", result: { id: "r", threadId: "demo-thread", turnId: "t", path: "main_result.json", modifiedAt: 0, summary: { label: "主规格", dependent: "y", library: "pyfixest.feols", modelClass: "Feols", spec: "y ~ x | unit_id + year", vcovType: "CRV1", nobs: 48, fixedEffects: ["unit_id", "year"], clusters: { variables: ["unit_id"], counts: { unit_id: 8 } }, termCount: 1, terms: [{ name: "x", estimate: 2.5, stdError: 0.1, p: 0.01 }] } } } },
    { t: 1, ev: { seq: 2, type: "delivery.created", delivery: { id: "d", threadId: "demo-thread", title: "合成交付", summary: "unit fixture", createdAt: 0, files: [{ path: "report.md", size: files[3]!.bytes, sha256: files[3]!.sha256, role: "result" }], reproduction: { status: "reproduced", reason: "fixture", note: "not scientific acceptance", files: [{ path: "report.md", result: "match" }] } } } },
  ] }
  const manifest: any = { schema: "killstata_demo_manifest", version: 1, id: DEMO_ID, recording: { path: "recording.json", sha256: "", bytes: 0 }, files }
  const save = () => { const b = Buffer.from(JSON.stringify(recording)); writeFileSync(path.join(demo, "recording.json"), b); manifest.recording = { path: "recording.json", sha256: hash(b), bytes: b.length }; writeFileSync(path.join(demo, "manifest.json"), JSON.stringify(manifest)) }
  save()
  return { collect: (release as any).collectDemoAssets as (dist: string, canonical: string) => { rel: string; bytes: Buffer }[], base, dist, demo, canonical, manifest, recording, save }
}
test("发行只收已核同一字节的显式演示文件，源变化不会改变待写Buffer", async () => {
  const f = await fixture(), assets = f.collect(f.dist, f.canonical)
  expect(assets.map((a) => a.rel).sort()).toEqual(["manifest.json", "recording.json", ...f.manifest.files.map((x: any) => x.path)].map((x) => `apps/web/dist/demos/${DEMO_ID}/${x}`).sort())
  const captured = assets.find((a) => a.rel.endsWith("outputs/report.md"))!.bytes
  writeFileSync(path.join(f.demo, "outputs/report.md"), "changed after preflight")
  expect(captured.toString()).toBe("synthetic report")
})
test("坏hash、额外未声明文件、危险路径和符号链接均拒发布", async () => {
  for (const kind of ["hash", "extra", "path", "symlink"]) {
    const f = await fixture(), file = path.join(f.demo, "outputs/report.md")
    if (kind === "hash") writeFileSync(file, "corrupt")
    if (kind === "extra") writeFileSync(path.join(f.demo, "private.json"), "synthetic private marker")
    if (kind === "path") { f.manifest.files[0].path = "../private.csv"; f.save() }
    if (kind === "symlink") { rmSync(file); symlinkSync(path.join(f.canonical, "synthetic_panel_predictors.csv"), file) }
    expect(() => f.collect(f.dist, f.canonical), kind).toThrow()
  }
})
test("自洽hash仍不能替换公开原CSV、伪造行数或失去实际结果/复现事件", async () => {
  for (const kind of ["input", "rows", "coefficient", "result", "delivery"]) {
    const f = await fixture()
    if (kind === "input") { const b = Buffer.from("unit_id,year,x\nwrong,2015,999\n"); writeFileSync(path.join(f.demo, f.manifest.files[0].path), b); Object.assign(f.manifest.files[0], { sha256: hash(b), bytes: b.length }) }
    if (kind === "rows") f.recording.meta.facts.matchedRows = 47
    if (kind === "coefficient") f.recording.meta.facts.feCoefficient = 0.123
    if (kind === "result") f.recording.events = f.recording.events.filter((x: any) => x.ev.type !== "result.saved")
    if (kind === "delivery") f.recording.events[1].ev.delivery.reproduction.status = "failed"
    f.save(); expect(() => f.collect(f.dist, f.canonical), kind).toThrow()
  }
})
test("缺演示素材时拒绝发行，不把SPA回退HTML当录制", async () => {
  const f = await fixture(); rmSync(path.join(f.demo, "recording.json"))
  expect(() => f.collect(f.dist, f.canonical)).toThrow()
})
