import { describe, expect, test } from "bun:test"
import {
  buildDemoManuscriptDownload,
  DEMO_DAG_INITIAL,
  DEMO_DAG_INITIAL_ANALYSIS,
  evaluateDemoDag,
  KAUSAL_MAC_DMG_URL,
  KAUSAL_RELEASES_URL,
  KAUSAL_REPO_URL,
  KAUSAL_WIN_SETUP_URL,
} from "../src/demo-showcase-data"

const baseNodes = ["treat", "y", ...DEMO_DAG_INITIAL.variables].map((id) => ({ id, label: id }))

describe("demo-showcase-data 离线因果图与常青链接", () => {
  test("默认包含 collider_z 时检出碰撞偏误，取消控制后转为合法调整集", () => {
    expect(DEMO_DAG_INITIAL_ANALYSIS.valid).toBe(true)
    expect(DEMO_DAG_INITIAL_ANALYSIS.roles.collider_z).toBe("collider")
    expect(DEMO_DAG_INITIAL_ANALYSIS.currentControlsValid).toBe(false)
    expect(DEMO_DAG_INITIAL_ANALYSIS.openBiasPaths).toEqual([["treat", "collider_z", "y"]])
    expect(DEMO_DAG_INITIAL_ANALYSIS.minimalAdjustmentSets).toEqual([["size"]])

    const clean = evaluateDemoDag({
      treatment: "treat",
      outcome: "y",
      nodes: baseNodes,
      edges: DEMO_DAG_INITIAL.edges,
      controls: ["size"],
    })
    expect(clean.valid).toBe(true)
    expect(clean.currentControlsValid).toBe(true)
    expect(clean.openBiasPaths).toEqual([])
    expect(clean.warnings).toEqual([])
  })

  test("漏控混淆因子 size 时暴露后门路径；有向环与自环均被拒绝", () => {
    const confounded = evaluateDemoDag({
      treatment: "treat",
      outcome: "y",
      nodes: baseNodes,
      edges: DEMO_DAG_INITIAL.edges,
      controls: [],
    })
    expect(confounded.currentControlsValid).toBe(false)
    expect(confounded.openBiasPaths).toEqual([["treat", "size", "y"]])

    const cyclic = evaluateDemoDag({
      treatment: "treat",
      outcome: "y",
      nodes: baseNodes,
      edges: [...DEMO_DAG_INITIAL.edges, { from: "y", to: "size", kind: "directed" }],
      controls: [],
    })
    expect(cyclic.valid).toBe(false)

    const selfLoop = evaluateDemoDag({
      treatment: "treat",
      outcome: "y",
      nodes: baseNodes,
      edges: [{ from: "size", to: "size", kind: "directed" }],
      controls: [],
    })
    expect(selfLoop.valid).toBe(false)
  })

  test("拦截中介后代处理后变量、正确去重重复边并识别 M-bias 与非结果后代碰撞因子", () => {
    const postTreat = evaluateDemoDag({
      treatment: "treat",
      outcome: "y",
      nodes: baseNodes,
      edges: [
        { from: "treat", to: "size", kind: "directed" },
        { from: "size", to: "y", kind: "directed" },
        { from: "size", to: "collider_z", kind: "directed" },
      ],
      controls: ["collider_z"],
    })
    expect(postTreat.valid).toBe(true)
    expect(postTreat.currentControlsValid).toBe(false)
    expect(postTreat.warnings.some((w) => w.nodeId === "collider_z" && w.severity === "danger")).toBe(true)

    const dupEdges = evaluateDemoDag({
      treatment: "treat",
      outcome: "y",
      nodes: baseNodes,
      edges: [
        { from: "size", to: "y", kind: "directed" },
        { from: "size", to: "y", kind: "directed" },
      ],
      controls: [],
    })
    expect(dupEdges.valid).toBe(true)

    const sideCollider = evaluateDemoDag({
      treatment: "treat",
      outcome: "y",
      nodes: baseNodes,
      edges: [
        { from: "treat", to: "size", kind: "directed" },
        { from: "collider_z", to: "size", kind: "directed" },
        { from: "collider_z", to: "y", kind: "directed" },
      ],
      controls: ["size"],
    })
    expect(sideCollider.roles.size).toBe("collider")
    expect(sideCollider.currentControlsValid).toBe(false)
    expect(sideCollider.warnings.some((w) => w.nodeId === "size" && w.code === "COLLIDER_BIAS")).toBe(true)

    const mBias = evaluateDemoDag({
      treatment: "treat",
      outcome: "y",
      nodes: baseNodes,
      edges: [
        { from: "treat", to: "collider_z", kind: "bidirected" },
        { from: "collider_z", to: "y", kind: "bidirected" },
      ],
      controls: ["collider_z"],
    })
    expect(mBias.roles.collider_z).toBe("collider")
    expect(mBias.currentControlsValid).toBe(false)
    expect(mBias.warnings.some((w) => w.nodeId === "collider_z" && w.code === "COLLIDER_BIAS")).toBe(true)
  })

  test("常青下载链接指向 releases/latest 且不硬编码版本号，示例草稿含绑定槽位", () => {
    for (const url of [KAUSAL_REPO_URL, KAUSAL_RELEASES_URL, KAUSAL_MAC_DMG_URL, KAUSAL_WIN_SETUP_URL]) {
      expect(url.startsWith("https://github.com/dean-create/Kausal")).toBe(true)
      expect(url).not.toMatch(/\bv?\d+\.\d+\.\d+\b/)
    }
    expect(buildDemoManuscriptDownload("md").content).toContain("<!-- ks:m1.did.coef -->")
    expect(buildDemoManuscriptDownload("tex").content).toContain("\\ksval{m1.did.coef}")
  })
})
