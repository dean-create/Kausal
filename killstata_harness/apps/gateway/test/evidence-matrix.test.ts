import { afterEach, expect, test } from "bun:test"
import { execFile } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import { promisify } from "node:util"
import { unzipSync } from "fflate"
import { REPORT_FILE_NAMES } from "../../../packages/contract/src"
import { paths } from "../src/config"
import { EvidenceMatrixError, exportEvidenceMatrix, getEvidenceMatrix, putEvidenceMatrix } from "../src/evidence-matrix"
import type { ManagedExec } from "../src/managed-run"
import { readReport, readReportFile } from "../src/reports"
import { ResearchStateService } from "../src/research-state"
import { createWorkspace, workspacePaths, type WorkspacePaths } from "../src/workspaces"

const own = path.resolve(import.meta.dir, "../../../.cache/evidence-matrix-tests")
mkdirSync(own, { recursive: true })
const prevData = process.env.KILLSTATA_DATA_DIR
const originalEngine = paths.engine
const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex")

afterEach(() => {
  paths.engine = originalEngine
  if (prevData === undefined) delete process.env.KILLSTATA_DATA_DIR
  else process.env.KILLSTATA_DATA_DIR = prevData
})

function setupWorkspaceFixture() {
  process.env.KILLSTATA_DATA_DIR = mkdtempSync(path.join(own, "data-"))
  const engine = mkdtempSync(path.join(own, "engine-"))
  mkdirSync(path.join(engine, "src/killstata_econometrics_engine"), { recursive: true })
  for (const f of ["pyproject.toml", "requirements.lock", "src/killstata_econometrics_engine/managed_execution.py", "src/killstata_econometrics_engine/report_export.py"]) {
    writeFileSync(path.join(engine, f), "# synthetic renderer\n")
  }
  paths.engine = engine

  const ws = createWorkspace("证据矩阵单测")
  const w: WorkspacePaths = workspacePaths(ws.id)

  const makeDelivery = (threadId: string, modelName: string, tier: "L1" | "L2" | "L3", provenance: "managed" | "script_reproduced") => {
    const id = randomUUID()
    const frozenDir = path.join(w.deliveries, id, "files")
    mkdirSync(frozenDir, { recursive: true })
    const resultJson = Buffer.from(JSON.stringify({
      schema_version: 2,
      label: modelName,
      dependent: "y",
      library: "pyfixest.feols",
      model_class: "Feols",
      spec: "y ~ did | firm_id + year",
      coefficients: { names: ["did"], estimate: [0.42], std_error: [0.10], t: [4.2], p: [0.0001], ci_low: [0.22], ci_high: [0.62] },
      nobs: 4709,
      fixed_effects: ["firm_id", "year"],
      clusters: { variables: ["firm_id"], counts: { firm_id: 428 }, note: null },
      r2: 0.65,
      r2_within: 0.31,
    }) + "\n")
    writeFileSync(path.join(frozenDir, modelName), resultJson)
    const delivery = {
      id,
      threadId,
      title: `交付-${modelName}`,
      summary: "摘要",
      createdAt: Date.now(),
      files: [{ path: modelName, role: "result", size: resultJson.length, sha256: sha(resultJson) }],
      verification: tier === "L1" ? "verified" : "unverified",
      credibilityTier: tier,
      credibilityLabel: `等级-${tier}`,
      provenance,
      reproduction: { status: "reproduced", reason: "ok", files: [{ path: modelName, result: "match" }], note: "ok" },
      ledger: { estimation: true, decisions: [], mainResult: modelName, checks: [] },
      inputs: [],
      environment: {},
    }
    writeFileSync(path.join(w.deliveries, `${id}.json`), JSON.stringify(delivery) + "\n")
    return { id, threadId, modelName, raw: resultJson, delivery }
  }

  const d1 = makeDelivery(randomUUID(), "base.json", "L1", "managed")
  const d2 = makeDelivery(randomUUID(), "rob.json", "L2", "script_reproduced")
  return { w, d1, d2 }
}

test("GET 默认返回空矩阵；PUT 跨交付水合可信度并忽略客户端伪造 tier/provenance", () => {
  const { w, d1, d2 } = setupWorkspaceFixture()
  const empty = getEvidenceMatrix(w)
  expect(empty.schema).toBe("killstata_evidence_matrix")
  expect(empty.sections).toEqual([])

  const saved = putEvidenceMatrix(w, {
    title: "实证证据矩阵",
    sections: [
      {
        key: "baseline",
        title: "基准回归",
        entries: [
          {
            deliveryId: d1.id,
            modelPath: "base.json",
            label: "(1) 基准",
            role: "main",
            // 尝试伪造为 L3/unverified，必须被服务端真实交付覆盖
            credibilityTier: "L3",
            verification: "unverified",
          } as any,
        ],
      },
      {
        key: "robustness",
        title: "稳健性检验",
        entries: [{ deliveryId: d2.id, modelPath: "rob.json", label: "(2) 稳健性", role: "robustness" }],
      },
    ],
  })

  expect(saved.sections).toHaveLength(2)
  expect(saved.sections[0]!.entries[0]!.credibilityTier).toBe("L1")
  expect(saved.sections[0]!.entries[0]!.verification).toBe("verified")
  expect(saved.sections[0]!.entries[0]!.provenance).toBe("managed")
  expect(saved.sections[1]!.entries[0]!.credibilityTier).toBe("L2")
  expect(saved.sections[1]!.entries[0]!.provenance).toBe("script_reproduced")

  const reloaded = getEvidenceMatrix(w)
  expect(reloaded.sections[0]!.entries[0]!.credibilityTier).toBe("L1")
})

test("PUT 拒绝空板块、非法板块、超 100 条目、跨工作区交付与路径穿越", () => {
  const { w, d1 } = setupWorkspaceFixture()
  const otherW = workspacePaths(createWorkspace("其他工作区").id)
  expect(() => putEvidenceMatrix(w, { title: "空", sections: [] })).toThrow(EvidenceMatrixError)
  expect(() =>
    putEvidenceMatrix(w, {
      title: "非法",
      sections: [{ key: "p_hack", title: "作弊", entries: [{ deliveryId: d1.id, modelPath: "base.json", label: "(1)", role: "main" }] }],
    }),
  ).toThrow(EvidenceMatrixError)
  expect(() =>
    putEvidenceMatrix(w, {
      title: "超限",
      sections: [
        {
          key: "baseline",
          title: "超限",
          entries: Array.from({ length: 101 }, (_, i) => ({ deliveryId: d1.id, modelPath: "base.json", label: `(${i})`, role: "main" })),
        },
      ],
    }),
  ).toThrow(EvidenceMatrixError)
  // 跨工作区 deliveryId 在 otherW 中不存在
  expect(() =>
    putEvidenceMatrix(otherW, {
      title: "越权",
      sections: [{ key: "baseline", title: "基准", entries: [{ deliveryId: d1.id, modelPath: "base.json", label: "(1)", role: "main" }] }],
    }),
  ).toThrow(EvidenceMatrixError)
  // 路径穿越
  expect(() =>
    putEvidenceMatrix(w, {
      title: "穿越",
      sections: [{ key: "baseline", title: "基准", entries: [{ deliveryId: d1.id, modelPath: "../../token.md", label: "(1)", role: "main" }] }],
    }),
  ).toThrow(EvidenceMatrixError)

  // 裸 JSON 拒绝
  const bareId = randomUUID()
  const bareDir = path.join(w.deliveries, bareId, "files")
  mkdirSync(bareDir, { recursive: true })
  const bareBytes = Buffer.from(JSON.stringify({ coef: 1.5, se: 0.2 }))
  writeFileSync(path.join(bareDir, "bare.json"), bareBytes)
  writeFileSync(
    path.join(w.deliveries, `${bareId}.json`),
    JSON.stringify({
      id: bareId,
      threadId: randomUUID(),
      title: "bare",
      summary: "bare",
      createdAt: Date.now(),
      files: [{ path: "bare.json", role: "result", size: bareBytes.length, sha256: sha(bareBytes) }],
      verification: "unverified",
    }),
  )
  expect(() =>
    putEvidenceMatrix(w, {
      title: "裸JSON",
      sections: [{ key: "baseline", title: "基准", entries: [{ deliveryId: bareId, modelPath: "bare.json", label: "(1)", role: "main" }] }],
    }),
  ).toThrow(EvidenceMatrixError)
})

test("exportEvidenceMatrix 写入 evidence-matrix-reports 并经 readReport/readReportFile 无缝下载，且不破坏 ResearchStateService", async () => {
  const { w, d1, d2 } = setupWorkspaceFixture()
  putEvidenceMatrix(w, {
    title: "跨交付全篇矩阵",
    sections: [
      { key: "baseline", title: "基准回归", entries: [{ deliveryId: d1.id, modelPath: "base.json", label: "(1)", role: "main" }] },
      { key: "robustness", title: "稳健性检验", entries: [{ deliveryId: d2.id, modelPath: "rob.json", label: "(2)", role: "robustness" }] },
    ],
  })

  const fakeExec: ManagedExec = async (command) => {
    const manifest = command[command.indexOf("--manifest") + 1]!
    const output = command[command.indexOf("--output") + 1]!
    const req = JSON.parse(readFileSync(manifest, "utf8"))
    expect(req.schema).toBe("killstata_matrix_report_request")
    expect(req.options.preset).toBe("ej_zh")
    expect(req.options.uncertainty).toBe("t")
    expect(req.models).toHaveLength(2)
    mkdirSync(output, { recursive: true })
    const files = REPORT_FILE_NAMES.map((name) => {
      const raw = Buffer.from(`matrix:${name}:${req.exportId}`)
      writeFileSync(path.join(output, name), raw)
      return { path: name, sha256: sha(raw), bytes: raw.length }
    })
    return {
      exitCode: 0,
      stdout: JSON.stringify({ schema: "killstata_report_files", version: 1, exportId: req.exportId, files }),
      stderr: "",
      timedOut: false,
    }
  }

  const record = await exportEvidenceMatrix(w, { preset: "ej_zh", uncertainty: "t", precision: 3, stars: true }, fakeExec)
  expect(record.kind).toBe("evidence_matrix")
  expect(record.deliveryId).toBeNull()
  expect(existsSync(path.join(w.root, "evidence-matrix-reports", `${record.id}.json`))).toBe(true)
  expect(existsSync(path.join(w.root, "reports", `${record.id}.json`))).toBe(false)

  const loaded = readReport(w, record.id)
  expect(loaded).toEqual(record)
  const file = readReportFile(w, record.id, "table.md")
  expect(file.raw.toString("utf8")).toContain("matrix:table.md")

  // ResearchStateService 读取单交付线程状态不得因 matrix report 崩溃
  const state = await new ResearchStateService(w).summary({
    threadId: d1.threadId,
    turnId: null,
    isCurrent: () => true,
    readThread: async () => ({ id: d1.threadId, turns: [] }),
    volatile: () => ({}),
  })
  expect(state.schema).toBe("killstata_research_state")

  // 篡改与符号链接防护
  const target = path.join(w.root, "evidence-matrix-reports", record.id, "files", "table.md")
  chmodSync(target, 0o600)
  writeFileSync(target, "tampered")
  expect(() => readReportFile(w, record.id, "table.md")).toThrow()

  const matrixFile = path.join(w.root, "evidence-matrix.json")
  const bak = matrixFile + ".bak"
  writeFileSync(bak, readFileSync(matrixFile))
  chmodSync(matrixFile, 0o600)
  writeFileSync(matrixFile, "ignore")
  const sym = path.join(w.root, "evidence-matrix-sym.json")
  writeFileSync(sym, "x")
  // Replace evidence-matrix.json with symlink
  unlinkSync(matrixFile)
  symlinkSync(sym, matrixFile)
  expect(() => getEvidenceMatrix(w)).toThrow(EvidenceMatrixError)
})

test("真实 Python report_export.py 端到端导出多板块证据矩阵（ej_zh + uncertainty='t'）", async () => {
  process.env.KILLSTATA_DATA_DIR = mkdtempSync(path.join(own, "data-real-"))
  paths.engine = originalEngine
  const ws = createWorkspace("真实矩阵导出")
  const w: WorkspacePaths = workspacePaths(ws.id)

  const makeDelivery = (threadId: string, modelName: string, est: number, se: number, t: number, tier: "L1" | "L2", fes: string[]) => {
    const id = randomUUID()
    const frozenDir = path.join(w.deliveries, id, "files")
    mkdirSync(frozenDir, { recursive: true })
    const resultJson = Buffer.from(JSON.stringify({
      schema_version: 2,
      identity: { run_id: null, spec_id: null, spec_revision: null, inputs: [], code_sha256: null },
      analysis_sample: { count: 4709, identity_columns: [], ordered_hash: null, set_hash: null, source_refs: [], derivation_refs: [], alignment: "unknown", reason: "test" },
      inference: { distribution: "t", df: 427.0, ci_level: 0.95, small_sample: null, library_config: null },
      evidence: { "": { source: "caller_declared", reason: "test" } },
      library: "pyfixest.feols",
      library_version: "0.70.0",
      model_class: "Feols",
      spec: "y ~ did + size | firm_id + year",
      dependent: "y",
      label: modelName,
      coefficients: { names: ["did", "size"], estimate: [est, 0.18], std_error: [se, 0.05], t: [t, 3.6], p: [0.0001, 0.001], ci_low: [est - 1.96 * se, 0.08], ci_high: [est + 1.96 * se, 0.28] },
      vcov: { names: ["did", "size"], matrix: [[se * se, 0], [0, 0.0025]], type: "CRV1", detail: null },
      nobs: 4709,
      df: { k: 2, resid: 427.0 },
      fixed_effects: fes,
      clusters: { variables: ["firm_id"], counts: { firm_id: 428 }, note: null },
      sample: { nobs: 4709, used_rows: 4709, mask: null, mask_note: null, index: NoneOrNull() },
      r2: 0.65,
      r2_within: 0.31,
      environment: { python: "3.12", numpy: null, pandas: null, scipy: null },
    }) + "\n")
    function NoneOrNull() { return null }
    writeFileSync(path.join(frozenDir, modelName), resultJson)
    const delivery = {
      id,
      threadId,
      title: `交付-${modelName}`,
      summary: "摘要",
      createdAt: Date.now(),
      files: [{ path: modelName, role: "result", size: resultJson.length, sha256: sha(resultJson) }],
      verification: tier === "L1" ? "verified" : "unverified",
      credibilityTier: tier,
      credibilityLabel: `等级-${tier}`,
      provenance: tier === "L1" ? "managed" : "script_reproduced",
      reproduction: { status: "reproduced", reason: "ok", files: [{ path: modelName, result: "match" }], note: "ok" },
      ledger: { estimation: true, decisions: [], mainResult: modelName, checks: [] },
      inputs: [],
      environment: {},
    }
    writeFileSync(path.join(w.deliveries, `${id}.json`), JSON.stringify(delivery) + "\n")
    return { id, threadId }
  }

  const d1 = makeDelivery(randomUUID(), "base.json", 0.42, 0.1, 4.2, "L1", ["firm_id", "year"])
  const d2 = makeDelivery(randomUUID(), "rob.json", 0.39, 0.1, 3.9, "L2", ["firm_id"])
  putEvidenceMatrix(w, {
    title: "真实全篇证据矩阵",
    sections: [
      { key: "baseline", title: "基准回归", entries: [{ deliveryId: d1.id, modelPath: "base.json", label: "(1) 基准TWFE", role: "main" }] },
      { key: "robustness", title: "稳健性检验", entries: [{ deliveryId: d2.id, modelPath: "rob.json", label: "(2) 稳健性", role: "robustness" }] },
    ],
  })

  const execFileAsync = promisify(execFile)
  const realExec: ManagedExec = async (command, cwd, env, timeout) => {
    try {
      const res = await execFileAsync(command[0]!, command.slice(1), { cwd, env, timeout, encoding: "utf8", maxBuffer: 4 * 1024 * 1024 })
      return { exitCode: 0, stdout: res.stdout, stderr: res.stderr, timedOut: false }
    } catch (err: any) {
      return { exitCode: typeof err?.code === "number" ? err.code : 1, stdout: String(err?.stdout ?? ""), stderr: String(err?.stderr ?? ""), timedOut: Boolean(err?.killed) }
    }
  }

  const record = await exportEvidenceMatrix(w, { preset: "ej_zh", uncertainty: "t", precision: 3, stars: true }, realExec)
  expect(record.files).toHaveLength(9)
  const md = readReportFile(w, record.id, "table.md").raw.toString("utf8")
  expect(md).toContain("基准回归")
  expect(md).toContain("稳健性检验")
  expect(md).toContain("4,709")
  expect(md).toContain("(4.200)")
  expect(md).toContain("控制")
  expect(md).toContain("否")
  expect(md).not.toContain("Source references do not certify")

  const tex = readReportFile(w, record.id, "table.tex").raw.toString("utf8")
  expect(tex).toContain("\\toprule")
  expect(tex).toContain("\\midrule")
  expect(tex).toContain("\\bottomrule")
  expect(tex).toContain("4,709")

  const deriv = readReportFile(w, record.id, "derivation.json").raw.toString("utf8")
  expect(deriv).toContain("sha256")
  expect(deriv).toContain("L1")
  expect(deriv).toContain("L2")

  const docxZip = unzipSync(new Uint8Array(readReportFile(w, record.id, "table.docx").raw))
  const docXml = Buffer.from(docxZip["word/document.xml"]!).toString("utf8")
  expect(docXml).not.toMatch(/w:tblStyle\s+w:val="Table\s*Grid"/i)
  expect(docXml).toContain('w:sz="12"')
  expect(docXml).toContain('w:sz="6"')
  expect(docXml).toContain("SimSun")
  expect(docXml).toContain("Times New Roman")
  expect(docXml).toContain("基准回归")
  expect(docXml).toContain("稳健性检验")
})

test("乐观锁：revision 单调递增，过期 expectedRevision 抛出 409 revision_conflict，省略时保持向后兼容", () => {
  const { w, d1 } = setupWorkspaceFixture()
  const initial = getEvidenceMatrix(w)
  expect(initial.revision).toBe(0)

  const basePayload = {
    title: "版本1",
    sections: [
      {
        key: "baseline" as const,
        title: "基准",
        entries: [{ deliveryId: d1.id, modelPath: "base.json", label: "(1)", role: "main" as const }],
      },
    ],
  }

  // 带正确 expectedRevision: 0 保存成功 -> revision = 1
  const v1 = putEvidenceMatrix(w, { ...basePayload, expectedRevision: 0 })
  expect(v1.revision).toBe(1)
  expect(getEvidenceMatrix(w).revision).toBe(1)

  // 带过期 expectedRevision: 0 抛出 409 revision_conflict 并携带 currentRevision: 1
  let caught: EvidenceMatrixError | null = null
  try {
    putEvidenceMatrix(w, { ...basePayload, title: "过期覆盖", expectedRevision: 0 })
  } catch (e) {
    caught = e as EvidenceMatrixError
  }
  expect(caught).toBeInstanceOf(EvidenceMatrixError)
  expect(caught?.status).toBe(409)
  expect(caught?.code).toBe("revision_conflict")
  expect(caught?.currentRevision).toBe(1)
  expect(getEvidenceMatrix(w).title).toBe("版本1")

  // 省略 expectedRevision 保持向后兼容 -> revision = 2
  const v2 = putEvidenceMatrix(w, { ...basePayload, title: "兼容更新" })
  expect(v2.revision).toBe(2)
  expect(getEvidenceMatrix(w).title).toBe("兼容更新")
})
