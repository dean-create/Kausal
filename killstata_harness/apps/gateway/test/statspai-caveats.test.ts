import { afterAll, describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { paths } from "../src/config"
import { DataProfileManager } from "../src/data-profile"
import { inspectFreeStatspai } from "../src/delivery"
import { planReproduction } from "../src/repro"
import { ResearchInspectService } from "../src/research-inspect"
import { buildStatspaiCaveatNotes, getStatspaiCaveatsForFn, loadStatspaiCaveats } from "../src/statspai-caveats"
import { classifyStatspaiCalls } from "../src/statspai-tiers"
import { createWorkspace, workspacePaths } from "../src/workspaces"

const ROOT = path.resolve(import.meta.dir, "../../..")
const originalData = process.env.KILLSTATA_DATA_DIR
mkdirSync(path.join(ROOT, ".cache"), { recursive: true })
const tempData = mkdtempSync(path.join(ROOT, ".cache/statspai-caveats-test-"))
process.env.KILLSTATA_DATA_DIR = tempData

afterAll(() => {
  rmSync(tempData, { recursive: true, force: true })
  if (originalData === undefined) delete process.env.KILLSTATA_DATA_DIR
  else process.env.KILLSTATA_DATA_DIR = originalData
})

describe("statspai-caveats 软提醒与 1.65.1 实机校准", () => {
  test("config/statspai-caveats.json 结构完整，且每条 fn 均在本机 statspai==1.65.1 中真实存在", () => {
    const caveats = loadStatspaiCaveats()
    expect(caveats).not.toBeNull()
    expect(caveats!.schema).toBe("kausal_statspai_caveats")
    expect(caveats!.policy).toBe("soft_advisory_only")
    expect(caveats!.entries.length).toBeGreaterThanOrEqual(10)

    const rawJson = JSON.parse(readFileSync(path.join(ROOT, "config", "statspai-caveats.json"), "utf8")) as {
      calibrationSummary?: { filteredOutMissingInVersion?: string[] }
    }
    const filtered = rawJson.calibrationSummary?.filteredOutMissingInVersion ?? []
    expect(filtered.length).toBeGreaterThan(0)

    const targetFns = Array.from(new Set([...caveats!.entries.map((e) => e.fn), ...filtered]))
    const pyOut = execFileSync(
      paths.python,
      [
        "-c",
        "import json, sys, statspai as sp; fns = json.loads(sys.argv[1]); dir_set = set(dir(sp)); print(json.dumps({'version': sp.__version__, 'callable': [n for n in fns if not n.startswith('_') and (n in dir_set or hasattr(sp, n)) and callable(getattr(sp, n, None))]}))",
        JSON.stringify(targetFns),
      ],
      { encoding: "utf8", timeout: 45_000 },
    )
    const parsedPy = JSON.parse(pyOut.trim()) as { version: string; callable: string[] }
    expect(caveats!.statspaiVersion).toBe("1.65.1")
    expect(caveats!.statspaiVersion).toBe(parsedPy.version)
    const realExports = new Set<string>(parsedPy.callable)
    for (const entry of caveats!.entries) {
      expect(realExports.has(entry.fn)).toBe(true)
      expect(entry.summary.length).toBeGreaterThan(5)
      expect(entry.recommendedAlternative.length).toBeGreaterThan(5)
    }
    for (const missingFn of filtered) {
      expect(realExports.has(missingFn)).toBe(false)
    }
  }, 50_000)

  test("损坏或缺失 statspai-caveats.json 时 fail-safe 不崩溃", () => {
    expect(loadStatspaiCaveats(path.join(tempData, "nonexistent.json"))).toBeNull()
    const badPath = path.join(tempData, "corrupt-caveats.json")
    writeFileSync(badPath, "{ broken json", "utf8")
    expect(loadStatspaiCaveats(badPath)).toBeNull()
    expect(getStatspaiCaveatsForFn("gee", null)).toEqual([])
    expect(buildStatspaiCaveatNotes(["gee"], null)).toEqual([])

    // 验证 kind="bug" 的“已知缺陷”文案分支仍工作正常
    const syntheticBugPath = path.join(tempData, "bug-caveats.json")
    writeFileSync(syntheticBugPath, JSON.stringify({
      schema: "kausal_statspai_caveats",
      version: 1,
      statspaiVersion: "1.65.1",
      sourceRepo: "synthetic",
      policy: "soft_advisory_only",
      entries: [{ fn: "demo_bug", kind: "bug", category: "test", severity: "medium", summary: "测试缺陷。", recommendedAlternative: "测试替代。" }],
    }), "utf8")
    const loadedBug = loadStatspaiCaveats(syntheticBugPath)
    expect(buildStatspaiCaveatNotes(["demo_bug"], loadedBug)[0]).toContain("[已知缺陷 · demo_bug]")
  })

  test("research_inspect(methods) 为命中注意事项的 statspai 方法附带 caveats，且不污染 SDK 方法", async () => {
    const ws = createWorkspace("caveats-inspect")
    const wp = workspacePaths(ws.id)
    const svc = new ResearchInspectService(ws.id, wp, new DataProfileManager(), async () => ({
      exitCode: 0,
      stdout: "",
      stderr: "",
      timedOut: false,
    }))
    const ctx = { isCurrent: () => true }
    const noPy = async () => { throw new Error("unexpected python call") }

    const resHit = (await svc.forModel({ action: "methods", query: "gee", limit: 10 }, ctx, noPy)) as {
      methods: Array<{ fn: string; caveats?: Array<{ kind: string; summary: string; recommendedAlternative: string }> }>
    }
    const gee = resHit.methods.find((m) => m.fn === "gee")
    expect(gee).toBeDefined()
    expect(gee?.caveats?.length).toBeGreaterThanOrEqual(1)
    expect(gee?.caveats?.[0]?.kind).toBe("conditional")
    expect(gee?.caveats?.[0]?.recommendedAlternative).toContain("GEE")

    const resSdk = (await svc.forModel({ action: "methods", methodId: "fit_fe" }, ctx, noPy)) as {
      method: { fn: string; caveats?: unknown }
    }
    expect(resSdk.method.fn).toBe("fit_fe")
    expect(resSdk.method.caveats).toBeUndefined()
  })

  test("inspectFreeStatspai 纯软提醒：不改动 Tier 分档、不触发审批打断，仅合并去重黄牌 notes", async () => {
    const ws = createWorkspace("caveats-delivery")
    const wp = workspacePaths(ws.id)
    const script = [
      "import statspai as sp",
      "def run(df):",
      "    m1 = sp.callaway_santanna(df, y='y', g='g', t='t', i='i')",
      "    m2 = sp.gee(formula='y ~ x', data=df, id='i')",
      "    return m1, m2",
    ].join("\n")
    writeFileSync(path.join(wp.outputs, "analysis.py"), script, "utf8")

    const expectedTier = classifyStatspaiCalls(
      [
        { name: "callaway_santanna", line: 3 },
        { name: "gee", line: 4 },
      ],
      [],
    )
    const plan = planReproduction(wp, { entrypoint: "analysis.py" }, ["analysis.py"])!
    const inspected = await inspectFreeStatspai(wp, plan)

    // 严格遵守纯软提醒：不改动原有 Tier 分档与 unverified 判定
    expect(inspected.maxTier).toBe(expectedTier.maxTier)
    expect(inspected.unverified).toEqual(expectedTier.unverified)
    expect(inspected.notes.some((n) => n.includes("gee") && n.includes("条件注意"))).toBe(true)
    expect(inspected.notes.some((n) => n.includes("callaway_santanna"))).toBe(true)
  })

  test("scripts/release.ts 打包白名单包含 statspai-caveats.json", () => {
    const releaseSrc = readFileSync(path.join(ROOT, "scripts", "release.ts"), "utf8")
    expect(releaseSrc).toContain('"statspai-caveats.json"')
  })
})
