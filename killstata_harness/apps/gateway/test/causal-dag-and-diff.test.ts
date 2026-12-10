import { afterEach, describe, expect, test } from "bun:test"
import { createHash, randomUUID } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import type { Delivery } from "../../../packages/contract/src"
import { analyzeCausalDag } from "../src/causal-dag"
import { DeliveryDiffError, diffWorkspaceDeliveries } from "../src/delivery-diff"
import type { WorkspacePaths } from "../src/workspaces"

const tempDirs: string[] = []

function makeWorkspace(): WorkspacePaths {
  const root = mkdtempSync(path.join(tmpdir(), "ks-dag-diff-"))
  tempDirs.push(root)
  const wp: WorkspacePaths = {
    root,
    inputs: path.join(root, "inputs"),
    outputs: path.join(root, "outputs"),
    deliveries: path.join(root, "deliveries"),
    repro: path.join(root, "repro"),
    codexHome: path.join(root, "codex-home"),
  }
  for (const d of [wp.inputs, wp.outputs, wp.deliveries, wp.repro, wp.codexHome]) {
    mkdirSync(d, { recursive: true })
  }
  return wp
}

function writeDelivery(
  wp: WorkspacePaths,
  opts: {
    id?: string
    title: string
    files: Record<string, string>
    roles?: Record<string, "result" | "code">
    mainResult?: string
    entrypoint?: string
    sampleFlow?: Delivery["ledger"] extends infer L ? (L extends { sampleFlow?: infer S } ? S : never) : never
  },
): string {
  const id = opts.id ?? randomUUID()
  const dir = path.join(wp.deliveries, id)
  const filesDir = path.join(dir, "files")
  mkdirSync(filesDir, { recursive: true })
  const entries: Delivery["files"] = []
  for (const [rel, content] of Object.entries(opts.files)) {
    const full = path.join(filesDir, rel)
    mkdirSync(path.dirname(full), { recursive: true })
    const buf = Buffer.from(content, "utf8")
    writeFileSync(full, buf)
    entries.push({
      path: rel,
      size: buf.byteLength,
      sha256: createHash("sha256").update(buf).digest("hex"),
      role: opts.roles?.[rel] ?? (rel.endsWith(".py") ? "code" : "result"),
    })
  }
  const delivery: Delivery = {
    id,
    threadId: randomUUID(),
    title: opts.title,
    summary: `${opts.title} summary`,
    createdAt: Date.now(),
    files: entries,
    verification: "unverified",
    provenance: "script_reproduced",
    entrypoint: opts.entrypoint,
    reproduction: { status: "reproduced", reason: "ok", files: [], note: "note" },
    ledger: {
      estimation: true,
      decisions: [],
      mainResult: opts.mainResult,
      sampleFlow: opts.sampleFlow,
      checks: [],
    },
    inputs: [],
    environment: { python: "3.12" },
  }
  const serialized = JSON.stringify(delivery, null, 2)
  writeFileSync(path.join(dir, "manifest.json"), serialized)
  writeFileSync(path.join(wp.deliveries, `${id}.json`), serialized)
  return id
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe("causal-dag analyzeCausalDag", () => {
  test("detects classic confounder and validates blocking control set", () => {
    const base = {
      treatment: "D",
      outcome: "Y",
      nodes: [{ id: "X" }, { id: "D" }, { id: "Y" }],
      edges: [
        { from: "X", to: "D", kind: "directed" as const },
        { from: "X", to: "Y", kind: "directed" as const },
        { from: "D", to: "Y", kind: "directed" as const },
      ],
    }
    const open = analyzeCausalDag({ ...base, controls: [] })
    expect(open.ok).toBe(true)
    if (!open.ok) return
    expect(open.roles.X).toBe("confounder")
    expect(open.currentControlsValid).toBe(false)
    expect(open.openBiasPaths).toContainEqual(["D", "X", "Y"])
    expect(open.warnings.some((w) => w.nodeId === "X" && w.code === "UNBLOCKED_CONFOUNDER")).toBe(true)
    expect(open.minimalAdjustmentSets).toEqual([["X"]])
    expect(open.truncated).toBe(false)

    const closed = analyzeCausalDag({ ...base, controls: ["X"] })
    expect(closed.ok).toBe(true)
    if (!closed.ok) return
    expect(closed.currentControlsValid).toBe(true)
    expect(closed.openBiasPaths).toEqual([])
  })

  test("flags mediator overcontrol with danger severity", () => {
    const res = analyzeCausalDag({
      treatment: "D",
      outcome: "Y",
      nodes: [{ id: "D" }, { id: "M" }, { id: "Y" }],
      edges: [
        { from: "D", to: "M", kind: "directed" },
        { from: "M", to: "Y", kind: "directed" },
      ],
      controls: ["M"],
    })
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.roles.M).toBe("mediator")
    expect(res.currentControlsValid).toBe(false)
    expect(res.warnings.some((w) => w.nodeId === "M" && w.severity === "danger" && w.code === "MEDIATOR_OVERCONTROL")).toBe(true)
    expect(res.minimalAdjustmentSets).toEqual([[]])
  })

  test("detects direct collider, M-bias via bidirected edges, and collider descendant", () => {
    const direct = analyzeCausalDag({
      treatment: "D",
      outcome: "Y",
      nodes: [{ id: "D" }, { id: "Y" }, { id: "C" }, { id: "C_sub" }],
      edges: [
        { from: "D", to: "Y", kind: "directed" },
        { from: "D", to: "C", kind: "directed" },
        { from: "Y", to: "C", kind: "directed" },
        { from: "C", to: "C_sub", kind: "directed" },
      ],
      controls: ["C"],
    })
    expect(direct.ok).toBe(true)
    if (!direct.ok) return
    expect(direct.roles.C).toBe("collider")
    expect(direct.roles.C_sub).toBe("descendant_of_collider")
    expect(direct.currentControlsValid).toBe(false)
    expect(direct.warnings.some((w) => w.nodeId === "C" && w.severity === "danger" && w.code === "COLLIDER_BIAS")).toBe(true)

    const mBiasBase = {
      treatment: "D",
      outcome: "Y",
      nodes: [{ id: "D" }, { id: "Y" }, { id: "M" }, { id: "M_child" }],
      edges: [
        { from: "D", to: "Y", kind: "directed" as const },
        { from: "D", to: "M", kind: "bidirected" as const },
        { from: "M", to: "Y", kind: "bidirected" as const },
        { from: "M", to: "M_child", kind: "directed" as const },
      ],
    }
    const unadjusted = analyzeCausalDag({ ...mBiasBase, controls: [] })
    expect(unadjusted.ok).toBe(true)
    if (!unadjusted.ok) return
    expect(unadjusted.currentControlsValid).toBe(true)
    expect(unadjusted.roles.M).toBe("collider")
    expect(unadjusted.roles.M_child).toBe("descendant_of_collider")
    expect(unadjusted.minimalAdjustmentSets).toEqual([[]])

    const adjustedM = analyzeCausalDag({ ...mBiasBase, controls: ["M"] })
    expect(adjustedM.ok).toBe(true)
    if (!adjustedM.ok) return
    expect(adjustedM.currentControlsValid).toBe(false)
    expect(adjustedM.openBiasPaths.length).toBeGreaterThan(0)
    expect(adjustedM.openBiasPaths[0]).toContain("M")
    expect(adjustedM.warnings.some((w) => w.nodeId === "M" && w.severity === "danger" && w.code === "COLLIDER_BIAS")).toBe(true)

    const adjustedChild = analyzeCausalDag({ ...mBiasBase, controls: ["M_child"] })
    expect(adjustedChild.ok).toBe(true)
    if (!adjustedChild.ok) return
    expect(adjustedChild.currentControlsValid).toBe(false)
    expect(adjustedChild.warnings.some((w) => w.nodeId === "M_child" && w.severity === "danger" && w.code === "COLLIDER_DESCENDANT_BIAS")).toBe(true)
  })

  test("classifies instrument and outcome ancestor, and handles unidentifiable bidirected confounding", () => {
    const res = analyzeCausalDag({
      treatment: "D",
      outcome: "Y",
      nodes: [{ id: "Z" }, { id: "D" }, { id: "Y" }, { id: "W" }],
      edges: [
        { from: "Z", to: "D", kind: "directed" },
        { from: "D", to: "Y", kind: "directed" },
        { from: "D", to: "Y", kind: "bidirected" },
        { from: "W", to: "Y", kind: "directed" },
      ],
      controls: ["Z"],
    })
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.roles.Z).toBe("instrument")
    expect(res.roles.W).toBe("ancestor_of_outcome")
    expect(res.minimalAdjustmentSets).toEqual([])
    expect(res.truncated).toBe(false)
    expect(res.currentControlsValid).toBe(false)
    expect(res.warnings.some((w) => w.nodeId === "Z" && w.code === "INSTRUMENT_CONTROLLED")).toBe(true)
  })

  test("rejects cycles with cycleNodes and rejects oversized node sets and invalid inputs", () => {
    const cyclic = analyzeCausalDag({
      treatment: "A",
      outcome: "Y",
      nodes: [{ id: "A" }, { id: "B" }, { id: "C" }, { id: "Y" }],
      edges: [
        { from: "A", to: "B", kind: "directed" },
        { from: "B", to: "C", kind: "directed" },
        { from: "C", to: "A", kind: "directed" },
        { from: "C", to: "Y", kind: "directed" },
      ],
      controls: [],
    })
    expect(cyclic.ok).toBe(false)
    if (cyclic.ok) return
    expect(cyclic.code).toBe("DAG_HAS_CYCLE")
    expect(cyclic.cycleNodes).toEqual(["A", "B", "C"])

    const tooManyNodes = Array.from({ length: 33 }, (_, i) => ({ id: `N${i}` }))
    const overLimit = analyzeCausalDag({ treatment: "N0", outcome: "N1", nodes: tooManyNodes, edges: [], controls: [] })
    expect(overLimit.ok).toBe(false)
    if (!overLimit.ok) expect(overLimit.code).toBe("INVALID_DAG_INPUT")

    const selfLoop = analyzeCausalDag({
      treatment: "D",
      outcome: "Y",
      nodes: [{ id: "D" }, { id: "Y" }],
      edges: [{ from: "D", to: "D", kind: "directed" }],
      controls: [],
    })
    expect(selfLoop.ok).toBe(false)

    const reservedLatent = analyzeCausalDag({
      treatment: "D",
      outcome: "Y",
      nodes: [{ id: "D" }, { id: "Y" }, { id: "__U_hack" }],
      edges: [],
      controls: [],
    })
    expect(reservedLatent.ok).toBe(false)

    const controlTreatment = analyzeCausalDag({
      treatment: "D",
      outcome: "Y",
      nodes: [{ id: "D" }, { id: "Y" }],
      edges: [],
      controls: ["D"],
    })
    expect(controlTreatment.ok).toBe(false)
  })
})

describe("delivery-diff diffWorkspaceDeliveries", () => {
  test("diffs coefficients, sign/significance flips, row fingerprints, and python entrypoint", () => {
    const wp = makeWorkspace()
    const leftId = writeDelivery(wp, {
      title: "基准回归",
      mainResult: "main.json",
      entrypoint: "run.py",
      sampleFlow: { schema: "sample_flow", version: 1, name: "df", startRows: 1000, finalRows: 800, steps: [] },
      files: {
        "main.json": JSON.stringify({
          coefficients: {
            names: ["treat", "x_same", "x_old"],
            estimate: [0.42, 0.1, -0.05],
            std_error: [0.1, 0.02, 0.03],
            p: [0.001, 0.001, 0.08],
          },
        }),
        "sample_flow.json": JSON.stringify({
          schema: "sample_flow",
          version: 1,
          name: "df",
          startRows: 1000,
          finalRows: 800,
          steps: [],
          sampleKeyHashes: ["h1", "h2", "h3", "h4"],
        }),
        "run.py": "import pandas as pd\ndf = pd.read_csv('../inputs/a.csv')\nmodel = 'ols'\n",
      },
    })
    const rightId = writeDelivery(wp, {
      title: "替换聚类回归",
      mainResult: "main.json",
      entrypoint: "run.py",
      sampleFlow: { schema: "sample_flow", version: 1, name: "df", startRows: 1000, finalRows: 750, steps: [] },
      files: {
        "main.json": JSON.stringify({
          coefficients: {
            names: ["treat", "x_same", "x_new"],
            estimate: [-0.18, 0.1, 0.25],
            std_error: [0.22, 0.02, 0.05],
            p: [0.41, 0.001, 0.0001],
          },
        }),
        "sample_flow.json": JSON.stringify({
          schema: "sample_flow",
          version: 1,
          name: "df",
          startRows: 1000,
          finalRows: 750,
          steps: [],
          sampleKeyHashes: ["h2", "h3", "h5"],
        }),
        "run.py": "import pandas as pd\ndf = pd.read_csv('../inputs/a.csv')\nmodel = 'feols'\nprint('done')\n",
      },
    })

    const diff = diffWorkspaceDeliveries(wp, leftId, rightId)
    const treat = diff.coefficients.find((c) => c.name === "treat")!
    expect(treat.signFlip).toBe(true)
    expect(treat.significanceFlip).toBe(true)
    expect(treat.leftStars).toBe("***")
    expect(treat.rightStars).toBe("")
    expect(treat.delta).toBeCloseTo(-0.6, 8)
    expect(treat.status).toBe("changed")
    expect(diff.coefficients.find((c) => c.name === "x_same")?.status).toBe("unchanged")
    expect(diff.coefficients.find((c) => c.name === "x_old")?.status).toBe("removed")
    expect(diff.coefficients.find((c) => c.name === "x_new")?.status).toBe("added")

    expect(diff.sampleFlow.finalDelta).toBe(-50)
    expect(diff.sampleFlow.rowFingerprintStatus).toBe("available")
    expect(diff.sampleFlow.sharedCount).toBe(2)
    expect(diff.sampleFlow.onlyLeftCount).toBe(2)
    expect(diff.sampleFlow.onlyRightCount).toBe(1)

    expect(diff.scriptDiff.available).toBe(true)
    expect(diff.scriptDiff.removedLines).toBe(1)
    expect(diff.scriptDiff.addedLines).toBe(2)
    expect(diff.scriptDiff.hunks.length).toBeGreaterThan(0)
    expect(diff.scriptDiff.truncated).toBe(false)
  })

  test("marks legacy deliveries without row fingerprints and truncates diffs past 800 lines", () => {
    const wp = makeWorkspace()
    const bigLeft = Array.from({ length: 900 }, (_, i) => `line_${i}`).join("\n")
    const bigRight = Array.from({ length: 900 }, (_, i) => (i === 10 ? "line_changed" : `line_${i}`)).join("\n")
    const leftId = writeDelivery(wp, { title: "v1", entrypoint: "a.py", files: { "a.py": bigLeft } })
    const rightId = writeDelivery(wp, { title: "v2", entrypoint: "a.py", files: { "a.py": bigRight } })

    const diff = diffWorkspaceDeliveries(wp, leftId, rightId)
    expect(diff.sampleFlow.rowFingerprintStatus).toBe("unavailable_legacy")
    expect(diff.sampleFlow.rowFingerprintNotice).toBe("历史交付无行级指纹，仅对比样本流统计。")
    expect(diff.sampleFlow.sharedCount).toBeNull()
    expect(diff.scriptDiff.truncated).toBe(true)
    expect(diff.scriptDiff.lines.length).toBe(800)

    expect(() => diffWorkspaceDeliveries(wp, leftId, leftId)).toThrow(DeliveryDiffError)
    expect(() => diffWorkspaceDeliveries(wp, "../etc/passwd", rightId)).toThrow(DeliveryDiffError)

    const symId = randomUUID()
    symlinkSync(path.join(wp.deliveries, `${leftId}.json`), path.join(wp.deliveries, `${symId}.json`))
    expect(() => diffWorkspaceDeliveries(wp, symId, rightId)).toThrow(DeliveryDiffError)
  })
})
