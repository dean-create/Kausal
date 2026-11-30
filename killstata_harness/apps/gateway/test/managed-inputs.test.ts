import { afterAll, expect, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import { createHash, randomUUID } from "node:crypto"
import { tmpdir } from "node:os"
import path from "node:path"
import { captureManagedInputs, readManagedInputs } from "../src/managed-inputs"
import type { WorkspacePaths } from "../src/workspaces"

const fixtures = fs.mkdtempSync(path.join(fs.realpathSync(tmpdir()), "ks-managed-inputs-"))
afterAll(() => fs.rmSync(fixtures, { recursive: true, force: true }))
const hash = (b: string | Buffer) => createHash("sha256").update(b).digest("hex")
function fixture(): WorkspacePaths {
  const root = path.join(fixtures, randomUUID())
  const w = { root, inputs: path.join(root, "inputs"), outputs: path.join(root, "outputs"), deliveries: path.join(root, "deliveries"), repro: path.join(root, "repro"), codexHome: path.join(root, "codex-home") }
  for (const p of Object.values(w)) fs.mkdirSync(p, { recursive: true })
  return w
}
const publicRoot = (w: WorkspacePaths, run: string) => path.join(w.inputs, ".ks-managed", run)
const privateRoot = (w: WorkspacePaths, run: string) => path.join(w.codexHome, "harness-runs", run)
const read = (name: string, inputName = name + ".csv") => ({ name, inputName })
function input(w: WorkspacePaths, name = "data.csv", bytes: string | Buffer = "id,y\r\n001,2\r\n") { fs.writeFileSync(path.join(w.inputs, name), bytes); return bytes }
function confirmation(w: WorkspacePaths, name: string) {
  fs.mkdirSync(path.join(w.inputs, ".ks-meta"), { recursive: true })
  const sha256 = hash(fs.readFileSync(path.join(w.inputs, name)))
  const spec = { sha256, sheet: "数据", headerRows: 1, nameRow: 1, namesMode: "row", footerRows: 0, textColumns: ["id"], textColumnIndexes: [0], confirmedBy: "user" }
  fs.writeFileSync(path.join(w.inputs, ".ks-meta", name + ".profile.json"), JSON.stringify({ sha256, sheets: [{ name: "数据", rows: 3, cols: 2 }] }))
  const file = path.join(w.inputs, ".ks-meta", name + ".read.json")
  fs.writeFileSync(file, JSON.stringify(spec)); return { file, spec }
}

function syntheticXlsx() {
  const files: Record<string, string> = {
    "[Content_Types].xml": '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>',
    "_rels/.rels": '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>',
    "xl/workbook.xml": '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="数据" sheetId="1" r:id="rId1"/></sheets></workbook>',
    "xl/_rels/workbook.xml.rels": '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
    "xl/worksheets/sheet1.xml": '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>id</t></is></c><c r="B1" t="inlineStr"><is><t>y</t></is></c></row><row r="2"><c r="A2"><v>1</v></c><c r="B2"><v>2</v></c></row><row r="3"><c r="A3"><v>2</v></c><c r="B3"><v>4</v></c></row></sheetData></worksheet>',
  }
  const local: Buffer[] = [], central: Buffer[] = []; let offset = 0
  for (const [filename, xml] of Object.entries(files)) {
    const name = Buffer.from(filename), data = Buffer.from(xml); let crc = 0xffffffff
    for (const byte of data) { crc ^= byte; for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0) }
    crc = (crc ^ 0xffffffff) >>> 0
    const header = Buffer.alloc(30); header.writeUInt32LE(0x04034b50); header.writeUInt16LE(20, 4); header.writeUInt32LE(crc, 14); header.writeUInt32LE(data.length, 18); header.writeUInt32LE(data.length, 22); header.writeUInt16LE(name.length, 26)
    const record = Buffer.alloc(46); record.writeUInt32LE(0x02014b50); record.writeUInt16LE(20, 4); record.writeUInt16LE(20, 6); record.writeUInt32LE(crc, 16); record.writeUInt32LE(data.length, 20); record.writeUInt32LE(data.length, 24); record.writeUInt16LE(name.length, 28); record.writeUInt32LE(offset, 42)
    local.push(header, name, data); central.push(record, name); offset += header.length + name.length + data.length
  }
  const directory = Buffer.concat(central), end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50); end.writeUInt16LE(Object.keys(files).length, 8); end.writeUInt16LE(Object.keys(files).length, 10); end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16)
  return Buffer.concat([...local, directory, end])
}

test("CSV字节固定、逻辑别名完整、prepared与有效读法/批准分开，重读不借live", () => {
  const w = fixture(), run = randomUUID(), bytes = input(w), reads = [read("left", "data.csv"), read("right", "data.csv")]
  const value = captureManagedInputs(w, run, reads)
  expect(value.status).toBe("prepared"); expect(value.reads).toEqual(reads); expect(value.inputs).toHaveLength(1)
  expect(value.inputs[0]).toEqual({ inputName: "data.csv", sha256: hash(bytes), bytes: Buffer.byteLength(bytes), confirmation: null, effectiveReadSHA256: null })
  expect(fs.readFileSync(path.join(publicRoot(w, run), "inputs/data.csv"))).toEqual((typeof bytes === "string" ? Buffer.from(bytes) : bytes))
  expect(fs.readFileSync(path.join(publicRoot(w, run), "manifest.json"))).toEqual(fs.readFileSync(path.join(privateRoot(w, run), "prepared.json")))
  input(w, "data.csv", "id,y\n9,99\n"); expect(readManagedInputs(w, run)).toEqual(value)
  expect("approved" in value).toBe(false); expect("managed_execution" in value).toBe(false)
})

test("Excel合成ZIP字节及同名确认逐字节冻结，确认文件SHA不是effectiveReadSHA", () => {
  const w = fixture(), run = randomUUID()
  const bytes = syntheticXlsx()
  input(w, "panel.xlsx", bytes); const { file } = confirmation(w, "panel.xlsx"), original = fs.readFileSync(file)
  const value = captureManagedInputs(w, run, [read("panel", "panel.xlsx")])
  expect(fs.readFileSync(path.join(publicRoot(w, run), "inputs/panel.xlsx"))).toEqual(bytes)
  expect(fs.readFileSync(path.join(publicRoot(w, run), "inputs/.ks-meta/panel.xlsx.read.json"))).toEqual(original)
  expect(value.inputs[0]!.confirmation).toEqual({ sha256: hash(original), bytes: original.length })
  expect(value.inputs[0]!.effectiveReadSHA256).toBeNull(); expect(fs.readFileSync(file)).toEqual(original)
  expect(readManagedInputs(w, run)).toEqual(value)
})

test("CSV已有读取说明也固定，无说明保持默认；未确认/过期/非法Excel读法拒绝", () => {
  const w = fixture(); input(w); const { file } = confirmation(w, "data.csv")
  expect(captureManagedInputs(w, randomUUID(), [read("data")]).inputs[0]!.confirmation?.sha256).toBe(hash(fs.readFileSync(file)))
  input(w, "panel.xlsx", "synthetic-excel")
  expect(() => captureManagedInputs(w, randomUUID(), [read("panel", "panel.xlsx")])).toThrow()
  const c = confirmation(w, "panel.xlsx")
  for (const patch of [{ confirmedBy: "model" }, { sha256: "0".repeat(64) }, { headerRows: 99 }, { sheet: "不存在" }, { textColumnIndexes: [99] }]) {
    fs.writeFileSync(c.file, JSON.stringify({ ...c.spec, ...patch }))
    expect(() => captureManagedInputs(w, randomUUID(), [read("panel", "panel.xlsx")])).toThrow()
  }
})

test("非法ID/路径/模型批准字段、链接、目录都拒绝，不读取其它输入", () => {
  const w = fixture(); input(w); fs.symlinkSync(path.join(w.inputs, "data.csv"), path.join(w.inputs, "linked.csv")); fs.mkdirSync(path.join(w.inputs, "directory.csv"))
  fs.symlinkSync("/nonexistent-unread-input", path.join(w.inputs, "unrelated.xlsx"))
  for (const n of ["../data.csv", "/data.csv", ".hidden.csv", "a/data.csv", "a\\data.csv", "linked.csv", "directory.csv", "missing.csv", "../codex-home/secret.xlsx"]) expect(() => captureManagedInputs(w, randomUUID(), [read("a", n)])).toThrow()
  expect(() => captureManagedInputs(w, "../run", [read("data")])).toThrow()
  expect(() => captureManagedInputs(w, randomUUID(), [{ ...read("data"), approved: true }] as any)).toThrow()
  expect(() => captureManagedInputs({ ...w, inputs: w.codexHome }, randomUUID(), [read("data")])).toThrow()
  expect(captureManagedInputs(w, randomUUID(), [read("data")]).inputs).toHaveLength(1)
  const linked = fixture(); input(linked); fs.symlinkSync(w.codexHome, path.join(linked.inputs, ".ks-meta"))
  expect(() => captureManagedInputs(linked, randomUUID(), [read("data")])).toThrow()
})

test("任何旧run目录均拒覆盖，坏prepared/缺manifest硬错，旧run和live保留", () => {
  const w = fixture(); input(w)
  for (const root of [publicRoot, privateRoot]) {
    const run = randomUUID(), dir = root(w, run); fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, "old.txt"), "old")
    expect(() => captureManagedInputs(w, run, [read("data")])).toThrow(); expect(fs.readFileSync(path.join(dir, "old.txt"), "utf8")).toBe("old")
    expect(() => readManagedInputs(w, run)).toThrow()
  }
  expect(readManagedInputs(w, randomUUID())).toBeNull()
  const run = randomUUID(); captureManagedInputs(w, run, [read("data")]); const prepared = path.join(privateRoot(w, run), "prepared.json")
  fs.chmodSync(prepared, 0o600); fs.writeFileSync(prepared, "{}"); expect(() => readManagedInputs(w, run)).toThrow()
  expect(fs.readFileSync(path.join(w.inputs, "data.csv"), "utf8")).toContain("001,2")
})

test("多表复制期间已复制的源或readSpec再改写均拒绝，不发布prepared", () => {
  for (const kind of ["source", "spec", "appeared"]) {
    const w = fixture(), run = randomUUID(); input(w, "a.csv"); input(w, "b.csv", Buffer.alloc(128 * 1024, 66))
    const c = kind === "appeared" ? undefined : confirmation(w, "a.csv")
    const original = fs.openSync; let changed = false
    const intercept = spyOn(fs, "openSync").mockImplementation(((file: any, ...rest: any[]) => {
      const fd = (original as any)(file, ...rest)
      if (file === path.join(w.inputs, "b.csv") && !changed) {
        changed = true
        if (kind === "source") input(w, "a.csv", "changed\n")
        else if (kind === "spec") fs.writeFileSync(c!.file, JSON.stringify({ ...c!.spec, footerRows: 1 }))
        else confirmation(w, "a.csv")
      }
      return fd
    }) as any)
    try { expect(() => captureManagedInputs(w, run, [read("a"), read("b")])).toThrow() } finally { intercept.mockRestore() }
    expect(changed).toBe(true); expect(fs.existsSync(path.join(privateRoot(w, run), "prepared.json"))).toBe(false)
  }
})

test("同FD复制期间源替换/同尺寸改写拒绝，副本篡改/错workspace/伪approved也拒绝", () => {
  for (const kind of ["overwrite", "replace"]) {
    const w = fixture(), run = randomUUID(), file = path.join(w.inputs, "data.csv"); input(w, "data.csv", Buffer.alloc(128 * 1024, 65))
    const open = fs.openSync, readSync = fs.readSync; let source = -1, changed = false
    const o = spyOn(fs, "openSync").mockImplementation(((f: any, ...r: any[]) => { const fd = (open as any)(f, ...r); if (f === file) source = fd; return fd }) as any)
    const r = spyOn(fs, "readSync").mockImplementation(((fd: any, ...args: any[]) => { const n = (readSync as any)(fd, ...args); if (fd === source && n && !changed) { changed = true; if (kind === "replace") fs.renameSync(file, file + ".kept"); fs.writeFileSync(file, Buffer.alloc(128 * 1024, 66)) } return n }) as any)
    try { expect(() => captureManagedInputs(w, run, [read("data")])).toThrow() } finally { o.mockRestore(); r.mockRestore() }
    expect(changed).toBe(true)
  }
  for (const kind of ["bytes", "workspace", "approved", "manifest", "confirmation"]) {
    const w = fixture(), run = randomUUID(); input(w); if (kind === "confirmation") confirmation(w, "data.csv"); const value = captureManagedInputs(w, run, [read("data")])
    const frozen = path.join(publicRoot(w, run), "inputs/data.csv")
    if (kind === "bytes") { fs.chmodSync(frozen, 0o600); fs.writeFileSync(frozen, "fake") }
    else if (kind === "manifest") { const f = path.join(publicRoot(w, run), "manifest.json"); fs.chmodSync(f, 0o600); fs.writeFileSync(f, "{}") }
    else if (kind === "confirmation") { const f = path.join(publicRoot(w, run), "inputs/.ks-meta/data.csv.read.json"); fs.chmodSync(f, 0o600); fs.writeFileSync(f, "{}") }
    else { const f = path.join(privateRoot(w, run), "prepared.json"); fs.writeFileSync(f, JSON.stringify({ ...value, ...(kind === "approved" ? { status: "approved" } : { workspaceId: randomUUID() }) }) + "\n") }
    expect(() => readManagedInputs(w, run)).toThrow()
  }
})
