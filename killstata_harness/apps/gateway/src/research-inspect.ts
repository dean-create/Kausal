// 受管只读探查工具（research_inspect）：列出输入/技能、读取数据体检、采样前几行、多表合并键检查、读取冻结内置技能。
// 绝不执行自由代码、绝不修改数据或估计模型；在 Plan 与 Default 模式均可用。
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readdirSync, readSync } from "node:fs"
import path from "node:path"
import type { DataProfileSection } from "../../../packages/contract/src"
import type { DataProfileManager } from "./data-profile"
import { readState, unconfirmed } from "./inputs-read"
import type { ExecResult } from "./repro"
import type { WorkspacePaths } from "./workspaces"

export const MAX_INSPECT_OUTPUT_BYTES = 32 * 1024
export const MAX_INSPECT_SKILL_FILE_BYTES = 64 * 1024
export const MAX_INSPECT_SKILL_TEXT_CHARS = 24_000
export const MAX_INSPECT_SAMPLE_ROWS = 20
export const MAX_INSPECT_COLUMNS = 20
export const MAX_INSPECT_MERGE_KEYS = 4
export const MAX_INSPECT_ID_COLUMNS = 6
const PROFILE_WAIT_MS = 15_000
const PROFILE_POLL_MS = 100
const PYTHON_TIMEOUT_MS = 30_000
const SECTIONS: DataProfileSection[] = ["columns", "keyCandidates", "timeCoverage", "suspicions"]
const SKILL_NAME = /^[A-Za-z0-9_-]+$/

export type ResearchInspectErrorCode =
  | "inspect_invalid"
  | "inspect_missing"
  | "inspect_unconfirmed"
  | "inspect_unavailable"
  | "inspect_timeout"
  | "inspect_cancelled"
  | "inspect_limit"

export class ResearchInspectError extends Error {
  constructor(readonly code: ResearchInspectErrorCode, message?: string) {
    super(
      message ??
        ({
          inspect_invalid: "只读数据探查请求参数无效。",
          inspect_missing: "请求的输入文件或技能不存在。",
          inspect_unconfirmed: "Excel 读取方式尚未由用户确认，请先等用户在界面确认读取方式。",
          inspect_unavailable: "只读数据探查当前不可用。",
          inspect_timeout: "只读数据探查超时，请缩小范围或重试。",
          inspect_cancelled: "只读数据探查请求已停止或不再处于当前回合。",
          inspect_limit: "只读数据探查结果超过限制。",
        })[code],
    )
  }
}

export type InspectPythonRunner = (args: string[], timeoutMs: number) => Promise<ExecResult>
export type ResearchInspectToolContext = {
  threadId: string
  turnId: string
  isCurrent(): boolean
}
export type ResearchInspectToolHandler = (
  raw: unknown,
  context: ResearchInspectToolContext,
  runPython: InspectPythonRunner,
) => Promise<unknown>

export type ResearchInspectRequest =
  | { action: "files" }
  | { action: "profile"; inputName: string; columns?: string[]; sections?: DataProfileSection[] }
  | { action: "sample"; inputName: string; rows?: number; columns?: string[] }
  | { action: "merge_check"; leftInput: string; rightInput: string; leftOn: string[]; rightOn: string[] }
  | { action: "collinearity"; inputName: string; columns: string[] }
  | { action: "missing_audit"; inputName: string; columns?: string[]; idColumns?: string[] }
  | {
      action: "panel_coverage"
      inputName: string
      entityColumn: string
      timeColumn: string
      groupColumn?: string
      treatmentColumn?: string
    }
  | { action: "skill"; skillName: string }

export const inspectToolSpec = {
  name: "research_inspect",
  description:
    "只读数据与内置技能探查工具（无需命令行；Plan 和 Default 模式均可用）。action：files（列出输入文件及 Excel 读取确认状态、可用内置 skill）、profile（获取数据体检结构/主键/时间覆盖/异常提示）、sample（预览前 rows<=20 行）、merge_check（多表合并键重叠与 1:1/1:m/m:m 诊断）、collinearity（2..20 个数值列的无缺失交集相关阵、秩/条件数、VIF 与 SVD 零空间精确线性恒等式，不返回回归斜率/t/p）、missing_audit（逐列缺失数、联合完整行数与前 20 条缺失行号及标识列）、panel_coverage（面板实体/时间覆盖、平衡性、分组分布与 0/1 处理队列/退回诊断）、skill（读取只读内置技能 SKILL.md）。",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["action"],
    properties: {
      action: {
        type: "string",
        enum: ["files", "profile", "sample", "merge_check", "collinearity", "missing_audit", "panel_coverage", "skill"],
      },
      inputName: { type: "string", minLength: 1, maxLength: 200 },
      columns: { type: "array", maxItems: MAX_INSPECT_COLUMNS, items: { type: "string", minLength: 1, maxLength: 200 } },
      idColumns: {
        type: "array",
        minItems: 1,
        maxItems: MAX_INSPECT_ID_COLUMNS,
        items: { type: "string", minLength: 1, maxLength: 200 },
      },
      sections: { type: "array", maxItems: 4, items: { type: "string", enum: SECTIONS } },
      rows: { type: "integer", minimum: 1, maximum: MAX_INSPECT_SAMPLE_ROWS },
      leftInput: { type: "string", minLength: 1, maxLength: 200 },
      rightInput: { type: "string", minLength: 1, maxLength: 200 },
      leftOn: { type: "array", minItems: 1, maxItems: MAX_INSPECT_MERGE_KEYS, items: { type: "string", minLength: 1, maxLength: 200 } },
      rightOn: { type: "array", minItems: 1, maxItems: MAX_INSPECT_MERGE_KEYS, items: { type: "string", minLength: 1, maxLength: 200 } },
      entityColumn: { type: "string", minLength: 1, maxLength: 200 },
      timeColumn: { type: "string", minLength: 1, maxLength: 200 },
      groupColumn: { type: "string", minLength: 1, maxLength: 200 },
      treatmentColumn: { type: "string", minLength: 1, maxLength: 200 },
      skillName: { type: "string", pattern: SKILL_NAME.source, maxLength: 80 },
    },
  },
}

const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v)
const invalid = (msg?: string): never => { throw new ResearchInspectError("inspect_invalid", msg) }

function checkFields(v: Record<string, any>, required: string[], optional: string[] = []) {
  for (const key of required) if (!Object.hasOwn(v, key)) invalid()
  for (const key of Object.keys(v)) if (!required.includes(key) && !optional.includes(key)) invalid(`不支持的参数：${key}`)
}

function validInputName(raw: unknown): string {
  if (typeof raw !== "string" || !raw || raw !== raw.trim() || raw.startsWith(".") || raw.length > 200 || /[\\/\x00-\x1f\x7f]/.test(raw)) {
    invalid("输入文件名无效。")
  }
  return raw
}

function validColumnName(raw: unknown, label: string): string {
  if (typeof raw !== "string" || !raw || raw.includes("\0") || Buffer.byteLength(raw) > 256) {
    invalid(`${label} 必须是有效列名。`)
  }
  return raw
}

function validStringList(raw: unknown, min: number, max: number, label: string): string[] {
  if (!Array.isArray(raw) || raw.length < min || raw.length > max) invalid(`${label} 数量无效。`)
  const out = raw.map((item) => validColumnName(item, label))
  if (new Set(out).size !== out.length) invalid(`${label} 不能包含重复列名。`)
  return out
}

export function parseInspectRequest(raw: unknown): ResearchInspectRequest {
  if (!isObj(raw) || typeof raw.action !== "string") invalid()
  switch (raw.action) {
    case "files":
      checkFields(raw, ["action"])
      return { action: "files" }
    case "profile": {
      checkFields(raw, ["action", "inputName"], ["columns", "sections"])
      const inputName = validInputName(raw.inputName)
      const columns = Object.hasOwn(raw, "columns") ? validStringList(raw.columns, 1, MAX_INSPECT_COLUMNS, "columns") : undefined
      let sections: DataProfileSection[] | undefined
      if (Object.hasOwn(raw, "sections")) {
        if (!Array.isArray(raw.sections) || !raw.sections.length || raw.sections.length > 4) invalid("sections 无效。")
        if (raw.sections.some((s) => typeof s !== "string" || !SECTIONS.includes(s as DataProfileSection))) invalid("sections 无效。")
        if (new Set(raw.sections).size !== raw.sections.length) invalid("sections 不能重复。")
        sections = [...(raw.sections as DataProfileSection[])]
      }
      return { action: "profile", inputName, ...(columns ? { columns } : {}), ...(sections ? { sections } : {}) }
    }
    case "sample": {
      checkFields(raw, ["action", "inputName"], ["rows", "columns"])
      const inputName = validInputName(raw.inputName)
      let rows: number | undefined
      if (Object.hasOwn(raw, "rows")) {
        if (typeof raw.rows !== "number" || !Number.isSafeInteger(raw.rows) || raw.rows < 1 || raw.rows > MAX_INSPECT_SAMPLE_ROWS) invalid("rows 必须是 1 到 20 的整数。")
        rows = raw.rows
      }
      const columns = Object.hasOwn(raw, "columns") ? validStringList(raw.columns, 1, MAX_INSPECT_COLUMNS, "columns") : undefined
      return { action: "sample", inputName, ...(rows !== undefined ? { rows } : {}), ...(columns ? { columns } : {}) }
    }
    case "merge_check": {
      checkFields(raw, ["action", "leftInput", "rightInput", "leftOn", "rightOn"])
      const leftInput = validInputName(raw.leftInput)
      const rightInput = validInputName(raw.rightInput)
      const leftOn = validStringList(raw.leftOn, 1, MAX_INSPECT_MERGE_KEYS, "leftOn")
      const rightOn = validStringList(raw.rightOn, 1, MAX_INSPECT_MERGE_KEYS, "rightOn")
      if (leftOn.length !== rightOn.length) invalid("leftOn 与 rightOn 长度必须相同。")
      return { action: "merge_check", leftInput, rightInput, leftOn, rightOn }
    }
    case "collinearity": {
      checkFields(raw, ["action", "inputName", "columns"])
      const inputName = validInputName(raw.inputName)
      const columns = validStringList(raw.columns, 2, MAX_INSPECT_COLUMNS, "columns")
      return { action: "collinearity", inputName, columns }
    }
    case "missing_audit": {
      checkFields(raw, ["action", "inputName"], ["columns", "idColumns"])
      const inputName = validInputName(raw.inputName)
      const columns = Object.hasOwn(raw, "columns") ? validStringList(raw.columns, 1, MAX_INSPECT_COLUMNS, "columns") : undefined
      const idColumns = Object.hasOwn(raw, "idColumns") ? validStringList(raw.idColumns, 1, MAX_INSPECT_ID_COLUMNS, "idColumns") : undefined
      return {
        action: "missing_audit",
        inputName,
        ...(columns ? { columns } : {}),
        ...(idColumns ? { idColumns } : {}),
      }
    }
    case "panel_coverage": {
      checkFields(raw, ["action", "inputName", "entityColumn", "timeColumn"], ["groupColumn", "treatmentColumn"])
      const inputName = validInputName(raw.inputName)
      const entityColumn = validColumnName(raw.entityColumn, "entityColumn")
      const timeColumn = validColumnName(raw.timeColumn, "timeColumn")
      if (entityColumn === timeColumn) invalid("entityColumn 与 timeColumn 不能相同。")
      const groupColumn = Object.hasOwn(raw, "groupColumn") ? validColumnName(raw.groupColumn, "groupColumn") : undefined
      const treatmentColumn = Object.hasOwn(raw, "treatmentColumn") ? validColumnName(raw.treatmentColumn, "treatmentColumn") : undefined
      return {
        action: "panel_coverage",
        inputName,
        entityColumn,
        timeColumn,
        ...(groupColumn !== undefined ? { groupColumn } : {}),
        ...(treatmentColumn !== undefined ? { treatmentColumn } : {}),
      }
    }
    case "skill": {
      checkFields(raw, ["action", "skillName"])
      if (typeof raw.skillName !== "string" || !SKILL_NAME.test(raw.skillName) || raw.skillName.length > 80) invalid("skillName 无效。")
      return { action: "skill", skillName: raw.skillName }
    }
    default:
      invalid(`不支持的探查操作：${raw.action}`)
  }
}

function checkDirectory(directory: string) {
  const stat = lstatSync(directory)
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new ResearchInspectError("inspect_unavailable")
}

function checkDirectoryWithin(base: string, target: string) {
  checkDirectory(base)
  const rel = path.relative(base, target)
  if (!rel || rel === ".") return
  if (path.isAbsolute(rel) || rel.split(path.sep).some((s) => s === "..")) throw new ResearchInspectError("inspect_unavailable")
  let current = base
  for (const segment of rel.split(path.sep).filter(Boolean)) {
    current = path.join(current, segment)
    checkDirectory(current)
  }
}

function resolveRegularInput(w: WorkspacePaths, name: string): string {
  checkDirectory(w.root)
  checkDirectory(w.inputs)
  const file = path.join(w.inputs, name)
  if (!existsSync(file)) throw new ResearchInspectError("inspect_missing", `输入文件不存在：${name}`)
  const st = lstatSync(file)
  if (!st.isFile() || st.isSymbolicLink()) throw new ResearchInspectError("inspect_invalid", `输入文件不是普通文件：${name}`)
  if (unconfirmed(w, [name]).length > 0) throw new ResearchInspectError("inspect_unconfirmed", `${name} 的 Excel 读取方式尚未由用户确认，请先等用户在界面确认读取方式。`)
  return file
}

function listAvailableSkills(w: WorkspacePaths): string[] {
  const skillsDir = path.join(w.codexHome, "skills")
  if (!existsSync(skillsDir)) return []
  try {
    checkDirectoryWithin(w.codexHome, skillsDir)
    return readdirSync(skillsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink() && SKILL_NAME.test(entry.name))
      .filter((entry) => {
        const md = path.join(skillsDir, entry.name, "SKILL.md")
        try {
          const st = lstatSync(md)
          return st.isFile() && !st.isSymbolicLink()
        } catch {
          return false
        }
      })
      .map((entry) => entry.name)
      .sort()
  } catch {
    return []
  }
}

function parsePythonResult(run: ExecResult, expectedSchema: string) {
  if (run.timedOut) throw new ResearchInspectError("inspect_timeout")
  let parsed: any = null
  try {
    const trimmed = run.stdout.trim()
    if (trimmed) parsed = JSON.parse(trimmed)
  } catch {}
  if (run.exitCode !== 0) {
    if (parsed && typeof parsed.message === "string") {
      const code = parsed.error === "READ_SPEC_REQUIRED" ? "inspect_unconfirmed" : "inspect_invalid"
      throw new ResearchInspectError(code, parsed.message)
    }
    throw new ResearchInspectError("inspect_unavailable", "只读探查执行失败，请确认文件格式或读取设定。")
  }
  if (!parsed || typeof parsed !== "object" || parsed.schema !== expectedSchema || parsed.version !== 1) {
    throw new ResearchInspectError("inspect_unavailable", "只读探查返回格式无效。")
  }
  if (Buffer.byteLength(JSON.stringify(parsed)) > MAX_INSPECT_OUTPUT_BYTES) {
    throw new ResearchInspectError("inspect_limit", "样例或诊断结果超出输出大小上限，请减少 columns 或 rows。")
  }
  return parsed
}

export class ResearchInspectService {
  constructor(
    private readonly workspaceId: string,
    private readonly w: WorkspacePaths,
    private readonly profiles: DataProfileManager,
    private readonly profileExec: (file: string, output: string) => Promise<ExecResult>,
  ) {}

  async forModel(raw: unknown, context: ResearchInspectToolContext, runPython: InspectPythonRunner): Promise<unknown> {
    const check = () => {
      if (!context || typeof context.isCurrent !== "function" || context.isCurrent() !== true) {
        throw new ResearchInspectError("inspect_cancelled")
      }
    }
    check()
    const request = parseInspectRequest(raw)

    switch (request.action) {
      case "files": {
        checkDirectory(this.w.root)
        checkDirectory(this.w.inputs)
        const inputs = readdirSync(this.w.inputs, { withFileTypes: true })
          .filter((entry) => !entry.name.startsWith(".") && entry.isFile() && !entry.isSymbolicLink())
          .map((entry) => {
            const st = lstatSync(path.join(this.w.inputs, entry.name))
            const read = readState(this.w, entry.name)
            return { name: entry.name, bytes: st.size, ...(read ? { read } : {}) }
          })
          .sort((a, b) => a.name.localeCompare(b.name))
        return { schema: "killstata_inspect_files", version: 1, inputs, skills: listAvailableSkills(this.w) }
      }

      case "profile": {
        resolveRegularInput(this.w, request.inputName)
        const query = new URLSearchParams()
        for (const col of request.columns ?? []) query.append("column", col)
        for (const sec of request.sections ?? []) query.append("section", sec)
        const deadline = Date.now() + PROFILE_WAIT_MS
        let res = await this.profiles.get(this.workspaceId, this.w, request.inputName, query, this.profileExec)
        check()
        while (res.status === "pending") {
          if (Date.now() >= deadline) throw new ResearchInspectError("inspect_timeout", "数据体检尚未在限时内完成，请稍后重试。")
          await Bun.sleep(PROFILE_POLL_MS)
          check()
          const pollQuery = new URLSearchParams(query)
          pollQuery.set("jobId", res.jobId)
          res = await this.profiles.get(this.workspaceId, this.w, request.inputName, pollQuery, this.profileExec)
          check()
        }
        if (res.status === "failed") {
          throw new ResearchInspectError("inspect_unavailable", res.message)
        }
        const profile = structuredClone(res.profile)
        let omittedBySize = 0
        while (
          Buffer.byteLength(JSON.stringify({ schema: "killstata_inspect_profile", version: 1, inputName: request.inputName, binding: res.binding, profile, omittedColumnsByBudget: omittedBySize })) >
          MAX_INSPECT_OUTPUT_BYTES
        ) {
          if (profile.columns?.length) {
            profile.columns.pop()
            omittedBySize++
          } else if (profile.suspicions?.length) {
            profile.suspicions.pop()
          } else if (profile.keyCandidates?.length) {
            profile.keyCandidates.pop()
          } else if (profile.timeCoverage?.length) {
            profile.timeCoverage.pop()
          } else {
            throw new ResearchInspectError("inspect_limit", "数据体检结果超过输出大小限制，请通过 columns 参数分批查询。")
          }
        }
        return {
          schema: "killstata_inspect_profile",
          version: 1,
          inputName: request.inputName,
          binding: res.binding,
          profile,
          ...(omittedBySize ? { omittedColumnsByBudget: omittedBySize } : {}),
        }
      }

      case "sample": {
        const inputPath = resolveRegularInput(this.w, request.inputName)
        const args = ["sample", "--input", inputPath, "--rows", String(request.rows ?? 10)]
        if (request.columns) args.push("--columns", JSON.stringify(request.columns))
        const run = await runPython(args, PYTHON_TIMEOUT_MS)
        check()
        return parsePythonResult(run, "killstata_inspect_sample")
      }

      case "merge_check": {
        const leftPath = resolveRegularInput(this.w, request.leftInput)
        const rightPath = resolveRegularInput(this.w, request.rightInput)
        const args = [
          "merge-check",
          "--left",
          leftPath,
          "--right",
          rightPath,
          "--left-on",
          JSON.stringify(request.leftOn),
          "--right-on",
          JSON.stringify(request.rightOn),
        ]
        const run = await runPython(args, PYTHON_TIMEOUT_MS)
        check()
        return parsePythonResult(run, "killstata_inspect_merge_check")
      }

      case "collinearity": {
        const inputPath = resolveRegularInput(this.w, request.inputName)
        const args = ["collinearity", "--input", inputPath, "--columns", JSON.stringify(request.columns)]
        const run = await runPython(args, PYTHON_TIMEOUT_MS)
        check()
        return parsePythonResult(run, "killstata_inspect_collinearity")
      }

      case "missing_audit": {
        const inputPath = resolveRegularInput(this.w, request.inputName)
        const args = ["missing-audit", "--input", inputPath]
        if (request.columns) args.push("--columns", JSON.stringify(request.columns))
        if (request.idColumns) args.push("--id-columns", JSON.stringify(request.idColumns))
        const run = await runPython(args, PYTHON_TIMEOUT_MS)
        check()
        return parsePythonResult(run, "killstata_inspect_missing_audit")
      }

      case "panel_coverage": {
        const inputPath = resolveRegularInput(this.w, request.inputName)
        const args = [
          "panel-coverage",
          "--input",
          inputPath,
          "--entity-column",
          request.entityColumn,
          "--time-column",
          request.timeColumn,
        ]
        if (request.groupColumn !== undefined) args.push("--group-column", request.groupColumn)
        if (request.treatmentColumn !== undefined) args.push("--treatment-column", request.treatmentColumn)
        const run = await runPython(args, PYTHON_TIMEOUT_MS)
        check()
        return parsePythonResult(run, "killstata_inspect_panel_coverage")
      }

      case "skill": {
        const skillsDir = path.join(this.w.codexHome, "skills")
        let hasSkillsDir = false
        try {
          lstatSync(skillsDir)
          hasSkillsDir = true
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
        }
        if (hasSkillsDir) checkDirectoryWithin(this.w.codexHome, skillsDir)
        const skillDir = path.join(skillsDir, request.skillName)
        const skillFile = path.join(skillDir, "SKILL.md")
        if (!existsSync(skillFile)) throw new ResearchInspectError("inspect_missing", `内置技能不存在：${request.skillName}`)
        checkDirectoryWithin(this.w.codexHome, skillDir)
        const st = lstatSync(skillFile)
        if (!st.isFile() || st.isSymbolicLink()) throw new ResearchInspectError("inspect_invalid")
        if (st.size > MAX_INSPECT_SKILL_FILE_BYTES) throw new ResearchInspectError("inspect_limit")
        const fd = openSync(skillFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
        let text: string
        try {
          const buf = Buffer.alloc(st.size)
          let len = 0, n: number
          while (len < buf.length && (n = readSync(fd, buf, len, buf.length - len, len)) > 0) len += n
          if (len !== st.size || fstatSync(fd).size !== st.size) throw new ResearchInspectError("inspect_unavailable")
          text = new TextDecoder("utf-8", { fatal: true }).decode(buf.subarray(0, len))
        } finally {
          closeSync(fd)
        }
        const chars = Array.from(text)
        const truncated = chars.length > MAX_INSPECT_SKILL_TEXT_CHARS
        return {
          schema: "killstata_inspect_skill",
          version: 1,
          skillName: request.skillName,
          truncated,
          content: truncated ? chars.slice(0, MAX_INSPECT_SKILL_TEXT_CHARS).join("") : text,
        }
      }
    }
  }
}
