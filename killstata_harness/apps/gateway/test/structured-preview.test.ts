import { afterAll, describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import path from "node:path"

const root = path.resolve(import.meta.dir, "../../..")
const dataRoot = mkdtempSync(path.join(root, ".cache/structured-preview-test-"))
const origDataDir = process.env.KILLSTATA_DATA_DIR
process.env.KILLSTATA_DATA_DIR = dataRoot

const { paths } = await import("../src/config")
const { startGateway } = await import("../src/http")
const { createWorkspace, workspacePaths } = await import("../src/workspaces")

const gw = startGateway({ port: 0 })
const base = `http://127.0.0.1:${gw.server.port}`
const headers = { origin: base, cookie: `ks_session=${gw.session}` }

afterAll(() => {
  gw.stop()
  rmSync(dataRoot, { recursive: true, force: true })
  if (origDataDir === undefined) delete process.env.KILLSTATA_DATA_DIR
  else process.env.KILLSTATA_DATA_DIR = origDataDir
})

describe("只读结构化预览与安全内联 PDF 接口", () => {
  test("正常预览 .xlsx（多表+合并单元格+前导零）、最小 .docx（三线表）与 .pdf（含 inlineUrl 及 ?inline=1 安全头）", async () => {
    const ws = createWorkspace("preview-ok")
    const wp = workspacePaths(ws.id)
    const xlsxPath = path.join(wp.inputs, "multi.xlsx")
    const docxPath = path.join(wp.outputs, "three_line.docx")
    const pdfPath = path.join(wp.outputs, "chart.pdf")
    const inputPdfPath = path.join(wp.inputs, "paper.pdf")

    execFileSync(paths.python, [
      "-c",
      `
import sys, zipfile, openpyxl
wb = openpyxl.Workbook()
ws1 = wb.active; ws1.title = "主表"
ws1["A1"] = "汇总标题"; ws1.merge_cells("A1:C1")
c = ws1.cell(row=2, column=1, value="000001"); c.number_format = "@"; c.data_type = "s"
ws1["B2"] = "北京"; ws1["C2"] = 12.5
ws2 = wb.create_sheet("附表")
ws2.append(["code", "val"]); ws2.append(["01", 99])
wb.save(sys.argv[1])

doc_xml = '''<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:r><w:t>表1 基准回归</w:t></w:r></w:p>
    <w:tbl>
      <w:tblPr><w:tblBorders><w:top w:val="single"/><w:bottom w:val="single"/><w:left w:val="none"/><w:right w:val="none"/><w:insideV w:val="none"/></w:tblBorders></w:tblPr>
      <w:tr><w:tc><w:p><w:r><w:t>treat</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>0.412***</w:t></w:r></w:p></w:tc></w:tr>
    </w:tbl>
  </w:body>
</w:document>'''
with zipfile.ZipFile(sys.argv[2], "w", zipfile.ZIP_DEFLATED) as zf:
    zf.writestr("word/document.xml", doc_xml)

from pypdf import PdfWriter
w = PdfWriter(); w.add_blank_page(width=200, height=200); w.add_metadata({"/Title": "Demo PDF"})
with open(sys.argv[3], "wb") as f: w.write(f)
with open(sys.argv[4], "wb") as f: w.write(f)
`,
      xlsxPath,
      docxPath,
      pdfPath,
      inputPdfPath,
    ])

    const rXlsx = await fetch(`${base}/api/workspaces/${ws.id}/preview/structured?path=multi.xlsx&scope=inputs`, { headers })
    expect(rXlsx.status).toBe(200)
    const jXlsx = await rXlsx.json()
    expect(jXlsx.sheets).toEqual(["主表", "附表"])
    expect(jXlsx.merges).toContain("A1:C1")
    expect(jXlsx.rows[1][0]).toBe("000001")

    const rXlsxSheet2 = await fetch(`${base}/api/workspaces/${ws.id}/preview/structured?path=multi.xlsx&scope=inputs&sheet=${encodeURIComponent("附表")}`, { headers })
    expect(rXlsxSheet2.status).toBe(200)
    expect((await rXlsxSheet2.json()).rows[1]).toEqual(["01", 99])

    const rDocx = await fetch(`${base}/api/workspaces/${ws.id}/preview/structured?path=three_line.docx&scope=files`, { headers })
    expect(rDocx.status).toBe(200)
    const jDocx = await rDocx.json()
    expect(jDocx.blocks[0]).toEqual({ type: "paragraph", text: "表1 基准回归" })
    expect(jDocx.blocks[1].threeLine).toBe(true)
    expect(jDocx.blocks[1].rows[0]).toEqual(["treat", "0.412***"])

    const rPdf = await fetch(`${base}/api/workspaces/${ws.id}/preview/structured?path=chart.pdf&scope=files`, { headers })
    expect(rPdf.status).toBe(200)
    const jPdf = await rPdf.json()
    expect(jPdf.pageCount).toBe(1)
    expect(jPdf.inlineUrl).toBe(`/api/workspaces/${ws.id}/files/outputs/chart.pdf?inline=1`)

    const inlineOut = await fetch(`${base}${jPdf.inlineUrl}`, { headers })
    expect(inlineOut.status).toBe(200)
    expect(inlineOut.headers.get("content-type")).toBe("application/pdf")
    expect(inlineOut.headers.get("content-disposition")).toContain("inline")
    expect(inlineOut.headers.get("x-content-type-options")).toBe("nosniff")
    expect(inlineOut.headers.get("cache-control")).toBe("private, no-store")

    const inlineIn = await fetch(`${base}/api/workspaces/${ws.id}/files/inputs/paper.pdf?inline=1`, { headers })
    expect(inlineIn.status).toBe(200)
    expect(inlineIn.headers.get("content-type")).toBe("application/pdf")
    expect(inlineIn.headers.get("content-disposition")).toContain("inline")
  })

  test("安全边界：拒绝路径穿越、符号链接逃逸、禁用扩展名、超限文件与伪造 PDF 魔数", async () => {
    const ws = createWorkspace("preview-sec")
    const wp = workspacePaths(ws.id)
    const outside = path.join(dataRoot, "outside.xlsx")
    writeFileSync(outside, "OUTSIDE_SECRET", "utf8")
    symlinkSync(outside, path.join(wp.outputs, "sym.xlsx"))

    for (const badExt of ["a.pptx", "b.ppt", "c.psd", "d.heic", "e.tiff", "f.drawio", "g.exe"]) {
      writeFileSync(path.join(wp.outputs, badExt), "x", "utf8")
      const r = await fetch(`${base}/api/workspaces/${ws.id}/preview/structured?path=${badExt}&scope=files`, { headers })
      expect(r.status).toBe(415)
    }

    for (const badPath of ["../credentials.json", "../../token.md", "%2e%2e/secret.xlsx", ".ks-meta/a.xlsx"]) {
      const r = await fetch(`${base}/api/workspaces/${ws.id}/preview/structured?path=${encodeURIComponent(badPath)}&scope=files`, { headers })
      expect([400, 403, 404]).toContain(r.status)
    }

    const rSym = await fetch(`${base}/api/workspaces/${ws.id}/preview/structured?path=sym.xlsx&scope=files`, { headers })
    expect(rSym.status).toBe(403)

    // >20 MiB rejected with 413
    writeFileSync(path.join(wp.outputs, "huge.xlsx"), Buffer.alloc(21 * 1024 * 1024, 0x41))
    const rHuge = await fetch(`${base}/api/workspaces/${ws.id}/preview/structured?path=huge.xlsx&scope=files`, { headers })
    expect(rHuge.status).toBe(413)

    // Fake MZ PDF rejected with 415 on both structured preview and ?inline=1
    writeFileSync(path.join(wp.outputs, "fake.pdf"), "MZ_NOT_A_PDF", "utf8")
    expect((await fetch(`${base}/api/workspaces/${ws.id}/preview/structured?path=fake.pdf&scope=files`, { headers })).status).toBe(415)
    expect((await fetch(`${base}/api/workspaces/${ws.id}/files/outputs/fake.pdf?inline=1`, { headers })).status).toBe(415)

    // Corrupt docx rejected with 415 (never 500)
    writeFileSync(path.join(wp.outputs, "broken.docx"), "not a zip", "utf8")
    expect((await fetch(`${base}/api/workspaces/${ws.id}/preview/structured?path=broken.docx&scope=files`, { headers })).status).toBe(415)

    // Compressed .xlsx ZIP bomb (>256 MiB uncompressed while <20 MiB on disk) rejected with 415
    const bombPath = path.join(wp.outputs, "bomb.xlsx")
    execFileSync(paths.python, [
      "-c",
      `
import sys, zipfile
with zipfile.ZipFile(sys.argv[1], "w", zipfile.ZIP_DEFLATED) as zf:
    zf.writestr("xl/workbook.xml", "<workbook/>")
    zf.writestr("xl/worksheets/sheet1.xml", b"\\x00" * (257 * 1024 * 1024))
`,
      bombPath,
    ])
    const rBomb = await fetch(`${base}/api/workspaces/${ws.id}/preview/structured?path=bomb.xlsx&scope=files`, { headers })
    expect(rBomb.status).toBe(415)
    expect((await rBomb.json()).code).toBe("DATA_FORMAT_UNSUPPORTED")
  })
})
