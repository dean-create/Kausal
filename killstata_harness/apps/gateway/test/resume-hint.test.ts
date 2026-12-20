import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { buildResumeArtifactHint, MAX_RESUME_HINT_CHARS } from "../src/resume-hint"
import type { WorkspacePaths } from "../src/workspaces"

const tempDirs: string[] = []

function makeWorkspace(): { root: string; paths: WorkspacePaths } {
  const root = mkdtempSync(path.join(tmpdir(), "ks-resume-hint-"))
  tempDirs.push(root)
  const paths: WorkspacePaths = {
    root,
    inputs: path.join(root, "inputs"),
    outputs: path.join(root, "outputs"),
    deliveries: path.join(root, "deliveries"),
    repro: path.join(root, "repro"),
    codexHome: path.join(root, "codex-home"),
  }
  for (const dir of [paths.inputs, paths.outputs, paths.deliveries, paths.repro, paths.codexHome]) {
    mkdirSync(dir, { recursive: true })
  }
  return { root, paths }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe("buildResumeArtifactHint", () => {
  test("hasPriorTurns=false 时严格返回空串（首轮零开销）", () => {
    const { paths } = makeWorkspace()
    writeFileSync(path.join(paths.outputs, "analysis.py"), "print(1)\n")
    writeFileSync(path.join(paths.outputs, "main_result.json"), "{}")
    writeFileSync(path.join(paths.deliveries, "deliv-1.json"), "{}")

    expect(buildResumeArtifactHint(paths, { hasPriorTurns: false })).toBe("")
  })

  test("outputs/ 为空或仅含无关/隐藏/内部目录时返回空串", () => {
    const { paths } = makeWorkspace()
    expect(buildResumeArtifactHint(paths, { hasPriorTurns: true })).toBe("")

    writeFileSync(path.join(paths.outputs, ".DS_Store"), "")
    writeFileSync(path.join(paths.outputs, ".ks-meta.json"), "{}")
    writeFileSync(path.join(paths.outputs, ".hidden.py"), "x = 1")
    writeFileSync(path.join(paths.outputs, "scratch.log"), "ok")
    writeFileSync(path.join(paths.outputs, "notes.txt"), "hi")
    for (const internal of ["managed", "ledger", "deliveries", "repro", ".ks-cache"]) {
      const sub = path.join(paths.outputs, internal)
      mkdirSync(sub, { recursive: true })
      writeFileSync(path.join(sub, "nested.py"), "print('should not recurse')")
    }

    expect(buildResumeArtifactHint(paths, { hasPriorTurns: true })).toBe("")
  })

  test("有前期产物时返回确定性排序的单行紧凑中文提示且不暴露绝对路径", () => {
    const { root, paths } = makeWorkspace()
    writeFileSync(path.join(paths.outputs, "table1.tex"), "")
    writeFileSync(path.join(paths.outputs, "fig_es.png"), "")
    writeFileSync(path.join(paths.outputs, "diag_pretrend.json"), "{}")
    writeFileSync(path.join(paths.outputs, "main_result.json"), "{}")
    writeFileSync(path.join(paths.outputs, "sample_flow.json"), "{}")
    writeFileSync(path.join(paths.outputs, "analysis.py"), "pass")
    writeFileSync(path.join(paths.outputs, "clean.py"), "pass")

    const hint = buildResumeArtifactHint(paths, { hasPriorTurns: true })
    expect(hint).not.toBe("")
    expect(hint.length).toBeLessThanOrEqual(MAX_RESUME_HINT_CHARS)
    expect(hint).not.toContain("\n")
    expect(hint).not.toContain("\r")
    expect(hint).not.toContain(root)
    expect(hint).not.toContain(paths.outputs)
    expect(hint).toStartWith("恢复续跑提示：outputs/ 已有前期产物（")
    expect(hint).toContain("共 7 项")

    // 验证排序优先级：.py -> sample_flow/result .json -> 其他 .json -> 表图产物
    const idxAnalysis = hint.indexOf("analysis.py")
    const idxClean = hint.indexOf("clean.py")
    const idxMain = hint.indexOf("main_result.json")
    const idxFlow = hint.indexOf("sample_flow.json")
    const idxDiag = hint.indexOf("diag_pretrend.json")
    const idxFig = hint.indexOf("fig_es.png")
    const idxTex = hint.indexOf("table1.tex")
    expect(idxAnalysis).toBeGreaterThan(-1)
    expect(idxAnalysis).toBeLessThan(idxClean)
    expect(idxClean).toBeLessThan(idxMain)
    expect(idxMain).toBeLessThan(idxFlow)
    expect(idxFlow).toBeLessThan(idxDiag)
    expect(idxDiag).toBeLessThan(idxFig)
    expect(idxFig).toBeLessThan(idxTex)
  })

  test("尊重 maxNames 截断并在超长文件名场景严格守住 <= 220 字上限", () => {
    const { paths } = makeWorkspace()
    for (let i = 1; i <= 12; i += 1) {
      const pad = String(i).padStart(2, "0")
      writeFileSync(path.join(paths.outputs, `step_${pad}_very_long_econometric_estimation_output_name.py`), "")
    }

    const capped = buildResumeArtifactHint(paths, { hasPriorTurns: true, maxNames: 3 })
    expect(capped.length).toBeLessThanOrEqual(MAX_RESUME_HINT_CHARS)
    expect(capped).toContain("等 12 项")

    const defaultHint = buildResumeArtifactHint(paths, { hasPriorTurns: true })
    expect(defaultHint.length).toBeLessThanOrEqual(MAX_RESUME_HINT_CHARS)
    expect(defaultHint).toContain("等 12 项")
    expect(defaultHint).not.toContain("\n")
  })

  test("忽略符号链接（文件与 outputs 目录本身）、隐藏文件与内部目录", () => {
    const { root, paths } = makeWorkspace()
    const outsideFile = path.join(root, "secret_outside.py")
    writeFileSync(outsideFile, "SECRET = 1")
    symlinkSync(outsideFile, path.join(paths.outputs, "linked.py"))
    writeFileSync(path.join(paths.outputs, "real.py"), "x = 1")
    writeFileSync(path.join(paths.outputs, ".ks-secret.json"), "{}")

    const hint = buildResumeArtifactHint(paths, { hasPriorTurns: true })
    expect(hint).toContain("real.py")
    expect(hint).not.toContain("linked.py")
    expect(hint).not.toContain("secret_outside.py")
    expect(hint).not.toContain(".ks-secret.json")

    // 若 outputs 自身为符号链接，必须直接拒绝返回空串
    const symlinkWs: WorkspacePaths = {
      ...paths,
      outputs: path.join(root, "outputs-link"),
    }
    symlinkSync(paths.outputs, symlinkWs.outputs)
    expect(buildResumeArtifactHint(symlinkWs, { hasPriorTurns: true })).toBe("")
  })

  test("统计 deliveries/ 已交付清单数量但不读取私密内容，且忽略无效/隐藏/软链项", () => {
    const { root, paths } = makeWorkspace()
    writeFileSync(path.join(paths.outputs, "run.py"), "pass")
    // 故意写入非 JSON 文本，验证不解析其私密内容也能安全计数
    writeFileSync(path.join(paths.deliveries, "d1.json"), "NOT_PARSED_PRIVATE_CONTENT")
    writeFileSync(path.join(paths.deliveries, "d2.json"), "{}")
    writeFileSync(path.join(paths.deliveries, ".d3.tmp.json"), "{}")
    mkdirSync(path.join(paths.deliveries, "in-flight-dir"))
    const extJson = path.join(root, "outside.json")
    writeFileSync(extJson, "{}")
    symlinkSync(extJson, path.join(paths.deliveries, "linked.json"))

    const hint = buildResumeArtifactHint(paths, { hasPriorTurns: true })
    expect(hint).toContain("已交付 2 份")
    expect(hint).not.toContain("NOT_PARSED_PRIVATE_CONTENT")
    expect(hint.length).toBeLessThanOrEqual(MAX_RESUME_HINT_CHARS)
  })

  test("目录缺失或非目录时 fail-open 返回空串", () => {
    const { root, paths } = makeWorkspace()
    const missingWs: WorkspacePaths = { ...paths, outputs: path.join(root, "does-not-exist") }
    expect(buildResumeArtifactHint(missingWs, { hasPriorTurns: true })).toBe("")

    const fileAsDir = path.join(root, "not-a-dir")
    writeFileSync(fileAsDir, "oops")
    expect(buildResumeArtifactHint({ ...paths, outputs: fileAsDir }, { hasPriorTurns: true })).toBe("")
  })
})
