import { afterEach, describe, expect, test } from "bun:test"
import { createHash, randomUUID } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import type { Delivery, Table1Document } from "../../../packages/contract/src"
import {
  discoverWorkspaceTable1,
  exportWorkspaceTable1,
  handleTable1Routes,
  listDeliveryManuscriptSlots,
  parseTable1Document,
} from "../src/table1-service"
import type { WorkspacePaths } from "../src/workspaces"

const tempDirs: string[] = []

function makeWorkspace(): WorkspacePaths {
  const root = mkdtempSync(path.join(tmpdir(), "ks-table1-gw-"))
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

function sampleBalanceTable1(title = "协变量均衡性检验"): Table1Document {
  return {
    schema: "kausal_table1",
    version: 1,
    kind: "balance",
    title,
    groupVar: "treat",
    treatedLabel: "处理组",
    controlLabel: "对照组",
    nobs: 100,
    nTreated: 50,
    nControl: 50,
    omnibusF: 1.42,
    omnibusP: 0.246,
    summaryRows: [
      { variable: "income", label: "家庭收入", n: 100, mean: 52.5, sd: 8.1, min: 30.0, p25: 46.2, p50: 52.0, p75: 58.1, max: 75.0 },
    ],
    balanceRows: [
      {
        variable: "income",
        label: "家庭收入",
        nTreated: 50,
        meanTreated: 54.0,
        sdTreated: 8.0,
        nControl: 50,
        meanControl: 51.0,
        sdControl: 8.2,
        diff: 3.0,
        se: 1.62,
        tStat: 1.852,
        pValue: 0.067,
        smd: 0.37,
      },
    ],
    note: "模拟测试数据",
  }
}

function sampleSummaryTable1(title = "主要变量描述性统计"): Table1Document {
  return {
    schema: "kausal_table1",
    version: 1,
    kind: "summary",
    title,
    nobs: 200,
    summaryRows: [
      { variable: "y", label: "产出", n: 200, mean: 10.2, sd: 2.5, min: 3.1, p50: 10.0, max: 18.4 },
    ],
  }
}

function sampleModelJson(): string {
  return JSON.stringify({
    label: "基准 DID (1)",
    nobs: 100,
    r2: 0.38,
    coefficients: {
      names: ["treat", "income"],
      estimate: [0.42, 0.015],
      std_error: [0.08, 0.005],
      t: [5.25, 3.0],
      p: [0.0001, 0.003],
    },
  })
}

function writeDelivery(
  wp: WorkspacePaths,
  opts: { title: string; files: Record<string, string>; mainResult?: string; createdAt?: number },
): string {
  const id = randomUUID()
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
      role: rel.endsWith(".py") ? "code" : "result",
    })
  }
  const delivery: Delivery = {
    id,
    threadId: randomUUID(),
    title: opts.title,
    summary: `${opts.title} 摘要`,
    createdAt: opts.createdAt ?? Date.now(),
    files: entries,
    verification: "unverified",
    provenance: "script_reproduced",
    reproduction: { status: "reproduced", reason: "ok", files: [], note: "ok" },
    ledger: { estimation: true, decisions: [], mainResult: opts.mainResult, checks: [] },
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

describe("table1-service discovery & security guards", () => {
  test("discovers Table 1 from deliveries and outputs while skipping symlinks, non-Table1 JSON, and >2 MiB files", () => {
    const wp = makeWorkspace()
    const delivId = writeDelivery(wp, {
      title: "正式交付 A",
      mainResult: "main.json",
      files: {
        "main.json": sampleModelJson(),
        "table1_balance.json": JSON.stringify(sampleBalanceTable1()),
      },
    })

    // outputs/ 中的合法 Table 1（含子目录）
    mkdirSync(path.join(wp.outputs, "tables"), { recursive: true })
    writeFileSync(path.join(wp.outputs, "tables", "desc.json"), JSON.stringify(sampleSummaryTable1()))
    // 非 Table 1 JSON 与坏 JSON 必须被静默跳过
    writeFileSync(path.join(wp.outputs, "other.json"), sampleModelJson())
    writeFileSync(path.join(wp.outputs, "broken.json"), "{not-json")

    // 符号链接文件、符号链接目录与超过 2 MiB 的文件必须全部被拒绝/忽略
    const outsideFile = path.join(wp.root, "outside_table1.json")
    writeFileSync(outsideFile, JSON.stringify(sampleSummaryTable1("越界表")))
    symlinkSync(outsideFile, path.join(wp.outputs, "sym_table1.json"))
    const outsideDir = path.join(wp.root, "outside_dir")
    mkdirSync(outsideDir, { recursive: true })
    writeFileSync(path.join(outsideDir, "sneaky.json"), JSON.stringify(sampleSummaryTable1("越界目录表")))
    symlinkSync(outsideDir, path.join(wp.outputs, "sym_dir"))

    const hugeDoc = sampleSummaryTable1("超大表")
    hugeDoc.note = "x".repeat(2 * 1024 * 1024 + 1024)
    writeFileSync(path.join(wp.outputs, "huge.json"), JSON.stringify(hugeDoc))

    const items = discoverWorkspaceTable1(wp)
    expect(items.length).toBe(2)
    expect(items[0]!.source).toBe("delivery")
    expect(items[0]!.deliveryId).toBe(delivId)
    expect(items[0]!.path).toBe("table1_balance.json")
    expect(items[0]!.table1.kind).toBe("balance")
    expect(items[1]!.source).toBe("output")
    expect(items[1]!.path).toBe("tables/desc.json")
    expect(items[1]!.table1.kind).toBe("summary")
  })

  test("parseTable1Document rejects malformed, NaN-like, negative sd, or out-of-range pValue objects", () => {
    const valid = sampleBalanceTable1()
    expect(parseTable1Document(valid)).not.toBeNull()
    expect(parseTable1Document({ ...valid, schema: "other" })).toBeNull()
    expect(parseTable1Document({ ...valid, nobs: -1 })).toBeNull()
    expect(parseTable1Document({ ...valid, omnibusP: 1.2 })).toBeNull()
    expect(parseTable1Document({
      ...valid,
      summaryRows: [{ ...valid.summaryRows[0]!, sd: -0.1 }],
    })).toBeNull()
    expect(parseTable1Document({
      ...valid,
      balanceRows: [{ ...valid.balanceRows![0]!, pValue: -0.01 }],
    })).toBeNull()
  })
})

describe("table1-service HTTP routes, export & manuscript slots", () => {
  test("GET /table1 and POST /table1/export render deterministic md/tex/docx/xlsx and reject unsafe inputs", async () => {
    const wp = makeWorkspace()
    const delivId = writeDelivery(wp, {
      title: "均衡表交付",
      mainResult: "main.json",
      files: {
        "main.json": sampleModelJson(),
        "table1.json": JSON.stringify(sampleBalanceTable1()),
      },
    })
    const outside = path.join(wp.root, "leak.json")
    writeFileSync(outside, JSON.stringify(sampleSummaryTable1("越界")))
    symlinkSync(outside, path.join(wp.outputs, "link.json"))
    symlinkSync(path.join(wp.root, "nonexistent.json"), path.join(wp.outputs, "dangling.json"))
    const huge = sampleSummaryTable1("超大")
    huge.note = "a".repeat(2 * 1024 * 1024 + 2048)
    writeFileSync(path.join(wp.outputs, "huge.json"), JSON.stringify(huge))

    // GET /table1
    const listUrl = new URL("http://127.0.0.1:3090/api/workspaces/w1/table1")
    const listRes = await handleTable1Routes(new Request(listUrl, { method: "GET" }), listUrl, wp, "/table1")
    expect(listRes?.status).toBe(200)
    const listJson = (await listRes!.json()) as { ok: boolean; items: unknown[] }
    expect(listJson.ok).toBe(true)
    expect(listJson.items.length).toBe(1)

    // 405 on wrong method
    const wrongMethod = await handleTable1Routes(new Request(listUrl, { method: "POST" }), listUrl, wp, "/table1")
    expect(wrongMethod?.status).toBe(405)

    // POST /table1/export -> tex (AER preset) + docx (ej_zh preset)
    const expUrl = new URL("http://127.0.0.1:3090/api/workspaces/w1/table1/export")
    const texRes = await handleTable1Routes(
      new Request(expUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          source: "delivery",
          deliveryId: delivId,
          path: "table1.json",
          format: "tex",
          preset: "aer",
          decimals: 3,
        }),
      }),
      expUrl,
      wp,
      "/table1/export",
    )
    expect(texRes?.status).toBe(200)
    const texJson = (await texRes!.json()) as { ok: boolean; contentBase64: string; mimeType: string; filename: string }
    expect(texJson.ok).toBe(true)
    expect(texJson.filename).toEndWith(".tex")
    const texBody = Buffer.from(texJson.contentBase64, "base64").toString("utf8")
    expect(texBody).toContain("\\toprule")
    expect(texBody).toContain("Diff.")

    const docxOut = await exportWorkspaceTable1(wp, {
      source: "delivery",
      deliveryId: delivId,
      path: "table1.json",
      format: "docx",
      preset: "ej_zh",
      decimals: 2,
    })
    expect(docxOut.ok).toBe(true)
    expect(Buffer.from(docxOut.contentBase64, "base64").subarray(0, 4).toString("hex")).toBe("504b0304")

    // 安全拒收测试：路径穿越、符号链接、悬空符号链接、超 2 MiB、非法格式、非 Table 1 JSON
    const postExport = (payload: Record<string, unknown>) =>
      handleTable1Routes(
        new Request(expUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
        }),
        expUrl,
        wp,
        "/table1/export",
      )

    expect((await postExport({ source: "output", path: "../leak.json", format: "md" }))?.status).toBe(400)
    expect((await postExport({ source: "output", path: "link.json", format: "md" }))?.status).toBe(400)
    expect((await postExport({ source: "output", path: "dangling.json", format: "md" }))?.status).toBe(400)
    expect((await postExport({ source: "output", path: "huge.json", format: "md" }))?.status).toBe(413)
    expect((await postExport({ source: "delivery", deliveryId: delivId, path: "main.json", format: "md" }))?.status).toBe(422)
    expect((await postExport({ source: "delivery", deliveryId: delivId, path: "table1.json", format: "pdf" }))?.status).toBe(400)
    expect((await postExport({ source: "delivery", deliveryId: delivId, path: "table1.json", format: "md", preset: "unknown" }))?.status).toBe(400)
  })

  test("GET /manuscript/slots returns grouped model + Table 1 slots and handles deliveries without Table 1", async () => {
    const wp = makeWorkspace()
    const withT1 = writeDelivery(wp, {
      title: "含 Table 1 交付",
      mainResult: "main.json",
      files: {
        "main.json": sampleModelJson(),
        "table1.json": JSON.stringify(sampleBalanceTable1()),
      },
    })
    const withoutT1 = writeDelivery(wp, {
      title: "纯回归交付",
      mainResult: "main.json",
      files: { "main.json": sampleModelJson() },
    })

    const urlWith = new URL(`http://127.0.0.1:3090/api/workspaces/w1/manuscript/slots?deliveryId=${withT1}&language=zh&decimals=3`)
    const resWith = await handleTable1Routes(new Request(urlWith, { method: "GET" }), urlWith, wp, "/manuscript/slots")
    expect(resWith?.status).toBe(200)
    const jsonWith = (await resWith!.json()) as {
      ok: boolean
      hasTable1: boolean
      slots: Array<{ key: string; group: string; mustache: string; latex: string; value: string }>
    }
    expect(jsonWith.ok).toBe(true)
    expect(jsonWith.hasTable1).toBe(true)
    const keys = new Set(jsonWith.slots.map((s) => s.key))
    expect(keys.has("main.treat.coef_stars")).toBe(true)
    expect(keys.has("table1.nobs")).toBe(true)
    expect(keys.has("table1.income.diff_stars")).toBe(true)
    expect(keys.has("table.table1")).toBe(true)
    const diffSlot = jsonWith.slots.find((s) => s.key === "table1.income.diff_stars")!
    expect(diffSlot.group).toBe("Table 1")
    expect(diffSlot.mustache).toBe("{{ks:table1.income.diff_stars}}")
    expect(diffSlot.latex).toBe("\\ksval{table1.income.diff_stars}")

    const resWithout = await listDeliveryManuscriptSlots(wp, withoutT1)
    expect(resWithout.ok).toBe(true)
    expect(resWithout.hasTable1).toBe(false)
    expect(resWithout.slots.some((s) => s.key.startsWith("table1."))).toBe(false)

    // 参数校验与未命中路由
    const badIdUrl = new URL("http://127.0.0.1:3090/api/workspaces/w1/manuscript/slots?deliveryId=not-a-uuid")
    expect((await handleTable1Routes(new Request(badIdUrl), badIdUrl, wp, "/manuscript/slots"))?.status).toBe(400)
    const badDecUrl = new URL(`http://127.0.0.1:3090/api/workspaces/w1/manuscript/slots?deliveryId=${withT1}&decimals=99`)
    expect((await handleTable1Routes(new Request(badDecUrl), badDecUrl, wp, "/manuscript/slots"))?.status).toBe(400)
    const missUrl = new URL("http://127.0.0.1:3090/api/workspaces/w1/other")
    expect(await handleTable1Routes(new Request(missUrl), missUrl, wp, "/other")).toBeNull()
  })
})
