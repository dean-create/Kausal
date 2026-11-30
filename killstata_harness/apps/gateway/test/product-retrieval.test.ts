// 合成冻结产品；不启动Native、Provider、Python或任何候选helper。
import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import * as childProcess from "node:child_process"
import path from "node:path"
import * as snapshots from "../src/execution-snapshot"

const parent = path.resolve(import.meta.dir, "../../../.cache/product-retrieval-tests")
const common = ["data-check", "research-workflow"], names = ["data-check", "did", "iv", "panel-fe", "psm", "rdd", "research-workflow"]
const descriptions: Record<string, string> = {
  "research-workflow": "研究通用 workflow research", "data-check": "数据检查 data check",
  did: "政策效应 双重差分 staggered treatment policy regression", iv: "工具变量 内生性 instrumental endogenous regression",
  "panel-fe": "面板固定效应 panel fixed effects regression", psm: "匹配平衡 matching propensity balance regression", rdd: "断点阈值 cutoff discontinuity regression",
}
const sha = (value: Buffer | string) => createHash("sha256").update(value).digest("hex")
const retrieve = (ref: unknown, query: unknown): any => (snapshots as any).retrieveProductSkills(ref, query)
let directory: string, spawn: ReturnType<typeof spyOn>, exec: ReturnType<typeof spyOn>
beforeEach(() => {
  fs.mkdirSync(parent, { recursive: true }); directory = fs.mkdtempSync(path.join(parent, "case-"))
  spawn = spyOn(childProcess, "spawn").mockImplementation((() => { throw new Error("PROCESS_POISON") }) as any)
  exec = spyOn(childProcess, "execFileSync").mockImplementation((() => { throw new Error("PROCESS_POISON") }) as any)
})
afterEach(() => { expect(spawn).not.toHaveBeenCalled(); expect(exec).not.toHaveBeenCalled(); mock.restore() })
function fixture(entries: Record<string, string> = descriptions, suffix = "default") {
  const root = path.join(directory, suffix), sources = { baseInstructions: path.join(root, "base.md"), compactPrompt: path.join(root, "compact.md"), skills: path.join(root, "skills") }
  fs.mkdirSync(sources.skills, { recursive: true }); fs.writeFileSync(sources.baseInstructions, "frozen-base\n"); fs.writeFileSync(sources.compactPrompt, "frozen-compact\n")
  for (const [name, description] of Object.entries(entries)) {
    fs.mkdirSync(path.join(sources.skills, name, "helpers"), { recursive: true })
    fs.writeFileSync(path.join(sources.skills, name, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\nBODY_ONLY_CANARY instrumental cutoff ${name}\n`)
    fs.writeFileSync(path.join(sources.skills, name, "helpers/run.py"), "raise RuntimeError('HELPER_POISON')\n", { mode: 0o755 })
    fs.writeFileSync(path.join(sources.skills, name, "helpers/data.bin"), Buffer.from([0, 255, 19]))
  }
  const product = snapshots.captureProductSnapshot(path.join(root, "product"), sources)
  return { product, sources, ref: { directory: product.directory, expectedDigest: product.digest } }
}
function mustReject(ref: unknown, query: unknown) {
  try { retrieve(ref, query); throw new Error("EXPECTED_REJECTION") }
  catch (error) { expect(error).toBeInstanceOf(snapshots.ExecutionSnapshotError); expect((error as Error).message).not.toContain(directory); expect((error as Error).message).not.toContain("PRIVATE_CANARY") }
}

test("公开元数据确定性中英检索与目录通用规则，重复词不增权且正文不参与", () => {
  expect(typeof (snapshots as any).retrieveProductSkills).toBe("function")
  const f = fixture(), query = "处理工具变量与内生性", result = retrieve(f.ref, query)
  expect(result).toEqual({ ruleVersion: "metadata_idf@1", sourceProductDigest: f.product.digest, querySHA256: sha(query), names: [...common, "iv"].sort(), fallback: null })
  expect(retrieve(f.ref, "INSTRUMENTAL").names).toEqual(result.names)
  expect(retrieve(f.ref, "ｉｎｓｔｒｕｍｅｎｔａｌ instrumental instrumental").names).toEqual(result.names)
  expect(retrieve(f.ref, "policy").names).toEqual([...common, "did"].sort())
  expect(retrieve(f.ref, "BODY_ONLY_CANARY")).toMatchObject({ names, fallback: "no_match" })
  const generic = fixture({ garden: "orchards 果园", music: "melody 音乐", tools: "lathe 车床" }, "generic")
  expect(retrieve(generic.ref, "orchards").names).toEqual(["garden"])
  expect(retrieve(generic.ref, "音乐").names).toEqual(["music"])
  expect(retrieve(generic.ref, "music melody melody").querySHA256).toBe(sha("music melody melody"))
})

test("弱词、空查询和过宽命中显式保全，空技能库返回empty_library", () => {
  const f = fixture()
  for (const query of ["regression", "", "unrelated"]) expect(retrieve(f.ref, query)).toMatchObject({ names, fallback: "no_match" })
  expect(retrieve(f.ref, "policy instrumental panel matching cutoff")).toMatchObject({ names, fallback: "broad_match" })
  const empty = fixture({}, "empty")
  expect(retrieve(empty.ref, "policy")).toMatchObject({ names: [], fallback: "empty_library" })
  const onlyCommon = fixture({ "research-workflow": "general", "data-check": "general" }, "common")
  expect(retrieve(onlyCommon.ref, "general")).toMatchObject({ names: common, fallback: "no_match" })
  const boundary = fixture({ alpha: "shared ambiguous", beta: "shared ambiguous", gamma: "ambiguous", delta: "separate", epsilon: "distinct", zeta: "other" }, "df-boundary")
  expect(retrieve(boundary.ref, "shared")).toMatchObject({ names: ["alpha", "beta"], fallback: null })
  expect(retrieve(boundary.ref, "ambiguous")).toMatchObject({ names: ["alpha", "beta", "delta", "epsilon", "gamma", "zeta"], fallback: "no_match" })
})

test("冻结ref不借live，所选技能全helper按原capture复制且默认static字节不变", () => {
  const f = fixture(), before = fs.readFileSync(path.join(f.product.directory, "manifest.json")), same = snapshots.captureProductSnapshot(path.join(directory, "same-static"), f.sources, { kind: "static" })
  expect(fs.readFileSync(path.join(same.directory, "manifest.json"))).toEqual(before)
  fs.writeFileSync(path.join(f.sources.skills, "iv/SKILL.md"), "LIVE_POISON")
  const selected = retrieve(f.ref, "instrumental"), frozenSources = { baseInstructions: path.join(f.product.directory, "base-instructions.md"), compactPrompt: path.join(f.product.directory, "compact-prompt.md"), skills: path.join(f.product.directory, "skills") }
  const subset = snapshots.captureProductSnapshot(path.join(directory, "selected"), frozenSources, { kind: "retrieved", names: selected.names })
  expect(Object.keys(subset.files).filter(name => name.endsWith("/SKILL.md")).map(name => name.split("/")[1])).toEqual(selected.names)
  for (const name of selected.names) for (const file of ["helpers/run.py", "helpers/data.bin"]) expect(fs.readFileSync(path.join(subset.directory, "skills", name, file))).toEqual(fs.readFileSync(path.join(f.product.directory, "skills", name, file)))
  expect(fs.lstatSync(path.join(subset.directory, "skills/iv/helpers/run.py")).mode & 0o777).toBe(0o755)
  expect(fs.existsSync(path.join(subset.directory, "skills/rdd"))).toBe(false)
  expect(fs.readFileSync(path.join(f.product.directory, "manifest.json"))).toEqual(before)
  expect(snapshots.readProductSnapshot(subset.directory)?.digest).toBe(subset.digest)
})

test("保守标量解析支持引号；缺失、复杂、重复与注入元数据全保回退不执行", () => {
  for (const [index, description] of ['"instrumental 内生性"', "'instrumental it''s safe'"].entries()) {
    const f = fixture({ alpha: description, beta: "unrelated" }, "quoted-"+index)
    expect(retrieve(f.ref, "instrumental")).toMatchObject({ names: ["alpha"], fallback: null })
  }
  const crlf = fixture({ alpha: "instrumental", beta: "other" }, "crlf")
  const marker = path.join(crlf.sources.skills, "alpha/SKILL.md"); fs.writeFileSync(marker, fs.readFileSync(marker, "utf8").replace(/\n/g, "\r\n"))
  const crlfProduct = snapshots.captureProductSnapshot(path.join(directory, "crlf-product"), crlf.sources)
  expect(retrieve({ directory: crlfProduct.directory, expectedDigest: crlfProduct.digest }, "instrumental").names).toEqual(["alpha"])
  const unsupported = ["no metadata\n", "---\nname: alpha\n---\n", "---\nname: other\ndescription: instrumental\n---\n",
    "---\nname: alpha\ndescription: instrumental\ndescription: other\n---\n", "---\nname: alpha\ndescription: [instrumental]\n---\n",
    "---\nname: alpha\ndescription: |\n  instrumental\n---\n", "---\nname: alpha\ndescription: !!python/object/apply:os.system PRIVATE_CANARY\n---\n",
    "---\nname: alpha\ndescription: instrumental\ncommand: PRIVATE_CANARY\n---\n", "---\nname: alpha\ndescription: \"unclosed\n---\n"]
  for (const [index, raw] of unsupported.entries()) {
    const f = fixture({ alpha: "instrumental", beta: "unrelated" }, "unsupported-"+index)
    fs.writeFileSync(path.join(f.sources.skills, "alpha/SKILL.md"), raw)
    const frozen = snapshots.captureProductSnapshot(path.join(directory, "unsupported-product-"+index), f.sources)
    const result = retrieve({ directory: frozen.directory, expectedDigest: frozen.digest }, "instrumental")
    expect(result).toMatchObject({ names: ["alpha", "beta"], fallback: "metadata_unsupported" }); expect(JSON.stringify(result)).not.toContain("PRIVATE_CANARY")
  }
})

test("坏query在source IO前拒；错ref、变字节与链接不能变为检索fallback", () => {
  const stat = spyOn(fs, "lstatSync"), open = spyOn(fs, "openSync")
  try { for (const query of [null, 3, "x\0PRIVATE_CANARY", "\ud800", "界".repeat(5462)]) mustReject({ directory: "/PRIVATE_CANARY", expectedDigest: "0".repeat(64) }, query); expect(stat).not.toHaveBeenCalled(); expect(open).not.toHaveBeenCalled() }
  finally { stat.mockRestore(); open.mockRestore() }
  const f = fixture(), alias = path.join(directory, "alias"); fs.symlinkSync(f.product.directory, alias)
  for (const ref of [null, {}, { ...f.ref, extra: true }, { ...f.ref, expectedDigest: "0".repeat(64) }, { ...f.ref, directory: "relative" }, { ...f.ref, directory: alias }, { ...f.ref, directory: path.join(directory, "absent") }]) mustReject(ref, "policy")
  expect(retrieve(f.ref, "x".repeat(16384)).fallback).toBe("no_match")
  mustReject(fixture({ "中文": "policy" }, "non-retrievable-name").ref, "policy")
  for (const [index, kind] of ["bytes", "helper-link", "metadata-link"].entries()) {
    const current = fixture(undefined, "broken-"+index), marker = path.join(current.product.directory, "skills/iv/SKILL.md"), helper = path.join(current.product.directory, "skills/iv/helpers/run.py")
    if (kind === "bytes") fs.writeFileSync(marker, "changed")
    else { const file = kind === "helper-link" ? helper : marker; fs.renameSync(file, file+".old"); fs.symlinkSync(file+".old", file) }
    mustReject(current.ref, "instrumental")
  }
})

test("额外metadata读取后全树再核，期间另一helper变化真拒且不发布新文件", () => {
  const f = fixture(), open = fs.openSync, marker = path.join(f.product.directory, "skills/iv/SKILL.md"), helper = path.join(f.product.directory, "skills/rdd/helpers/run.py")
  let markerReads = 0, manifestReads = 0, changed = false
  const hook = spyOn(fs, "openSync").mockImplementation(((file: any, ...args: any[]) => {
    const fd = (open as any)(file, ...args)
    if (file === path.join(f.product.directory, "manifest.json")) manifestReads++
    if (file === marker && ++markerReads === 2) { fs.writeFileSync(helper, "CHANGED_DURING_METADATA"); changed = true }
    return fd
  }) as any)
  try { mustReject(f.ref, "instrumental"); expect(changed).toBe(true); expect(manifestReads).toBe(2) }
  finally { hook.mockRestore() }
  expect(fs.readdirSync(path.join(directory, "default")).sort()).toEqual(["base.md", "compact.md", "product", "skills"])
})

test("真实中文长查询裁去低分长尾不误触发 broad_match，并列多域查询仍触发 broad_match", () => {
  const realRoot = path.resolve(import.meta.dir, "../../..")
  const realProduct = snapshots.captureProductSnapshot(path.join(directory, "real-product"), {
    baseInstructions: path.join(realRoot, "config/base-instructions.md"),
    compactPrompt: path.join(realRoot, "config/compact-prompt.md"),
    skills: path.join(realRoot, "skills"),
  })
  const realRef = { directory: realProduct.directory, expectedDigest: realProduct.digest }
  const allRealSkills = snapshots.listSnapshotSkills(realProduct)

  const cases: Array<[string, string]> = [
    ["请使用 Gardner 两阶段双重差分法（DID2S）估计交错处理面板数据的平均处理效应，并与传统静态双向固定效应 TWFE 对比。", "did"],
    ["请用两阶段最小二乘法（2SLS）估计受教育年限对工资的回报率，报告异方差稳健标准误、第一阶段 Wald 检验、DWH 内生性检验和 Hansen J 过度识别检验。", "iv"],
    ["第一阶段工具变量强度较弱，请采用弱工具稳健的 Anderson-Rubin（AR-F）检验反演法构造 95% 置信集。", "iv"],
    ["请采用锐性断点回归（Sharp RDD），使用 MSE 最优带宽、三角核局部线性回归，补充带宽敏感性检验和操纵密度检验。", "rdd"],
    ["使用人口学协变量构建 Logit 倾向得分模型，检查共同支撑，进行 1:1 最近邻匹配报告 ATT 与最大 SMD，再计算逆概率加权 IPW 的 ATE。", "psm"],
    ["拟合二元 Logit 和 Probit 模型并报告平均边际效应 AME，再用多项 Logit 报告相对风险比 RRR。", "discrete-count"],
    ["贸易引力模型使用泊松伪极大似然估计（PPML），医疗就诊次数使用负二项回归（NB2）报告发生率比 IRR。", "discrete-count"],
    ["用城市和年份面板数据做双向固定效应回归，按城市层面计算聚类稳健标准误。", "panel-fe"],
    ["企业研发支出约有四成左删失于 0，请建立标准左删失 Tobit 模型进行极大似然估计并报告潜变量回归系数与边际效应。", "limited-robust"],
  ]

  for (const [query, expectedMethod] of cases) {
    const res = retrieve(realRef, query)
    expect(res.fallback).toBeNull()
    expect(res.names).toContain("data-check")
    expect(res.names).toContain("research-workflow")
    expect(res.names).toContain(expectedMethod)
    expect(res.names.length).toBeGreaterThanOrEqual(3)
    expect(res.names.length).toBeLessThanOrEqual(4)
  }

  const tiedMultiDomain = retrieve(realRef, "比较 did iv rdd psm 四种方法")
  expect(tiedMultiDomain).toMatchObject({ names: allRealSkills, fallback: "broad_match" })
})
