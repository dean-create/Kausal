// 全局“期刊排版偏好”：用户在设置中选择的默认学术表体例，持久化至数据根目录（0o600），
// 供每轮对话三线表提示词、research_report 默认 preset 及前端手动导出面板统一读取。
import { randomBytes } from "node:crypto"
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import path from "node:path"
import { REPORT_PRESETS, type ReportPreset } from "../../../packages/contract/src"
import { paths } from "./config"

export type StoredTypography = {
  preset: ReportPreset
  uncertainty: "se" | "t" | "ci"
  precision: number
  stars: boolean
}

export const DEFAULT_TYPOGRAPHY: StoredTypography = {
  preset: "default",
  uncertainty: "se",
  precision: 3,
  stars: true,
}

export class TypographyValidationError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message)
  }
}

const VALID_PRESETS = new Set<string>(REPORT_PRESETS)
const VALID_UNCERTAINTIES = new Set<string>(["se", "t", "ci"])

const PRESET_LABELS: Record<ReportPreset, string> = {
  default: "通用学术三线表",
  ej_zh: "《经济研究》",
  glsj_zh: "《管理世界》",
  aer: "AER",
  qje: "QJE",
  jpe: "JPE",
}

const UNCERTAINTY_LABELS: Record<StoredTypography["uncertainty"], string> = {
  se: "标准误（SE）",
  t: "t 统计量",
  ci: "95% 置信区间（CI）",
}

export const typographyFile = () => path.join(paths.data, "typography.json")

export function validateTypography(raw: unknown): StoredTypography {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new TypographyValidationError("期刊排版配置格式无效")
  }
  const o = raw as Record<string, unknown>
  if (typeof o.preset !== "string" || !VALID_PRESETS.has(o.preset)) {
    throw new TypographyValidationError("期刊体例预设无效")
  }
  if (typeof o.uncertainty !== "string" || !VALID_UNCERTAINTIES.has(o.uncertainty)) {
    throw new TypographyValidationError("括号内统计量只能是 se、t 或 ci")
  }
  if (typeof o.precision !== "number" || !Number.isInteger(o.precision) || o.precision < 0 || o.precision > 12) {
    throw new TypographyValidationError("小数位数必须是 0 到 12 之间的整数")
  }
  if (typeof o.stars !== "boolean") {
    throw new TypographyValidationError("显著性星号开关必须是布尔值")
  }
  return {
    preset: o.preset as ReportPreset,
    uncertainty: o.uncertainty as StoredTypography["uncertainty"],
    precision: o.precision,
    stars: o.stars,
  }
}

/** 读取全局期刊排版配置；若尚未保存过返回 null（避免对未配置用户注入额外提示词）。 */
export function readGlobalTypography(): StoredTypography | null {
  const file = typographyFile()
  try {
    if (!existsSync(file)) return null
    const st = lstatSync(file)
    if (!st.isFile() || st.isSymbolicLink() || st.size > 16 * 1024) return null
    return validateTypography(JSON.parse(readFileSync(file, "utf8")))
  } catch {
    return null
  }
}

export function saveGlobalTypography(raw: unknown): StoredTypography {
  const clean = validateTypography(raw)
  const file = typographyFile()
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`
  writeFileSync(tmp, JSON.stringify(clean, null, 2) + "\n", { mode: 0o600 })
  renameSync(tmp, file)
  return clean
}

export function renderTypographyGuidance(t: StoredTypography | null): string {
  if (!t) return ""
  return `\n\n## 期刊排版偏好（用户在设置中指定的默认学术表体例；除非用户当次明确要求其他格式或方法本身有强制约束如 AR-F 置信集，对话中的 Markdown 三线表与调用 research_report 生成报告均默认采用此口径）\n- 期刊体例预设：${PRESET_LABELS[t.preset]}（preset="${t.preset}"）\n- 小数位数：${t.precision} 位（precision=${t.precision}）\n- 括号内统计量：${UNCERTAINTY_LABELS[t.uncertainty]}（uncertainty="${t.uncertainty}"）\n- 显著性星号：${t.stars ? "标注（stars=true）" : "不标注（stars=false）"}`
}
