import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import { inflateRawSync } from "node:zlib"
import { PYTHON_BIN, runCmd } from "./_sandbox"

export type CsvEncoding = "utf-8" | "utf-8-sig" | "gb18030" | "gbk" | "latin1"
export type CsvRowInput =
  | Array<string | number | boolean | null | undefined>
  | Record<string, string | number | boolean | null | undefined>

export type DtaUtf8Options = {
  dataLabel?: string
  rows?: Array<Record<string, string | number>>
  variableLabels?: Record<string, string>
  valueLabels?: Record<string, Record<number, string>>
}

export type Dta114GbkOptions = {
  dataLabel?: string
  variableLabels?: {
    id?: string
    region?: string
    city?: string
    gdp?: string
  }
  valueLabels?: Array<{ value: number; label: string }>
  rows?: Array<{ id: number; region: number; city: string; gdp: number }>
}

export type SavFixtureOptions = {
  fileLabel?: string
  rows?: Array<{ id: number; region: number; city: string; gdp: number }>
  variableLabels?: Record<string, string>
  valueLabels?: Record<number, string>
}

export type ParquetFixtureOptions = {
  rows?: Array<{
    id: number
    year: number
    region: string
    treat: number
    gdp: number
    active: boolean
    obs_date: string
  }>
  metadata?: Record<string, string>
}

export type DocxFixtureOptions = {
  title?: string
  headings?: string[]
  bodyParagraphs?: string[]
  tableRows?: string[][]
  injectText?: string
}

export type PdfFixturePage = {
  heading: string
  body: string
}

export type CorruptFixtureKind =
  | "truncated_dta"
  | "truncated_sav"
  | "truncated_parquet"
  | "html_as_xlsx"
  | "mz_as_pdf"
  | "bad_zip"
  | "truncated_docx"

export type DocxXmlInspection = {
  files: string[]
  documentXml: string
  stylesXml: string
  fonts: string[]
  borders: string[]
  hasTableGrid: boolean
  hasThreeLineBorders: boolean
  paragraphs: string[]
  tables: string[][][]
}

export type ClipboardOmmlInspection = {
  hasOmml: boolean
  ommlBlocks: string[]
  mathTextNodes: string[]
  tablesHtml: string[]
  hasThreeLineTableStyle: boolean
}

function pyBin(): string {
  return existsSync(PYTHON_BIN) ? PYTHON_BIN : "python3"
}

function ensureParentDir(filePath: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true })
}

async function runPythonScript(
  script: string,
  args: string[] = [],
): Promise<{ stdout: string; stderr: string }> {
  const res = await runCmd([pyBin(), "-c", script, ...args], {
    env: {
      ...process.env,
      PYTHONDONTWRITEBYTECODE: "1",
    },
    timeoutMs: 60_000,
  })
  if (res.exitCode !== 0) {
    throw new Error(
      `Python fixture generator failed (exit=${res.exitCode}):\nstderr:\n${res.stderr}\nstdout:\n${res.stdout}`,
    )
  }
  return { stdout: res.stdout, stderr: res.stderr }
}

async function encodeStringsWithPython(
  strings: string[],
  encoding: string,
): Promise<Buffer[]> {
  const script = `
import codecs, json, sys
encoding = sys.argv[1]
items = json.loads(sys.argv[2])
print(json.dumps([codecs.encode(s, encoding).hex() for s in items]))
`
  const { stdout } = await runPythonScript(script, [encoding, JSON.stringify(strings)])
  const hexes = JSON.parse(stdout) as string[]
  return hexes.map((h) => Buffer.from(h, "hex"))
}

function writeFixedNulPadded(
  buf: Buffer,
  offset: number,
  size: number,
  bytes: Buffer,
): void {
  buf.fill(0, offset, offset + size)
  const maxCopy = Math.min(bytes.length, Math.max(0, size - 1))
  bytes.copy(buf, offset, 0, maxCopy)
}

function writeFixedSpacePadded(
  buf: Buffer,
  offset: number,
  size: number,
  bytes: Buffer,
): void {
  buf.fill(0x20, offset, offset + size)
  const maxCopy = Math.min(bytes.length, size)
  bytes.copy(buf, offset, 0, maxCopy)
}

export async function createCsvWithEncodingFixture(
  outPath: string,
  rows: CsvRowInput[],
  encoding: CsvEncoding = "utf-8",
): Promise<string> {
  ensureParentDir(outPath)
  const normalizedRows: Array<Array<string | number | boolean | null>> = []
  if (rows.length > 0 && !Array.isArray(rows[0])) {
    const objRows = rows as Array<Record<string, string | number | boolean | null | undefined>>
    const headers = Object.keys(objRows[0]!)
    normalizedRows.push(headers)
    for (const r of objRows) {
      normalizedRows.push(headers.map((h) => (r[h] === undefined ? null : r[h]!)))
    }
  } else {
    for (const r of rows as Array<Array<string | number | boolean | null | undefined>>) {
      normalizedRows.push(r.map((c) => (c === undefined ? null : c)))
    }
  }

  const script = `
import csv, json, sys
out_path, enc, payload = sys.argv[1], sys.argv[2], json.loads(sys.argv[3])
with open(out_path, "w", encoding=enc, newline="") as fh:
    w = csv.writer(fh)
    for row in payload:
        w.writerow(["" if v is None else v for v in row])
`
  await runPythonScript(script, [outPath, encoding, JSON.stringify(normalizedRows)])
  return outPath
}

export async function createDtaUtf8Fixture(
  outPath: string,
  opts: DtaUtf8Options = {},
): Promise<string> {
  ensureParentDir(outPath)
  const payload = {
    dataLabel: opts.dataLabel ?? "Kausal UTF-8 实证测试数据",
    rows: opts.rows ?? [
      { id: 1, year: 2020, region: 1, gdp: 105.4, treat: 1, city: "北京" },
      { id: 2, year: 2021, region: 2, gdp: 88.2, treat: 0, city: "武汉" },
      { id: 3, year: 2022, region: 3, gdp: 72.9, treat: 1, city: "成都" },
      { id: 4, year: 2022, region: 1, gdp: 112.1, treat: 0, city: "上海" },
    ],
    variableLabels: opts.variableLabels ?? {
      id: "实体编号",
      year: "年份",
      region: "所属区域",
      gdp: "地区生产总值",
      treat: "政策处理组",
      city: "城市名称",
    },
    valueLabels: opts.valueLabels ?? {
      region: { 1: "东部", 2: "中部", 3: "西部" },
    },
  }

  const script = `
import json, sys
import pandas as pd

out_path = sys.argv[1]
cfg = json.loads(sys.argv[2])
df = pd.DataFrame(cfg["rows"])
vlabels = {}
for col, mapping in cfg["valueLabels"].items():
    vlabels[col] = {int(k): str(v) for k, v in mapping.items()}
df.to_stata(
    out_path,
    write_index=False,
    version=118,
    data_label=cfg["dataLabel"],
    variable_labels=cfg["variableLabels"],
    value_labels=vlabels,
)
`
  await runPythonScript(script, [outPath, JSON.stringify(payload)])
  return outPath
}

export async function createDtaStata114GbkFixture(
  outPath: string,
  opts: Dta114GbkOptions = {},
): Promise<string> {
  ensureParentDir(outPath)
  const dataLabel = opts.dataLabel ?? "中国区域面板测试数据(GBK)"
  const varLabels = {
    id: opts.variableLabels?.id ?? "企业编号",
    region: opts.variableLabels?.region ?? "所属区域",
    city: opts.variableLabels?.city ?? "所在城市",
    gdp: opts.variableLabels?.gdp ?? "地区生产总值",
  }
  const valueLabels = (
    opts.valueLabels ?? [
      { value: 1, label: "东部" },
      { value: 2, label: "中部" },
      { value: 3, label: "西部" },
    ]
  )
    .slice()
    .sort((a, b) => a.value - b.value)

  const rows = opts.rows ?? [
    { id: 101, region: 1, city: "北京", gdp: 120.5 },
    { id: 102, region: 2, city: "武汉", gdp: 86.25 },
    { id: 103, region: 3, city: "成都", gdp: 74.75 },
  ]

  // Encode all Chinese/text fields in GB18030 via Python stdlib codecs
  const stringsToEncode = [
    dataLabel,
    varLabels.id,
    varLabels.region,
    varLabels.city,
    varLabels.gdp,
    ...rows.map((r) => r.city),
    ...valueLabels.map((v) => v.label),
  ]
  const encoded = await encodeStringsWithPython(stringsToEncode, "gb18030")
  let cursor = 0
  const dataLabelBytes = encoded[cursor++]!
  const varLabelBytes = [
    encoded[cursor++]!,
    encoded[cursor++]!,
    encoded[cursor++]!,
    encoded[cursor++]!,
  ]
  const cityRowBytes = rows.map(() => encoded[cursor++]!)
  const valLabelTextBytes = valueLabels.map(() => encoded[cursor++]!)

  const nvar = 4
  const nobs = rows.length
  const strWidth = 16

  // 1. Header (109 bytes)
  const header = Buffer.alloc(109, 0)
  header.writeUInt8(0x72, 0) // Stata 114
  header.writeUInt8(0x02, 1) // LOHI (little-endian)
  header.writeUInt8(0x01, 2) // filetype
  header.writeUInt8(0x00, 3) // unused
  header.writeInt16LE(nvar, 4)
  header.writeInt32LE(nobs, 6)
  writeFixedNulPadded(header, 10, 81, dataLabelBytes)
  writeFixedNulPadded(header, 91, 18, Buffer.from("01 Dec 2026 00:00", "ascii"))

  // 2. Descriptors
  // typlist: 253=long, 253=long, strWidth=str16, 255=double
  const typlist = Buffer.from([253, 253, strWidth, 255])

  const varNames = ["id", "region", "city", "gdp"]
  const varlist = Buffer.alloc(nvar * 33, 0)
  for (let i = 0; i < nvar; i++) {
    writeFixedNulPadded(varlist, i * 33, 33, Buffer.from(varNames[i]!, "ascii"))
  }

  const srtlist = Buffer.alloc((nvar + 1) * 2, 0)

  const formats = ["%9.0g", "%9.0g", `%${strWidth}s`, "%10.2f"]
  const fmtlist = Buffer.alloc(nvar * 49, 0)
  for (let i = 0; i < nvar; i++) {
    writeFixedNulPadded(fmtlist, i * 49, 49, Buffer.from(formats[i]!, "ascii"))
  }

  const lbllist = Buffer.alloc(nvar * 33, 0)
  writeFixedNulPadded(lbllist, 1 * 33, 33, Buffer.from("region_lbl", "ascii"))

  // 3. Variable labels (nvar * 81 bytes)
  const variableLabelsBuf = Buffer.alloc(nvar * 81, 0)
  for (let i = 0; i < nvar; i++) {
    writeFixedNulPadded(variableLabelsBuf, i * 81, 81, varLabelBytes[i]!)
  }

  // 4. Expansion fields terminator (5 zero bytes)
  const expansionTerminator = Buffer.alloc(5, 0)

  // 5. Data rows
  const rowStride = 4 + 4 + strWidth + 8
  const dataBuf = Buffer.alloc(nobs * rowStride, 0)
  for (let i = 0; i < nobs; i++) {
    const r = rows[i]!
    const off = i * rowStride
    dataBuf.writeInt32LE(r.id, off)
    dataBuf.writeInt32LE(r.region, off + 4)
    writeFixedNulPadded(dataBuf, off + 8, strWidth, cityRowBytes[i]!)
    dataBuf.writeDoubleLE(r.gdp, off + 8 + strWidth)
  }

  // 6. Value label table
  const nValLabels = valueLabels.length
  const txtChunks: Buffer[] = []
  const offsets: number[] = []
  let txtLen = 0
  for (let i = 0; i < nValLabels; i++) {
    offsets.push(txtLen)
    const entry = Buffer.concat([valLabelTextBytes[i]!, Buffer.from([0])])
    txtChunks.push(entry)
    txtLen += entry.length
  }
  const txtBuf = Buffer.concat(txtChunks)
  const tableLen = 4 + 4 + 4 * nValLabels + 4 * nValLabels + txtLen
  const valTableHeader = Buffer.alloc(4 + 33 + 3, 0)
  valTableHeader.writeInt32LE(tableLen, 0)
  writeFixedNulPadded(valTableHeader, 4, 33, Buffer.from("region_lbl", "ascii"))
  // padding [37..40] already 0

  const valTableBody = Buffer.alloc(tableLen, 0)
  valTableBody.writeInt32LE(nValLabels, 0)
  valTableBody.writeInt32LE(txtLen, 4)
  for (let i = 0; i < nValLabels; i++) {
    valTableBody.writeInt32LE(offsets[i]!, 8 + i * 4)
    valTableBody.writeInt32LE(valueLabels[i]!.value, 8 + 4 * nValLabels + i * 4)
  }
  txtBuf.copy(valTableBody, 8 + 8 * nValLabels)

  const full = Buffer.concat([
    header,
    typlist,
    varlist,
    srtlist,
    fmtlist,
    lbllist,
    variableLabelsBuf,
    expansionTerminator,
    dataBuf,
    valTableHeader,
    valTableBody,
  ])
  writeFileSync(outPath, full)
  return outPath
}

export async function createSavFixture(
  outPath: string,
  opts: SavFixtureOptions = {},
): Promise<string> {
  ensureParentDir(outPath)
  const rows = opts.rows ?? [
    { id: 1, region: 1, city: "Beijing", gdp: 105.5 },
    { id: 2, region: 2, city: "Wuhan", gdp: 88.0 },
    { id: 3, region: 3, city: "Chengdu", gdp: 74.25 },
  ]
  const variableLabels = opts.variableLabels ?? {
    id: "实体编号",
    region: "所属区域",
    city: "城市",
    gdp: "地区生产总值",
  }
  const valueLabels = opts.valueLabels ?? {
    1: "东部",
    2: "中部",
    3: "西部",
  }
  const fileLabel = opts.fileLabel ?? "Kausal SAV Fixture"

  // Try pyreadstat.write_sav first if installed (M1+)
  const tryPyreadstat = `
import json, sys
try:
    import pyreadstat
except ImportError:
    sys.exit(42)
import pandas as pd

out_path = sys.argv[1]
cfg = json.loads(sys.argv[2])
df = pd.DataFrame(cfg["rows"])
vlabels = {"region": {int(k): str(v) for k, v in cfg["valueLabels"].items()}}
pyreadstat.write_sav(
    df,
    out_path,
    file_label=cfg["fileLabel"],
    column_labels=cfg["variableLabels"],
    variable_value_labels=vlabels,
)
`
  const probe = await runCmd(
    [
      pyBin(),
      "-c",
      tryPyreadstat,
      outPath,
      JSON.stringify({ rows, variableLabels, valueLabels, fileLabel }),
    ],
    {
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
    },
  )
  if (probe.exitCode === 0) {
    return outPath
  }
  if (probe.exitCode !== 42) {
    throw new Error(`pyreadstat.write_sav failed unexpectedly: ${probe.stderr}`)
  }

  // Fallback: minimal valid uncompressed SPSS System File ($FL2) binary builder
  const chunks: Buffer[] = []

  // Record Type 1: File Header (176 bytes)
  const header = Buffer.alloc(176, 0)
  Buffer.from("$FL2", "ascii").copy(header, 0)
  writeFixedSpacePadded(
    header,
    4,
    60,
    Buffer.from("@(#) SPSS DATA FILE Kausal E2E Fixture", "ascii"),
  )
  header.writeInt32LE(2, 64) // layout_code (little-endian)
  header.writeInt32LE(4, 68) // nominal_case_size (4 x 8-byte slots: id, region, city, gdp)
  header.writeInt32LE(0, 72) // compression = 0 (uncompressed)
  header.writeInt32LE(0, 76) // weight_index = 0
  header.writeInt32LE(rows.length, 80) // ncases
  header.writeDoubleLE(100.0, 84) // bias
  writeFixedSpacePadded(header, 92, 9, Buffer.from("01 Dec 26", "ascii"))
  writeFixedSpacePadded(header, 101, 8, Buffer.from("00:00:00", "ascii"))
  writeFixedSpacePadded(header, 109, 64, Buffer.from(fileLabel, "utf8"))
  // [173..176] padding 0
  chunks.push(header)

  // Record Type 2: Variable Records
  const vars: Array<{
    name: string
    type: number
    fmt: number
    label: string
  }> = [
    { name: "ID", type: 0, fmt: 0x00050800, label: variableLabels.id ?? "ID" },
    {
      name: "REGION",
      type: 0,
      fmt: 0x00050800,
      label: variableLabels.region ?? "Region",
    },
    { name: "CITY", type: 8, fmt: 0x00010800, label: variableLabels.city ?? "City" },
    { name: "GDP", type: 0, fmt: 0x00050802, label: variableLabels.gdp ?? "GDP" },
  ]

  for (const v of vars) {
    const labelBytes = Buffer.from(v.label, "utf8")
    const paddedLabelLen = Math.ceil(labelBytes.length / 4) * 4
    const rec = Buffer.alloc(32 + 4 + paddedLabelLen, 0)
    rec.writeInt32LE(2, 0) // rec_type = 2
    rec.writeInt32LE(v.type, 4) // 0=numeric, >0=string width
    rec.writeInt32LE(1, 8) // has_var_label
    rec.writeInt32LE(0, 12) // n_missing_values
    rec.writeInt32LE(v.fmt, 16) // print format
    rec.writeInt32LE(v.fmt, 20) // write format
    writeFixedSpacePadded(rec, 24, 8, Buffer.from(v.name, "ascii"))
    rec.writeInt32LE(labelBytes.length, 32)
    if (paddedLabelLen > 0) {
      rec.fill(0x20, 36, 36 + paddedLabelLen)
      labelBytes.copy(rec, 36)
    }
    chunks.push(rec)
  }

  // Record Type 3 & 4: Value labels for REGION (1-based variable index = 2)
  const sortedValueEntries = Object.entries(valueLabels)
    .map(([k, v]) => [Number(k), v] as const)
    .sort((a, b) => a[0] - b[0])

  if (sortedValueEntries.length > 0) {
    const rec3Head = Buffer.alloc(8, 0)
    rec3Head.writeInt32LE(3, 0) // rec_type = 3
    rec3Head.writeInt32LE(sortedValueEntries.length, 4)
    chunks.push(rec3Head)

    for (const [numVal, textVal] of sortedValueEntries) {
      const txtBytes = Buffer.from(textVal, "utf8").subarray(0, 120)
      const lenByte = txtBytes.length
      const padLen = (8 - ((1 + lenByte) % 8)) % 8
      const entryBuf = Buffer.alloc(8 + 1 + lenByte + padLen, 0x20)
      entryBuf.writeDoubleLE(numVal, 0)
      entryBuf.writeUInt8(lenByte, 8)
      txtBytes.copy(entryBuf, 9)
      chunks.push(entryBuf)
    }

    const rec4 = Buffer.alloc(12, 0)
    rec4.writeInt32LE(4, 0) // rec_type = 4
    rec4.writeInt32LE(1, 4) // var_count
    rec4.writeInt32LE(2, 8) // 1-based slot index of REGION
    chunks.push(rec4)
  }

  // Record Type 7 subtype 3 (Machine Integer Info)
  const rec7Int = Buffer.alloc(16 + 8 * 4, 0)
  rec7Int.writeInt32LE(7, 0)
  rec7Int.writeInt32LE(3, 4)
  rec7Int.writeInt32LE(4, 8)
  rec7Int.writeInt32LE(8, 12)
  const intVals = [1, 0, 0, -1, 1, 1, 2, 65001] // IEEE754, uncompressed, LE, UTF-8
  for (let i = 0; i < intVals.length; i++) {
    rec7Int.writeInt32LE(intVals[i]!, 16 + i * 4)
  }
  chunks.push(rec7Int)

  // Record Type 7 subtype 4 (Machine Float Info)
  const rec7Float = Buffer.alloc(16 + 3 * 8, 0)
  rec7Float.writeInt32LE(7, 0)
  rec7Float.writeInt32LE(4, 4)
  rec7Float.writeInt32LE(8, 8)
  rec7Float.writeInt32LE(3, 12)
  rec7Float.writeDoubleLE(-Number.MAX_VALUE, 16) // sysmis
  rec7Float.writeDoubleLE(Number.MAX_VALUE, 24) // highest
  rec7Float.writeDoubleLE(-Number.MAX_VALUE, 32) // lowest
  chunks.push(rec7Float)

  // Record Type 7 subtype 20 (Character Encoding)
  const encBytes = Buffer.from("UTF-8", "ascii")
  const rec7Enc = Buffer.alloc(16 + encBytes.length, 0)
  rec7Enc.writeInt32LE(7, 0)
  rec7Enc.writeInt32LE(20, 4)
  rec7Enc.writeInt32LE(1, 8)
  rec7Enc.writeInt32LE(encBytes.length, 12)
  encBytes.copy(rec7Enc, 16)
  chunks.push(rec7Enc)

  // Record Type 999: Dictionary Termination
  const rec999 = Buffer.alloc(8, 0)
  rec999.writeInt32LE(999, 0)
  rec999.writeInt32LE(0, 4)
  chunks.push(rec999)

  // Uncompressed Data Rows (4 x 8-byte slots per row)
  for (const r of rows) {
    const rowBuf = Buffer.alloc(32, 0)
    rowBuf.writeDoubleLE(r.id, 0)
    rowBuf.writeDoubleLE(r.region, 8)
    writeFixedSpacePadded(rowBuf, 16, 8, Buffer.from(r.city, "utf8"))
    rowBuf.writeDoubleLE(r.gdp, 24)
    chunks.push(rowBuf)
  }

  writeFileSync(outPath, Buffer.concat(chunks))
  return outPath
}

export async function createParquetFixture(
  outPath: string,
  opts: ParquetFixtureOptions = {},
): Promise<string> {
  ensureParentDir(outPath)
  const payload = {
    rows: opts.rows ?? [
      {
        id: 1,
        year: 2020,
        region: "东部",
        treat: 1,
        gdp: 105.4,
        active: true,
        obs_date: "2020-12-31",
      },
      {
        id: 2,
        year: 2021,
        region: "中部",
        treat: 0,
        gdp: 88.2,
        active: true,
        obs_date: "2021-12-31",
      },
      {
        id: 3,
        year: 2022,
        region: "西部",
        treat: 1,
        gdp: 72.9,
        active: false,
        obs_date: "2022-12-31",
      },
    ],
    metadata: opts.metadata ?? { kausal_fixture: "parquet_v1" },
  }

  const script = `
import datetime, json, sys
import pyarrow as pa
import pyarrow.parquet as pq

out_path = sys.argv[1]
cfg = json.loads(sys.argv[2])
rows = cfg["rows"]
table = pa.table({
    "id": pa.array([r["id"] for r in rows], type=pa.int64()),
    "year": pa.array([r["year"] for r in rows], type=pa.int64()),
    "region": pa.array([r["region"] for r in rows], type=pa.string()),
    "treat": pa.array([r["treat"] for r in rows], type=pa.int64()),
    "gdp": pa.array([r["gdp"] for r in rows], type=pa.float64()),
    "active": pa.array([r["active"] for r in rows], type=pa.bool_()),
    "obs_date": pa.array([datetime.date.fromisoformat(r["obs_date"]) for r in rows], type=pa.date32()),
})
meta = {k.encode("utf-8"): v.encode("utf-8") for k, v in cfg["metadata"].items()}
table = table.replace_schema_metadata(meta)
pq.write_table(table, out_path)
`
  await runPythonScript(script, [outPath, JSON.stringify(payload)])
  return outPath
}

export async function createMultiSheetMergedXlsxFixture(
  outPath: string,
): Promise<string> {
  ensureParentDir(outPath)
  const script = `
import sys
import openpyxl

out_path = sys.argv[1]
wb = openpyxl.Workbook()
ws1 = wb.active
ws1.title = "主表"

# A1:D1 merged banner title
ws1["A1"] = "2020-2023 年上市公司面板汇总表"
ws1.merge_cells("A1:D1")

# A2:A3 vertically merged group header
ws1["A2"] = "样本分组"
ws1["B2"] = "证券代码"
ws1["C2"] = "年份"
ws1["D2"] = "营业收入"
ws1.merge_cells("A2:A3")

ws1["B3"] = "code"
ws1["C3"] = "year"
ws1["D3"] = "revenue"

rows = [
    ("对照组", "000001", 2020, 1234.5),
    ("对照组", "000002", 2021, 1456.8),
    ("处理组", "600519", 2022, 2980.1),
]
for idx, (grp, code, yr, rev) in enumerate(rows, start=4):
    ws1.cell(row=idx, column=1, value=grp)
    c_code = ws1.cell(row=idx, column=2, value=code)
    c_code.number_format = "@"
    c_code.data_type = "s"
    ws1.cell(row=idx, column=3, value=yr)
    ws1.cell(row=idx, column=4, value=rev)

ws1["A7"] = "注：证券代码保留前导零，样本仅供只读预览与表格解析测试。"
ws1.merge_cells("A7:D7")

ws2 = wb.create_sheet("附表_地区")
ws2.append(["region_code", "region_name", "gdp_2022"])
ws2.append(["01", "东部", 56000.0])
ws2.append(["02", "中部", 31000.0])
ws2.append(["03", "西部", 24000.0])

wb.save(out_path)
`
  await runPythonScript(script, [outPath])
  return outPath
}

export async function createLargePanelFixture(
  outPath: string,
  format: "csv" | "parquet" = "parquet",
  rows = 120_000,
): Promise<string> {
  ensureParentDir(outPath)
  const script = `
import sys
import numpy as np
import pyarrow as pa
import pyarrow.csv as pa_csv
import pyarrow.parquet as pq

out_path = sys.argv[1]
fmt = sys.argv[2]
n = int(sys.argv[3])

rng = np.random.default_rng(20261201)
n_firms = max(1, n // 10)
firm_id = (np.arange(n, dtype=np.int64) % n_firms) + 1
year = 2010 + (np.arange(n, dtype=np.int64) // n_firms)
treat = (firm_id % 2 == 0).astype(np.int64)
post = (year >= 2015).astype(np.int64)
x1 = rng.normal(0.0, 1.0, size=n)
x2 = rng.uniform(0.0, 10.0, size=n)
y = 1.5 * (treat * post) + 0.8 * x1 - 0.3 * x2 + rng.normal(0.0, 0.5, size=n)
industry = (firm_id % 12) + 1

table = pa.table({
    "firm_id": pa.array(firm_id),
    "year": pa.array(year),
    "treat": pa.array(treat),
    "post": pa.array(post),
    "industry": pa.array(industry),
    "x1": pa.array(x1),
    "x2": pa.array(x2),
    "y": pa.array(y),
})

if fmt == "parquet":
    pq.write_table(table, out_path)
elif fmt == "csv":
    pa_csv.write_csv(table, out_path)
else:
    raise ValueError(f"Unsupported format: {fmt}")
`
  await runPythonScript(script, [outPath, format, String(rows)])
  return outPath
}

export async function createDocxFixture(
  outPath: string,
  opts: DocxFixtureOptions = {},
): Promise<string> {
  ensureParentDir(outPath)
  const payload = {
    title: opts.title ?? "数字经济与区域碳排放实证研究参考文献",
    headings: opts.headings ?? ["1. 引言与制度背景", "2. 模型设定与核心变量"],
    bodyParagraphs: opts.bodyParagraphs ?? [
      "本文采用交错双重差分模型评估数字基础设施建设对城市碳排放强度的影响。",
      "核心解释变量为国家级大数据综合试验区设立虚拟变量 treat_post，控制城市与年份双向固定效应。",
    ],
    tableRows: opts.tableRows ?? [
      ["变量名", "含义", "来源"],
      ["co2_intensity", "碳排放强度（吨/万元）", "中国城市统计年鉴"],
      ["treat_post", "试点政策虚拟变量", "工信部批复文件"],
    ],
    injectText: opts.injectText ?? null,
  }

  const script = `
import json, sys
from docx import Document

out_path = sys.argv[1]
cfg = json.loads(sys.argv[2])
doc = Document()
doc.add_heading(cfg["title"], level=0)

for idx, h in enumerate(cfg["headings"]):
    doc.add_heading(h, level=1)
    if idx < len(cfg["bodyParagraphs"]):
        doc.add_paragraph(cfg["bodyParagraphs"][idx])

for extra_p in cfg["bodyParagraphs"][len(cfg["headings"]):]:
    doc.add_paragraph(extra_p)

rows = cfg.get("tableRows") or []
if rows:
    cols = max(len(r) for r in rows)
    tbl = doc.add_table(rows=len(rows), cols=cols)
    for r_i, row in enumerate(rows):
        for c_i, val in enumerate(row):
            tbl.cell(r_i, c_i).text = str(val)

if cfg.get("injectText"):
    doc.add_paragraph(str(cfg["injectText"]))

doc.save(out_path)
`
  await runPythonScript(script, [outPath, JSON.stringify(payload)])
  return outPath
}

function escapePdfLiteral(input: string): string {
  // Pure PDF-1.4 Type1 Helvetica expects printable ASCII; sanitize non-ASCII to '?' if encountered
  let out = ""
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i)
    if (code === 0x5c) out += "\\\\"
    else if (code === 0x28) out += "\\("
    else if (code === 0x29) out += "\\)"
    else if (code >= 0x20 && code <= 0x7e) out += input[i]
    else if (code === 0x0a || code === 0x0d || code === 0x09) out += " "
    else out += "?"
  }
  return out
}

function buildDeterministicPdf14(pages: PdfFixturePage[]): Buffer {
  const safePages = pages.length > 0 ? pages : [{ heading: "Empty", body: "" }]

  // Object allocation:
  // 1: Catalog
  // 2: Pages
  // 3: Font (/F1 Helvetica)
  // For page i (0..N-1): pageObj = 4 + i*2, contentObj = 5 + i*2
  const objects: string[] = []
  const pageIds: number[] = []
  for (let i = 0; i < safePages.length; i++) {
    pageIds.push(4 + i * 2)
  }

  objects.push("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n")
  objects.push(
    `2 0 obj\n<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageIds.length} >>\nendobj\n`,
  )
  objects.push(
    "3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
  )

  for (let i = 0; i < safePages.length; i++) {
    const p = safePages[i]!
    const pageObjId = 4 + i * 2
    const contentObjId = 5 + i * 2
    const bodyLines = p.body.split(/\r?\n/).filter((l) => l.length > 0)
    const streamOps = [
      "BT",
      "/F1 14 Tf",
      "72 740 Td",
      `(${escapePdfLiteral(p.heading)}) Tj`,
      "/F1 11 Tf",
      "0 -24 Td",
      ...bodyLines.flatMap((line) => [
        `(${escapePdfLiteral(line)}) Tj`,
        "0 -16 Td",
      ]),
      "ET",
    ].join("\n")

    const streamLen = Buffer.byteLength(streamOps, "latin1")
    objects.push(
      `${pageObjId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentObjId} 0 R >>\nendobj\n`,
    )
    objects.push(
      `${contentObjId} 0 obj\n<< /Length ${streamLen} >>\nstream\n${streamOps}\nendstream\nendobj\n`,
    )
  }

  const header = "%PDF-1.4\n%\xE2\xE3\xCF\xD3\n"
  const chunks: Buffer[] = [Buffer.from(header, "latin1")]
  const offsets: number[] = [0]
  let byteOffset = chunks[0]!.length

  for (const objStr of objects) {
    offsets.push(byteOffset)
    const buf = Buffer.from(objStr, "latin1")
    chunks.push(buf)
    byteOffset += buf.length
  }

  const xrefOffset = byteOffset
  const xrefLines = [`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`]
  for (let i = 1; i <= objects.length; i++) {
    xrefLines.push(`${String(offsets[i]!).padStart(10, "0")} 00000 n \n`)
  }
  const trailer = `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`
  chunks.push(Buffer.from(xrefLines.join("") + trailer, "latin1"))
  return Buffer.concat(chunks)
}

export async function createPdfFixture(
  outPath: string,
  pages: PdfFixturePage[],
  vectorPlot = false,
): Promise<string> {
  ensureParentDir(outPath)
  if (!vectorPlot) {
    const pdfBuf = buildDeterministicPdf14(pages)
    writeFileSync(outPath, pdfBuf)
    return outPath
  }

  const script = `
import json, sys
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib.backends.backend_pdf import PdfPages

out_path = sys.argv[1]
pages = json.loads(sys.argv[2])
if not pages:
    pages = [{"heading": "Vector Plot", "body": "Coefficient trajectory"}]

with PdfPages(out_path) as pdf:
    for idx, page in enumerate(pages):
        fig, ax = plt.subplots(figsize=(6, 4))
        xs = [-3, -2, -1, 0, 1, 2, 3]
        ys = [0.02, -0.01, 0.0, 0.25 + idx * 0.05, 0.42 + idx * 0.05, 0.48 + idx * 0.05, 0.51 + idx * 0.05]
        ax.plot(xs, ys, marker="o", linewidth=1.8)
        ax.axhline(0.0, linestyle="--", linewidth=0.9)
        ax.axvline(-1, linestyle=":", linewidth=0.9)
        ax.set_title(str(page.get("heading", "Vector Plot")))
        ax.set_xlabel(str(page.get("body", "Relative Period")))
        ax.set_ylabel("ATT Estimate")
        pdf.savefig(fig)
        plt.close(fig)
`
  await runPythonScript(script, [outPath, JSON.stringify(pages)])
  return outPath
}

export async function createCorruptFixture(
  outPath: string,
  kind: CorruptFixtureKind,
): Promise<string> {
  ensureParentDir(outPath)
  switch (kind) {
    case "truncated_dta": {
      const buf = Buffer.alloc(120, 0)
      buf.writeUInt8(0x72, 0)
      buf.writeUInt8(0x02, 1)
      buf.writeUInt8(0x01, 2)
      buf.writeInt16LE(5, 4) // claims 5 vars
      buf.writeInt32LE(100, 6) // claims 100 obs, but truncated at 120 bytes
      Buffer.from("truncated dta fixture", "ascii").copy(buf, 10)
      writeFileSync(outPath, buf)
      return outPath
    }
    case "truncated_sav": {
      const buf = Buffer.alloc(96, 0x20)
      Buffer.from("$FL2", "ascii").copy(buf, 0)
      buf.writeInt32LE(2, 64)
      buf.writeInt32LE(4, 68)
      buf.writeInt32LE(0, 72)
      buf.writeInt32LE(50, 80) // claims 50 cases, truncated mid-header
      writeFileSync(outPath, buf)
      return outPath
    }
    case "truncated_parquet": {
      const buf = Buffer.concat([
        Buffer.from("PAR1", "ascii"),
        Buffer.from([0x15, 0x04, 0x00, 0xff, 0xee, 0xdd, 0xcc, 0xbb]),
      ])
      writeFileSync(outPath, buf)
      return outPath
    }
    case "html_as_xlsx": {
      writeFileSync(
        outPath,
        "<!doctype html><html><body><table><tr><th>id</th><th>y</th></tr><tr><td>1</td><td>2.5</td></tr></table></body></html>\n",
        "utf8",
      )
      return outPath
    }
    case "mz_as_pdf": {
      const buf = Buffer.concat([
        Buffer.from("MZ\x90\x00\x03\x00\x00\x00", "latin1"),
        Buffer.from("This program cannot be run in DOS mode.\r\n", "ascii"),
      ])
      writeFileSync(outPath, buf)
      return outPath
    }
    case "bad_zip": {
      const buf = Buffer.concat([
        Buffer.from([0x50, 0x4b, 0x03, 0x04]),
        Buffer.from("CORRUPTED_ZIP_BODY_NO_CENTRAL_DIR", "ascii"),
      ])
      writeFileSync(outPath, buf)
      return outPath
    }
    case "truncated_docx": {
      const buf = Buffer.concat([
        Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00, 0x08, 0x00]),
        Buffer.from("[Content_Types].xml", "ascii"),
        Buffer.from([0xde, 0xad, 0xbe, 0xef]),
      ])
      writeFileSync(outPath, buf)
      return outPath
    }
  }
}

export function createSymlinkEscape(linkPath: string, targetPath: string): string {
  ensureParentDir(linkPath)
  if (existsSync(linkPath)) {
    rmSync(linkPath, { force: true })
  }
  symlinkSync(targetPath, linkPath)
  return linkPath
}

function readZipEntriesSync(zipBytes: Uint8Array | Buffer): Map<string, Buffer> {
  const buf = Buffer.isBuffer(zipBytes) ? zipBytes : Buffer.from(zipBytes)
  // Locate End of Central Directory (PK\x05\x06) scanning backwards from end
  let eocdOffset = -1
  const minOff = Math.max(0, buf.length - 65_557)
  for (let i = buf.length - 22; i >= minOff; i--) {
    if (
      buf[i] === 0x50 &&
      buf[i + 1] === 0x4b &&
      buf[i + 2] === 0x05 &&
      buf[i + 3] === 0x06
    ) {
      eocdOffset = i
      break
    }
  }
  if (eocdOffset < 0) {
    throw new Error("inspectDocxXml: invalid ZIP buffer (EOCD signature not found)")
  }
  const cdEntries = buf.readUInt16LE(eocdOffset + 10)
  const cdOffset = buf.readUInt32LE(eocdOffset + 16)

  const entries = new Map<string, Buffer>()
  let ptr = cdOffset
  for (let idx = 0; idx < cdEntries; idx++) {
    if (
      ptr + 46 > buf.length ||
      buf[ptr] !== 0x50 ||
      buf[ptr + 1] !== 0x4b ||
      buf[ptr + 2] !== 0x01 ||
      buf[ptr + 3] !== 0x02
    ) {
      throw new Error(`inspectDocxXml: corrupt Central Directory entry at offset ${ptr}`)
    }
    const method = buf.readUInt16LE(ptr + 10)
    const compressedSize = buf.readUInt32LE(ptr + 20)
    const nameLen = buf.readUInt16LE(ptr + 28)
    const extraLen = buf.readUInt16LE(ptr + 30)
    const commentLen = buf.readUInt16LE(ptr + 32)
    const localOffset = buf.readUInt32LE(ptr + 42)
    const name = buf.toString("utf8", ptr + 46, ptr + 46 + nameLen)
    ptr += 46 + nameLen + extraLen + commentLen

    if (name.endsWith("/")) continue
    if (
      localOffset + 30 > buf.length ||
      buf[localOffset] !== 0x50 ||
      buf[localOffset + 1] !== 0x4b ||
      buf[localOffset + 2] !== 0x03 ||
      buf[localOffset + 3] !== 0x04
    ) {
      throw new Error(`inspectDocxXml: corrupt Local File Header for ${name}`)
    }
    const localNameLen = buf.readUInt16LE(localOffset + 26)
    const localExtraLen = buf.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + localNameLen + localExtraLen
    const compressedSlice = buf.subarray(dataStart, dataStart + compressedSize)
    if (method === 0) {
      entries.set(name, Buffer.from(compressedSlice))
    } else if (method === 8) {
      entries.set(name, inflateRawSync(compressedSlice))
    } else {
      throw new Error(`inspectDocxXml: unsupported ZIP compression method ${method} for ${name}`)
    }
  }
  return entries
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&")
}

function extractTextRuns(xml: string): string {
  const parts: string[] = []
  const re = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g
  let m: RegExpExecArray | null
  while ((m = re.exec(xml)) !== null) {
    parts.push(decodeXmlEntities(m[1]!))
  }
  return parts.join("")
}

export function inspectDocxXml(docxBytes: Uint8Array | Buffer): DocxXmlInspection {
  const entries = readZipEntriesSync(docxBytes)
  const files = [...entries.keys()].sort()
  const documentXml = entries.get("word/document.xml")?.toString("utf8") ?? ""
  const stylesXml = entries.get("word/styles.xml")?.toString("utf8") ?? ""
  if (!documentXml) {
    throw new Error("inspectDocxXml: word/document.xml missing from DOCX archive")
  }

  const fontSet = new Set<string>()
  const combinedXml = `${documentXml}\n${stylesXml}`
  const fontRe = /w:(?:ascii|eastAsia|hAnsi|cs)="([^"]+)"/g
  let fm: RegExpExecArray | null
  while ((fm = fontRe.exec(combinedXml)) !== null) {
    fontSet.add(fm[1]!)
  }

  const tblBorderSet = new Set<string>()
  const tcBorderSet = new Set<string>()
  const lastRowTcBorderSet = new Set<string>()
  const nonLastRowTcBorderSet = new Set<string>()
  const borderElemRe = /<w:(top|bottom|left|right|insideH|insideV)\b([^>]*?)\/?\s*>/g
  const parseBorderBlock = (xmlBlock: string, targets: Set<string>[]) => {
    let bm: RegExpExecArray | null
    while ((bm = borderElemRe.exec(xmlBlock)) !== null) {
      const side = bm[1]!
      const attrs = bm[2]!
      const valMatch = /w:val="([^"]+)"/.exec(attrs)
      const val = valMatch ? valMatch[1]! : "unspecified"
      const entry = `${side}:${val}`
      for (const target of targets) target.add(entry)
    }
    borderElemRe.lastIndex = 0
  }

  const tblReForBorders = /<w:tbl\b[^>]*>([\s\S]*?)<\/w:tbl>/g
  let tbm: RegExpExecArray | null
  let tableCount = 0
  while ((tbm = tblReForBorders.exec(documentXml)) !== null) {
    tableCount++
    const tblXml = tbm[1]!
    const tblBordersRe = /<w:tblBorders\b[^>]*>([\s\S]*?)<\/w:tblBorders>/g
    let tlm: RegExpExecArray | null
    while ((tlm = tblBordersRe.exec(tblXml)) !== null) {
      parseBorderBlock(tlm[1]!, [tblBorderSet])
    }

    const rowXmls = [...tblXml.matchAll(/<w:tr\b[^>]*>([\s\S]*?)<\/w:tr>/g)].map((m) => m[1]!)
    rowXmls.forEach((rowXml, rowIdx) => {
      const isLastRow = rowIdx === rowXmls.length - 1
      const tcBordersRe = /<w:tcBorders\b[^>]*>([\s\S]*?)<\/w:tcBorders>/g
      let tcm: RegExpExecArray | null
      while ((tcm = tcBordersRe.exec(rowXml)) !== null) {
        parseBorderBlock(tcm[1]!, [
          tcBorderSet,
          isLastRow ? lastRowTcBorderSet : nonLastRowTcBorderSet,
        ])
      }
    })
  }

  const isActiveBorder = (entry: string, side: string): boolean =>
    entry.startsWith(`${side}:`) && !entry.endsWith(":none") && !entry.endsWith(":nil")

  const hasTableGrid = /w:tblStyle\s+w:val="Table\s*Grid"/i.test(documentXml)
  const tblBorders = [...tblBorderSet]
  const tcBorders = [...tcBorderSet]
  const borders = [...new Set([...tblBorders, ...tcBorders])].sort()

  const hasTop =
    tblBorders.some((b) => isActiveBorder(b, "top")) ||
    tcBorders.some((b) => isActiveBorder(b, "top"))
  const hasTblBottom = tblBorders.some((b) => isActiveBorder(b, "bottom"))
  const hasLastRowBottom = [...lastRowTcBorderSet].some((b) => isActiveBorder(b, "bottom"))
  const hasBottom = hasTblBottom || hasLastRowBottom
  const hasHeaderLine =
    tblBorders.some((b) => isActiveBorder(b, "insideH")) ||
    (hasTblBottom
      ? tcBorders.some((b) => isActiveBorder(b, "bottom"))
      : [...nonLastRowTcBorderSet].some((b) => isActiveBorder(b, "bottom")))
  const hasVerticalBorders =
    tblBorders.some(
      (b) =>
        isActiveBorder(b, "left") ||
        isActiveBorder(b, "right") ||
        isActiveBorder(b, "insideV"),
    ) ||
    tcBorders.some(
      (b) =>
        isActiveBorder(b, "left") ||
        isActiveBorder(b, "right") ||
        isActiveBorder(b, "insideV"),
    )
  const hasThreeLineBorders =
    tableCount > 0 && !hasTableGrid && hasTop && hasBottom && hasHeaderLine && !hasVerticalBorders

  const paragraphs: string[] = []
  const pRe = /<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g
  let pm: RegExpExecArray | null
  while ((pm = pRe.exec(documentXml)) !== null) {
    const txt = extractTextRuns(pm[1]!).trim()
    if (txt) paragraphs.push(txt)
  }

  const tables: string[][][] = []
  const tblRe = /<w:tbl\b[^>]*>([\s\S]*?)<\/w:tbl>/g
  let tm: RegExpExecArray | null
  while ((tm = tblRe.exec(documentXml)) !== null) {
    const rows: string[][] = []
    const trRe = /<w:tr\b[^>]*>([\s\S]*?)<\/w:tr>/g
    let trm: RegExpExecArray | null
    while ((trm = trRe.exec(tm[1]!)) !== null) {
      const cells: string[] = []
      const tcRe = /<w:tc\b[^>]*>([\s\S]*?)<\/w:tc>/g
      let tcm: RegExpExecArray | null
      while ((tcm = tcRe.exec(trm[1]!)) !== null) {
        const cellParaTexts: string[] = []
        const cpRe = /<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g
        let cpm: RegExpExecArray | null
        while ((cpm = cpRe.exec(tcm[1]!)) !== null) {
          const t = extractTextRuns(cpm[1]!)
          if (t) cellParaTexts.push(t)
        }
        cells.push(cellParaTexts.join("\n"))
      }
      rows.push(cells)
    }
    tables.push(rows)
  }

  return {
    files,
    documentXml,
    stylesXml,
    fonts: [...fontSet].sort(),
    borders,
    hasTableGrid,
    hasThreeLineBorders,
    paragraphs,
    tables,
  }
}

export function extractOmmlFromClipboardHtml(html: string): ClipboardOmmlInspection {
  const ommlBlocks: string[] = []
  const paraRe = /<m:oMathPara\b[\s\S]*?<\/m:oMathPara>/gi
  const inlineRe = /<m:oMath\b[\s\S]*?<\/m:oMath>/gi

  const paraMatches = html.match(paraRe) ?? []
  for (const blk of paraMatches) ommlBlocks.push(blk)
  const stripped = html.replace(paraRe, "")
  const inlineMatches = stripped.match(inlineRe) ?? []
  for (const blk of inlineMatches) ommlBlocks.push(blk)

  const mathTextNodes: string[] = []
  const mtRe = /<m:t\b[^>]*>([\s\S]*?)<\/m:t>/gi
  for (const blk of ommlBlocks) {
    let m: RegExpExecArray | null
    while ((m = mtRe.exec(blk)) !== null) {
      mathTextNodes.push(decodeXmlEntities(m[1]!))
    }
    mtRe.lastIndex = 0
  }

  const hasScriptOrHandler = /<script\b|\bon[a-z]+\s*=|javascript:/i.test(html)
  const tablesHtml = html.match(/<table\b[\s\S]*?<\/table>/gi) ?? []
  const tablesJoined = tablesHtml.join("\n")

  const isCssBorderActive = (rawVal: string): boolean => {
    const v = rawVal.trim().toLowerCase()
    if (!v || v === "none" || v === "hidden") return false
    if (/^0(?:px|pt|em|rem|%)?(?:\s|$)/.test(v)) return false
    if (/\bnone\b/.test(v)) return false
    return true
  }

  const declBlocks: string[] = []
  const styleAttrRe = /\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/gi
  let sm: RegExpExecArray | null
  while ((sm = styleAttrRe.exec(tablesJoined)) !== null) {
    declBlocks.push(sm[1] ?? sm[2] ?? "")
  }
  const styleTagRe = /<style\b[^>]*>([\s\S]*?)<\/style>/gi
  let stTag: RegExpExecArray | null
  while ((stTag = styleTagRe.exec(tablesJoined)) !== null) {
    const ruleRe = /\{([^}]*)\}/g
    let rm: RegExpExecArray | null
    while ((rm = ruleRe.exec(stTag[1]!)) !== null) {
      declBlocks.push(rm[1]!)
    }
  }

  let hasTop = false
  let hasBottom = false
  let hasLeftOrRight = /<table\b[^>]*\bborder\s*=\s*["']?(?!0\b)\d+/i.test(tablesJoined)

  for (const block of declBlocks) {
    let topState: boolean | null = null
    let bottomState: boolean | null = null
    let leftState: boolean | null = null
    let rightState: boolean | null = null

    for (const decl of block.split(";")) {
      const colonIdx = decl.indexOf(":")
      if (colonIdx < 0) continue
      const prop = decl.slice(0, colonIdx).trim().toLowerCase()
      const val = decl.slice(colonIdx + 1).trim()
      if (!prop || !val) continue

      const active = isCssBorderActive(val)
      if (prop === "border") {
        topState = active
        bottomState = active
        leftState = active
        rightState = active
      } else if (prop === "border-top") {
        topState = active
      } else if (prop === "border-bottom") {
        bottomState = active
      } else if (prop === "border-left") {
        leftState = active
      } else if (prop === "border-right") {
        rightState = active
      } else if (prop === "border-block") {
        topState = active
        bottomState = active
      } else if (prop === "border-inline") {
        leftState = active
        rightState = active
      }
    }

    if (topState === true) hasTop = true
    if (bottomState === true) hasBottom = true
    if (leftState === true || rightState === true) hasLeftOrRight = true
  }

  const hasThreeLineTableStyle =
    !hasScriptOrHandler &&
    tablesHtml.length > 0 &&
    hasTop &&
    hasBottom &&
    !hasLeftOrRight

  return {
    hasOmml: ommlBlocks.length > 0,
    ommlBlocks,
    mathTextNodes,
    tablesHtml,
    hasThreeLineTableStyle,
  }
}
