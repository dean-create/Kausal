// 技能注册表：管理内置核心技能、精选技能、自定义/GitHub 导入技能及只读外部技能同步。
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import { unzipSync } from "fflate"
import type {
  SkillDetailView,
  SkillImportGithubRequest,
  SkillImportLocalRequest,
  SkillsCatalogView,
  SkillScope,
  SkillSourceKind,
  SkillSummary,
  SkillToggleRequest,
  SkillUpsertRequest,
  ThreadProfile,
} from "../../../packages/contract/src"
import { paths } from "./config"
import { atomicWriteFileSync } from "./lib/file-safety"
import { defaultRoots, isPathInside, type LocalRoots } from "./local-files"
import type { WorkspacePaths } from "./workspaces"

export class SkillRegistryError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
    readonly currentRevision?: number,
  ) {
    super(message)
  }
}

export const SKILL_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/i
export const CURATED_SKILL_REPOS: Readonly<Record<string, string>> = {
  "stata-to-python": "kausal-curated/stata-to-python",
  "stata-parity": "kausal-curated/stata-parity",
  "r-parity": "kausal-curated/r-parity",
  "econ-writing": "kausal-curated/econ-writing",
  "referee-audit": "kausal-curated/referee-audit",
  "causal-mixtape": "kausal-curated/causal-mixtape",
  reporting: "kausal-curated/reporting",
}

const MAX_IMPORT_FILES = 20
const MAX_IMPORT_BYTES = 512 * 1024
const MAX_LOCAL_FILE_BYTES = 1024 * 1024
const MAX_SCAN_DEPTH = 6
const MAX_SCAN_FILES = 100
const MAX_SCAN_TOTAL_BYTES = 4 * 1024 * 1024
const GITHUB_FETCH_TIMEOUT_MS = 15_000
const TEXT_EXTS = new Set([".md", ".txt", ".json", ".yaml", ".yml", ".py", ".r", ".do", ".toml", ".csv", ".tsv", ".sh", ".js", ".ts"])

export type SkillsGlobalConfig = {
  version: 1
  revision?: number
  syncExternalDirs: boolean
  disabled: Record<string, boolean> // true 表示禁用
}

export type SkillsWorkspaceConfig = {
  version: 1
  revision?: number
  overrides: Record<string, boolean> // true = 启用, false = 禁用
}

type SkillMetaFile = {
  source?: "custom" | "github"
  originUrl?: string
  originRepo?: string
}

export type ResolvedSkillEntry = SkillSummary & {
  dir: string
  skillMdPath: string
}

export type SkillRegistryPaths = {
  dataDir?: string
  skillsDir?: string
  extraSkillsDir?: string
  roots?: LocalRoots
}

function getDataDir(opts?: SkillRegistryPaths): string {
  return opts?.dataDir ?? paths.data
}

function getBuiltinSkillsDir(opts?: SkillRegistryPaths): string {
  return opts?.skillsDir ?? paths.skills
}

function getExtraSkillsDir(opts?: SkillRegistryPaths): string {
  return opts?.extraSkillsDir ?? paths.extraSkills
}

function globalConfigPath(opts?: SkillRegistryPaths): string {
  return path.join(getDataDir(opts), "skills-config.json")
}

function workspaceConfigPath(w: WorkspacePaths): string {
  return path.join(w.root, "skills-workspace.json")
}

function customSkillsRoot(scope: SkillScope, w?: WorkspacePaths | null, opts?: SkillRegistryPaths): string {
  if (scope === "workspace") {
    if (!w) throw new SkillRegistryError(400, "工作区级技能需要指定工作区")
    return path.join(w.root, "custom-skills")
  }
  return path.join(getDataDir(opts), "custom-skills")
}

function writePrivateJson(filePath: string, data: unknown) {
  atomicWriteFileSync(filePath, JSON.stringify(data, null, 2), { mode: 0o600 })
}

function normalizeRevision(raw: unknown): number {
  return typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0 ? raw : 0
}

export function getSkillsRevision(w?: WorkspacePaths | null, opts?: SkillRegistryPaths): number {
  const g = normalizeRevision(readSkillsGlobalConfig(opts).revision)
  const ws = w ? normalizeRevision(readSkillsWorkspaceConfig(w).revision) : 0
  return g + ws
}

function assertSkillsExpectedRevision(expectedRevision: unknown, w?: WorkspacePaths | null, opts?: SkillRegistryPaths): void {
  if (expectedRevision === undefined) return
  if (typeof expectedRevision !== "number" || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
    throw new SkillRegistryError(400, "expectedRevision 必须是非负整数")
  }
  const currentRevision = getSkillsRevision(w, opts)
  if (expectedRevision !== currentRevision) {
    throw new SkillRegistryError(409, "内容已被其他窗口更新，请刷新后再保存", "revision_conflict", currentRevision)
  }
}

function bumpSkillsRevision(scope: SkillScope, w?: WorkspacePaths | null, opts?: SkillRegistryPaths): void {
  if (scope === "workspace" && w) {
    const wCfg = readSkillsWorkspaceConfig(w)
    writeSkillsWorkspaceConfig(w, { ...wCfg, revision: normalizeRevision(wCfg.revision) + 1 })
  } else {
    const gCfg = readSkillsGlobalConfig(opts)
    writeSkillsGlobalConfig({ ...gCfg, revision: normalizeRevision(gCfg.revision) + 1 }, opts)
  }
}

export function readSkillsGlobalConfig(opts?: SkillRegistryPaths): SkillsGlobalConfig {
  const file = globalConfigPath(opts)
  try {
    if (!existsSync(file)) return { version: 1, revision: 0, syncExternalDirs: false, disabled: {} }
    const raw = JSON.parse(readFileSync(file, "utf8"))
    const syncExternalDirs = raw?.syncExternalDirs === true
    const revision = normalizeRevision(raw?.revision)
    const disabled: Record<string, boolean> = {}
    if (raw?.disabled && typeof raw.disabled === "object" && !Array.isArray(raw.disabled)) {
      for (const [k, v] of Object.entries(raw.disabled)) {
        if (SKILL_NAME_RE.test(k) && v === true) disabled[k] = true
      }
    }
    return { version: 1, revision, syncExternalDirs, disabled }
  } catch {
    return { version: 1, revision: 0, syncExternalDirs: false, disabled: {} }
  }
}

export function writeSkillsGlobalConfig(cfg: SkillsGlobalConfig, opts?: SkillRegistryPaths): SkillsGlobalConfig {
  const clean: SkillsGlobalConfig = {
    version: 1,
    revision: normalizeRevision(cfg.revision),
    syncExternalDirs: Boolean(cfg.syncExternalDirs),
    disabled: Object.fromEntries(Object.entries(cfg.disabled).filter(([k, v]) => SKILL_NAME_RE.test(k) && v === true)),
  }
  writePrivateJson(globalConfigPath(opts), clean)
  return clean
}

export function readSkillsWorkspaceConfig(w?: WorkspacePaths | null): SkillsWorkspaceConfig {
  if (!w) return { version: 1, revision: 0, overrides: {} }
  const file = workspaceConfigPath(w)
  try {
    if (!existsSync(file)) return { version: 1, revision: 0, overrides: {} }
    const raw = JSON.parse(readFileSync(file, "utf8"))
    const revision = normalizeRevision(raw?.revision)
    const overrides: Record<string, boolean> = {}
    if (raw?.overrides && typeof raw.overrides === "object" && !Array.isArray(raw.overrides)) {
      for (const [k, v] of Object.entries(raw.overrides)) {
        if (SKILL_NAME_RE.test(k) && typeof v === "boolean") overrides[k] = v
      }
    }
    return { version: 1, revision, overrides }
  } catch {
    return { version: 1, revision: 0, overrides: {} }
  }
}

export function writeSkillsWorkspaceConfig(w: WorkspacePaths, cfg: SkillsWorkspaceConfig): SkillsWorkspaceConfig {
  const clean: SkillsWorkspaceConfig = {
    version: 1,
    revision: normalizeRevision(cfg.revision),
    overrides: Object.fromEntries(Object.entries(cfg.overrides).filter(([k, v]) => SKILL_NAME_RE.test(k) && typeof v === "boolean")),
  }
  writePrivateJson(workspaceConfigPath(w), clean)
  return clean
}

export function parseSkillFrontmatter(markdown: string): { name?: string; title?: string; description: string; body: string } {
  const normalized = markdown.replace(/\r\n/g, "\n")
  let name: string | undefined
  let title: string | undefined
  let description = ""
  let body = normalized
  const fmMatch = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(normalized)
  if (fmMatch) {
    const fm = fmMatch[1]!
    body = fmMatch[2]!
    for (const line of fm.split("\n")) {
      const m = /^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/.exec(line)
      if (!m) continue
      const key = m[1]!.toLowerCase()
      const val = m[2]!.trim().replace(/^["']|["']$/g, "")
      if (key === "name" && val && !/^[|>][+-]?$/.test(val)) name = val
      else if (key === "title" && val) title = val
      else if (key === "description" && val) description = val
    }
  }
  if (!title) {
    const h1 = /^#\s+(.+)$/m.exec(body)
    if (h1) title = h1[1]!.trim()
  }
  if (!description) {
    const firstPara = body
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l && !l.startsWith("#") && !l.startsWith("---"))
    description = firstPara ? firstPara.slice(0, 200) : ""
  }
  return { name, title, description, body }
}

function enforceSkillFrontmatterName(markdown: string, name: string): string {
  const norm = markdown.replace(/\r\n/g, "\n")
  const fm = /^---\n([\s\S]*?)\n---(\n[\s\S]*)?$/.exec(norm)
  if (!fm) return `---\nname: ${name}\n---\n\n${norm.trimStart()}`
  let seen = false, skipIndented = false, lines: string[] = []
  for (const l of fm[1]!.split("\n")) {
    if (skipIndented && (l === "" || /^[ \t]/.test(l))) continue
    skipIndented = false
    if (/^name\s*:/i.test(l)) { if (!seen) { seen = true; lines.push(`name: ${name}`) }; skipIndented = true } else lines.push(l)
  }
  if (!seen) lines.unshift(`name: ${name}`)
  return `---\n${lines.join("\n")}\n---${fm[2] ?? "\n"}`
}

function buildSkillMarkdown(name: string, description: string, body: string): string {
  const trimmedBody = body.replace(/\r\n/g, "\n").trimStart()
  if (/^---\n[\s\S]*?\n---/.test(trimmedBody)) return enforceSkillFrontmatterName(trimmedBody, name)
  const safeDesc = description.replace(/\r?\n/g, " ").trim()
  return `---\nname: ${name}\ndescription: ${JSON.stringify(safeDesc)}\n---\n\n${trimmedBody}\n`
}

function readMetaJson(dir: string): SkillMetaFile {
  const file = path.join(dir, ".kausal-skill.json")
  try {
    const st = lstatSync(file)
    if (!st.isFile() || st.isSymbolicLink()) return {}
    const raw = JSON.parse(readFileSync(file, "utf8"))
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {}
    return raw as SkillMetaFile
  } catch {
    return {}
  }
}

function scanSkillDirs(rootDir: string): Array<{ name: string; dir: string; skillMdPath: string }> {
  try {
    const st = lstatSync(rootDir)
    if (!st.isDirectory() || st.isSymbolicLink()) return []
    const out: Array<{ name: string; dir: string; skillMdPath: string }> = []
    for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || !SKILL_NAME_RE.test(entry.name)) continue
      const dir = path.join(rootDir, entry.name)
      const skillMdPath = path.join(dir, "SKILL.md")
      try {
        const mdSt = lstatSync(skillMdPath)
        if (mdSt.isFile() && !mdSt.isSymbolicLink()) {
          out.push({ name: entry.name, dir, skillMdPath })
        }
      } catch {
        // 缺少 SKILL.md 的目录跳过
      }
    }
    return out.sort((a, b) => a.name.localeCompare(b.name))
  } catch {
    return []
  }
}

function listSkillRelativeFiles(skillDir: string): string[] {
  const files: string[] = []
  const walk = (cur: string, rel: string) => {
    let entries
    try { entries = readdirSync(cur, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      if (e.name.startsWith(".") || e.isSymbolicLink()) continue
      const full = path.join(cur, e.name)
      const nextRel = rel ? `${rel}/${e.name}` : e.name
      if (e.isDirectory()) walk(full, nextRel)
      else if (e.isFile()) files.push(nextRel)
    }
  }
  walk(skillDir, "")
  return files.sort()
}

function builtinSkillNames(opts?: SkillRegistryPaths): Set<string> {
  const names = new Set<string>(Object.keys(CURATED_SKILL_REPOS).map((n) => n.toLowerCase()))
  for (const item of scanSkillDirs(getBuiltinSkillsDir(opts))) names.add(item.name.toLowerCase())
  for (const item of scanSkillDirs(getExtraSkillsDir(opts))) names.add(item.name.toLowerCase())
  return names
}

function resolveExternalHome(): string {
  return process.env.KAUSAL_EXTERNAL_SKILLS_HOME || homedir()
}

export function resolveAllSkills(
  w?: WorkspacePaths | null,
  opts?: SkillRegistryPaths,
): { config: SkillsGlobalConfig; workspaceConfig: SkillsWorkspaceConfig; entries: ResolvedSkillEntry[] } {
  const config = readSkillsGlobalConfig(opts)
  const workspaceConfig = readSkillsWorkspaceConfig(w)
  const byName = new Map<string, ResolvedSkillEntry>()

  const makeEntry = (
    item: { name: string; dir: string; skillMdPath: string },
    source: SkillSourceKind,
    scope: SkillScope,
    extra: { originRepo?: string; originUrl?: string } = {},
  ): ResolvedSkillEntry | null => {
    let md: string
    try { md = readFileSync(item.skillMdPath, "utf8") } catch { return null }
    const parsed = parseSkillFrontmatter(md)
    const globalEnabled = config.disabled[item.name] !== true
    const workspaceOverride = w && Object.hasOwn(workspaceConfig.overrides, item.name)
      ? workspaceConfig.overrides[item.name]!
      : null
    const effectiveEnabled = workspaceOverride !== null ? workspaceOverride : globalEnabled
    const managedCompatible = source === "builtin" || source === "curated"
    const editable = source === "custom" || source === "github"
    const deletable = source === "custom" || source === "github"
    return {
      name: item.name,
      ...(parsed.title ? { title: parsed.title } : {}),
      description: parsed.description,
      source,
      scope,
      globalEnabled,
      ...(w ? { workspaceOverride } : {}),
      effectiveEnabled,
      managedCompatible,
      ...(extra.originRepo ? { originRepo: extra.originRepo } : {}),
      ...(extra.originUrl ? { originUrl: extra.originUrl } : {}),
      editable,
      deletable,
      dir: item.dir,
      skillMdPath: item.skillMdPath,
    }
  }

  // 1. 内置与精选技能（合并核心技能目录与扩展技能目录，全链路按小写防大小写碰撞）
  for (const item of [...scanSkillDirs(getBuiltinSkillsDir(opts)), ...scanSkillDirs(getExtraSkillsDir(opts))]) {
    const key = item.name.toLowerCase()
    if (byName.has(key)) continue
    const curatedRepo = CURATED_SKILL_REPOS[key]
    const source: SkillSourceKind = curatedRepo ? "curated" : "builtin"
    const entry = makeEntry(item, source, "global", curatedRepo ? { originRepo: curatedRepo } : {})
    if (entry) byName.set(key, entry)
  }

  // 2. 全局自定义 / GitHub 技能
  for (const item of scanSkillDirs(customSkillsRoot("global", null, opts))) {
    const key = item.name.toLowerCase()
    if (byName.has(key)) continue
    const meta = readMetaJson(item.dir)
    const source: SkillSourceKind = meta.source === "github" ? "github" : "custom"
    const entry = makeEntry(item, source, "global", { originUrl: meta.originUrl, originRepo: meta.originRepo })
    if (entry) byName.set(key, entry)
  }

  // 3. 工作区自定义 / GitHub 技能
  if (w) {
    for (const item of scanSkillDirs(customSkillsRoot("workspace", w, opts))) {
      const key = item.name.toLowerCase()
      const existing = byName.get(key)
      if (existing && (existing.source === "builtin" || existing.source === "curated")) continue
      const meta = readMetaJson(item.dir)
      const source: SkillSourceKind = meta.source === "github" ? "github" : "custom"
      const entry = makeEntry(item, source, "workspace", { originUrl: meta.originUrl, originRepo: meta.originRepo })
      if (entry) byName.set(key, entry)
    }
  }

  // 4. 仅在显式开启 syncExternalDirs 时只读扫描 ~/.claude/skills 与 ~/.codex/skills
  if (config.syncExternalDirs) {
    const extHome = resolveExternalHome()
    const extDirs: Array<{ dir: string; source: "claude" | "codex" }> = [
      { dir: path.join(extHome, ".claude", "skills"), source: "claude" },
      { dir: path.join(extHome, ".codex", "skills"), source: "codex" },
    ]
    for (const { dir, source } of extDirs) {
      for (const item of scanSkillDirs(dir)) {
        const key = item.name.toLowerCase()
        if (byName.has(key)) continue
        const entry = makeEntry(item, source, "global")
        if (entry) byName.set(key, entry)
      }
    }
  }

  const entries = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name))
  return { config, workspaceConfig, entries }
}

function toSummary(entry: ResolvedSkillEntry): SkillSummary {
  const { dir: _d, skillMdPath: _s, ...summary } = entry
  return summary
}

export function listSkillsCatalog(
  workspaceId: string | null,
  w?: WorkspacePaths | null,
  opts?: SkillRegistryPaths,
): SkillsCatalogView & { revision: number } {
  const { config, workspaceConfig, entries } = resolveAllSkills(w, opts)
  const revision = normalizeRevision(config.revision) + (w ? normalizeRevision(workspaceConfig.revision) : 0)
  return {
    schema: "killstata_skills_catalog",
    version: 1,
    revision,
    syncExternalDirs: config.syncExternalDirs,
    workspaceId,
    skills: entries.map(toSummary),
  }
}

export function getSkillDetail(
  name: string,
  w?: WorkspacePaths | null,
  opts?: SkillRegistryPaths,
): SkillDetailView {
  if (!SKILL_NAME_RE.test(name)) throw new SkillRegistryError(400, "技能名称无效")
  const { entries } = resolveAllSkills(w, opts)
  const found = entries.find((e) => e.name === name)
  if (!found) throw new SkillRegistryError(404, `找不到技能：${name}`)
  const body = readFileSync(found.skillMdPath, "utf8")
  const files = listSkillRelativeFiles(found.dir)
  return { ...toSummary(found), body, files }
}

export function isSkillEnabledForContext(
  name: string,
  w?: WorkspacePaths | null,
  profile: ThreadProfile = "free",
  opts?: SkillRegistryPaths,
): boolean {
  const { entries } = resolveAllSkills(w, opts)
  const found = entries.find((e) => e.name === name)
  if (!found) return false
  if (!found.effectiveEnabled) return false
  if (profile === "managed" && !found.managedCompatible) return false
  return true
}

export function listEnabledSkillsForContext(
  w?: WorkspacePaths | null,
  profile: ThreadProfile = "free",
  opts?: SkillRegistryPaths,
): ResolvedSkillEntry[] {
  const { entries } = resolveAllSkills(w, opts)
  return entries.filter((e) => e.effectiveEnabled && (profile !== "managed" || e.managedCompatible))
}

export function toggleSkill(
  name: string,
  req: SkillToggleRequest,
  w?: WorkspacePaths | null,
  opts?: SkillRegistryPaths,
): SkillSummary {
  if (!SKILL_NAME_RE.test(name)) throw new SkillRegistryError(400, "技能名称无效")
  if (req.scope !== "global" && req.scope !== "workspace") throw new SkillRegistryError(400, "scope 只能是 global 或 workspace")
  const { entries } = resolveAllSkills(w, opts)
  if (!entries.some((e) => e.name === name)) throw new SkillRegistryError(404, `找不到技能：${name}`)
  assertSkillsExpectedRevision(req.expectedRevision, w, opts)

  if (req.scope === "global") {
    if (typeof req.enabled !== "boolean") throw new SkillRegistryError(400, "全局开关必须为布尔值")
    const cfg = readSkillsGlobalConfig(opts)
    if (req.enabled) delete cfg.disabled[name]
    else cfg.disabled[name] = true
    cfg.revision = normalizeRevision(cfg.revision) + 1
    writeSkillsGlobalConfig(cfg, opts)
  } else {
    if (!w) throw new SkillRegistryError(400, "工作区开关需要指定有效工作区")
    if (req.enabled !== null && typeof req.enabled !== "boolean") throw new SkillRegistryError(400, "工作区开关必须为布尔值或 null")
    const wCfg = readSkillsWorkspaceConfig(w)
    if (req.enabled === null) delete wCfg.overrides[name]
    else wCfg.overrides[name] = req.enabled
    wCfg.revision = normalizeRevision(wCfg.revision) + 1
    writeSkillsWorkspaceConfig(w, wCfg)
  }
  const updated = resolveAllSkills(w, opts).entries.find((e) => e.name === name)
  if (!updated) throw new SkillRegistryError(404, `找不到技能：${name}`)
  return toSummary(updated)
}

export function setSyncExternalDirs(
  enabled: boolean,
  opts?: SkillRegistryPaths & { expectedRevision?: number; workspace?: WorkspacePaths | null },
): SkillsGlobalConfig {
  assertSkillsExpectedRevision(opts?.expectedRevision, opts?.workspace, opts)
  const cfg = readSkillsGlobalConfig(opts)
  cfg.syncExternalDirs = Boolean(enabled)
  cfg.revision = normalizeRevision(cfg.revision) + 1
  return writeSkillsGlobalConfig(cfg, opts)
}

export function upsertCustomSkill(
  req: SkillUpsertRequest,
  w?: WorkspacePaths | null,
  opts?: SkillRegistryPaths,
): SkillDetailView {
  const name = String(req.name ?? "").trim()
  if (!SKILL_NAME_RE.test(name)) throw new SkillRegistryError(400, "技能名称只能包含字母、数字、连字符和下划线（1-63 字符）")
  if (builtinSkillNames(opts).has(name.toLowerCase())) throw new SkillRegistryError(409, `不能覆盖内置或精选技能：${name}`)
  const scope: SkillScope = req.scope === "workspace" ? "workspace" : "global"
  const body = String(req.body ?? "")
  if (!body.trim()) throw new SkillRegistryError(400, "技能正文不能为空")
  if (Buffer.byteLength(body, "utf8") > MAX_IMPORT_BYTES) throw new SkillRegistryError(413, "技能正文超过 512KB 上限")
  assertSkillsExpectedRevision(req.expectedRevision, w, opts)
  const description = String(req.description ?? "").trim()
  const root = customSkillsRoot(scope, w, opts)
  const dir = path.join(root, name)
  mkdirSync(dir, { recursive: true })
  const md = buildSkillMarkdown(name, description, body)
  atomicWriteFileSync(path.join(dir, "SKILL.md"), md, { mode: 0o644 })
  const existingMeta = readMetaJson(dir)
  writePrivateJson(path.join(dir, ".kausal-skill.json"), {
    source: existingMeta.source ?? "custom",
    ...(existingMeta.originUrl ? { originUrl: existingMeta.originUrl } : {}),
    ...(existingMeta.originRepo ? { originRepo: existingMeta.originRepo } : {}),
  })
  bumpSkillsRevision(scope, w, opts)
  return getSkillDetail(name, w, opts)
}

export function deleteCustomSkill(
  name: string,
  scope: SkillScope,
  w?: WorkspacePaths | null,
  opts?: SkillRegistryPaths & { expectedRevision?: number },
): { trashedPath: string } {
  if (!SKILL_NAME_RE.test(name)) throw new SkillRegistryError(400, "技能名称无效")
  if (builtinSkillNames(opts).has(name.toLowerCase())) throw new SkillRegistryError(403, `内置或精选技能不可删除：${name}`)
  assertSkillsExpectedRevision(opts?.expectedRevision, w, opts)
  const root = customSkillsRoot(scope, w, opts)
  const dir = path.join(root, name)
  let st
  try { st = lstatSync(dir) } catch { throw new SkillRegistryError(404, `找不到自定义技能：${name}`) }
  if (!st.isDirectory() || st.isSymbolicLink()) throw new SkillRegistryError(404, `找不到自定义技能：${name}`)
  const trashDir = path.join(getDataDir(opts), "trash")
  mkdirSync(trashDir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, "-")
  const trashedPath = path.join(trashDir, `${stamp}-skill-${name}`)
  renameSync(dir, trashedPath)
  bumpSkillsRevision(scope, w, opts)
  return { trashedPath }
}

function sanitizeRelativeSkillPath(raw: string): string {
  const norm = raw.replace(/\\/g, "/").replace(/^\/+/, "")
  const parts = norm.split("/").filter(Boolean)
  if (!parts.length || parts.some((p) => p === "." || p === ".." || p.startsWith("."))) {
    throw new SkillRegistryError(400, `非法技能文件路径：${raw}`)
  }
  return parts.join("/")
}

function inferSkillNameFromFiles(files: Array<{ relPath: string; content: Buffer }>): { name: string; normalized: Array<{ relPath: string; content: Buffer }> } {
  // 如果所有文件共享同一个顶层目录，剥离顶层目录并将目录名作为候选技能名
  const firstSegments = new Set(files.map((f) => f.relPath.split("/")[0]!))
  let candidateName = ""
  let normalized = files
  if (firstSegments.size === 1 && files.every((f) => f.relPath.includes("/"))) {
    const top = [...firstSegments][0]!
    candidateName = top
    normalized = files.map((f) => ({ relPath: f.relPath.slice(top.length + 1), content: f.content }))
  }
  // 如果只有单个 .md 文件且不是 SKILL.md，将其重命名为 SKILL.md
  if (normalized.length === 1 && normalized[0]!.relPath.toLowerCase().endsWith(".md") && normalized[0]!.relPath !== "SKILL.md") {
    const base = path.basename(normalized[0]!.relPath, path.extname(normalized[0]!.relPath))
    if (!candidateName) candidateName = base
    normalized = [{ relPath: "SKILL.md", content: normalized[0]!.content }]
  }
  const skillMd = normalized.find((f) => f.relPath === "SKILL.md")
  if (!skillMd) throw new SkillRegistryError(400, "导入包中缺少 SKILL.md")
  const parsed = parseSkillFrontmatter(skillMd.content.toString("utf8"))
  const cleanName = (s?: string) => (s ?? "").trim().replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, ""), rawName = cleanName(parsed.name) || cleanName(candidateName)
  if (!SKILL_NAME_RE.test(rawName)) throw new SkillRegistryError(400, "无法从 SKILL.md 或目录名解析合法技能名称")
  return { name: rawName, normalized }
}

function writeImportedSkillFiles(
  name: string,
  files: Array<{ relPath: string; content: Buffer }>,
  scope: SkillScope,
  meta: SkillMetaFile,
  w?: WorkspacePaths | null,
  opts?: SkillRegistryPaths,
): SkillDetailView {
  if (!SKILL_NAME_RE.test(name)) throw new SkillRegistryError(400, "技能名称无效")
  if (builtinSkillNames(opts).has(name.toLowerCase())) throw new SkillRegistryError(409, `不能覆盖内置或精选技能：${name}`)
  if (files.length > MAX_IMPORT_FILES) throw new SkillRegistryError(400, `技能文件数不能超过 ${MAX_IMPORT_FILES} 个`)
  const rewritten = files.map((f) =>
    f.relPath === "SKILL.md"
      ? { relPath: f.relPath, content: Buffer.from(enforceSkillFrontmatterName(f.content.toString("utf8"), name), "utf8") }
      : f,
  )
  const totalBytes = rewritten.reduce((acc, f) => acc + f.content.length, 0)
  if (totalBytes > MAX_IMPORT_BYTES) throw new SkillRegistryError(413, "技能总大小不能超过 512KB")
  const root = customSkillsRoot(scope, w, opts)
  const dir = path.join(root, name)
  mkdirSync(dir, { recursive: true })
  for (const f of rewritten) {
    const dest = path.join(dir, f.relPath)
    atomicWriteFileSync(dest, f.content, { mode: 0o644 })
  }
  writePrivateJson(path.join(dir, ".kausal-skill.json"), meta)
  bumpSkillsRevision(scope, w, opts)
  return getSkillDetail(name, w, opts)
}

export function importLocalSkill(
  req: SkillImportLocalRequest,
  w?: WorkspacePaths | null,
  opts?: SkillRegistryPaths,
): SkillDetailView {
  const scope: SkillScope = req.scope === "workspace" ? "workspace" : "global"

  if (req.localPath && typeof req.localPath === "string") {
    const rawPath = req.localPath.trim()
    if (!rawPath || !path.isAbsolute(rawPath) || rawPath.includes("\0")) {
      throw new SkillRegistryError(400, "localPath 必须是合法绝对路径")
    }
    const roots = opts?.roots ?? defaultRoots()
    let st
    try { st = lstatSync(rawPath) } catch { throw new SkillRegistryError(404, "本地路径不存在") }
    if (st.isSymbolicLink()) throw new SkillRegistryError(403, "不允许导入符号链接")
    const realTarget = realpathSync(rawPath)
    const deniedRoots = roots.denied.map((d) => { try { return realpathSync(d) } catch { return path.resolve(d) } })
    const isDenied = (p: string) => deniedRoots.some((rd) => isPathInside(p, rd))
    if (isDenied(realTarget)) throw new SkillRegistryError(403, "禁止从受保护目录导入技能")
    const collected: Array<{ relPath: string; content: Buffer }> = []
    if (st.isFile()) {
      if (!rawPath.toLowerCase().endsWith(".md")) throw new SkillRegistryError(400, "单文件导入仅支持 .md")
      if (st.size > MAX_LOCAL_FILE_BYTES) throw new SkillRegistryError(413, "单个技能文件不能超过 1MB")
      collected.push({ relPath: path.basename(realTarget), content: readFileSync(realTarget) })
    } else if (st.isDirectory()) {
      let scannedFiles = 0, scannedBytes = 0
      const walk = (cur: string, rel: string, depth: number) => {
        if (depth > MAX_SCAN_DEPTH) throw new SkillRegistryError(400, `技能目录层级不能超过 ${MAX_SCAN_DEPTH} 层`)
        if (isDenied(cur)) throw new SkillRegistryError(403, "禁止从受保护目录导入技能")
        for (const e of readdirSync(cur, { withFileTypes: true })) {
          if (e.name.startsWith(".") || e.isSymbolicLink()) continue
          const full = path.join(cur, e.name), nextRel = rel ? `${rel}/${e.name}` : e.name
          if (e.isDirectory()) {
            let realSub: string
            try { realSub = realpathSync(full) } catch { continue }
            if (isDenied(realSub)) throw new SkillRegistryError(403, "禁止从受保护目录导入技能")
            walk(realSub, nextRel, depth + 1)
          } else if (e.isFile()) {
            const fst = lstatSync(full)
            if (fst.isSymbolicLink() || !fst.isFile()) continue
            if (isDenied(full)) throw new SkillRegistryError(403, "禁止从受保护目录导入技能")
            if (++scannedFiles > MAX_SCAN_FILES) throw new SkillRegistryError(413, `目录文件数超过上限（${MAX_SCAN_FILES}）`)
            if (fst.size > MAX_LOCAL_FILE_BYTES) throw new SkillRegistryError(413, "单个技能文件不能超过 1MB")
            if ((scannedBytes += fst.size) > MAX_SCAN_TOTAL_BYTES) throw new SkillRegistryError(413, "目录总大小超过 4MB 上限")
            collected.push({ relPath: nextRel, content: readFileSync(full) })
          }
        }
      }
      walk(realTarget, "", 0)
      if (!collected.some((f) => f.relPath === "SKILL.md")) {
        throw new SkillRegistryError(400, "目录中缺少 SKILL.md")
      }
    } else {
      throw new SkillRegistryError(400, "不支持的路径类型")
    }
    const { name, normalized } = inferSkillNameFromFiles(
      st.isDirectory()
        ? collected.map((f) => ({ relPath: `${path.basename(realTarget)}/${f.relPath}`, content: f.content }))
        : collected,
    )
    return writeImportedSkillFiles(name, normalized, scope, { source: "custom" }, w, opts)
  }

  if (!Array.isArray(req.files) || req.files.length === 0) {
    throw new SkillRegistryError(400, "请提供要导入的文件或本地路径")
  }

  const collected: Array<{ relPath: string; content: Buffer }> = []
  if (req.files.length === 1 && req.files[0]!.path.toLowerCase().endsWith(".zip")) {
    const zipBuf = Buffer.from(req.files[0]!.contentBase64, "base64")
    if (zipBuf.length > MAX_IMPORT_BYTES * 2) throw new SkillRegistryError(413, "ZIP 包过大")
    let entries: Record<string, Uint8Array>
    let zipEntries = 0, zipUncompressed = 0
    try {
      entries = unzipSync(new Uint8Array(zipBuf), {
        filter(file) {
          if (file.name.endsWith("/")) return false
          if (file.name.includes("..") || file.name.startsWith("/") || file.name.includes("\\")) throw new SkillRegistryError(400, `ZIP 包含非法路径：${file.name}`)
          if (++zipEntries > MAX_SCAN_FILES) throw new SkillRegistryError(413, `ZIP 文件条目数超过 ${MAX_SCAN_FILES} 上限`)
          if (!Number.isFinite(file.originalSize) || file.originalSize < 0 || (zipUncompressed += file.originalSize) > MAX_SCAN_TOTAL_BYTES) throw new SkillRegistryError(413, "ZIP 解压后总大小超过 4MB 上限")
          return true
        },
      })
    } catch (e) {
      if (e instanceof SkillRegistryError) throw e
      throw new SkillRegistryError(400, "无效的 ZIP 文件")
    }
    let actualTotal = 0
    for (const [entryPath, bytes] of Object.entries(entries)) {
      if (entryPath.endsWith("/")) continue
      if ((actualTotal += bytes.byteLength) > MAX_SCAN_TOTAL_BYTES) throw new SkillRegistryError(413, "ZIP 解压后总大小超过 4MB 上限")
      collected.push({ relPath: sanitizeRelativeSkillPath(entryPath), content: Buffer.from(bytes) })
    }
  } else {
    for (const f of req.files) {
      if (!f || typeof f.path !== "string" || typeof f.contentBase64 !== "string") {
        throw new SkillRegistryError(400, "文件项格式无效")
      }
      const cleanRel = sanitizeRelativeSkillPath(f.path)
      collected.push({ relPath: cleanRel, content: Buffer.from(f.contentBase64, "base64") })
    }
  }
  const { name, normalized } = inferSkillNameFromFiles(collected)
  return writeImportedSkillFiles(name, normalized, scope, { source: "custom" }, w, opts)
}

export type ParsedGithubUrl =
  | { kind: "raw"; url: string; owner: string; repo: string; ref: string; filePath: string }
  | { kind: "repo"; owner: string; repo: string; ref?: string; subPath: string }

export function parseGithubSkillUrl(rawUrl: string): ParsedGithubUrl {
  let u: URL
  try { u = new URL(rawUrl.trim()) } catch { throw new SkillRegistryError(400, "GitHub URL 格式无效") }
  if (u.protocol !== "https:") throw new SkillRegistryError(400, "仅支持 HTTPS GitHub URL")
  const parts = u.pathname.split("/").filter(Boolean)
  if (u.hostname === "raw.githubusercontent.com") {
    if (parts.length < 4) throw new SkillRegistryError(400, "raw.githubusercontent.com URL 不完整")
    return {
      kind: "raw",
      url: u.toString(),
      owner: parts[0]!,
      repo: parts[1]!,
      ref: parts[2]!,
      filePath: parts.slice(3).join("/"),
    }
  }
  if (u.hostname !== "github.com") throw new SkillRegistryError(400, "仅支持 github.com 或 raw.githubusercontent.com 链接")
  if (parts.length < 2) throw new SkillRegistryError(400, "GitHub 仓库 URL 不完整")
  const owner = parts[0]!
  const repo = parts[1]!.replace(/\.git$/, "")
  if (parts.length === 2) return { kind: "repo", owner, repo, subPath: "" }
  if (parts[2] === "tree" && parts.length >= 4) {
    return { kind: "repo", owner, repo, ref: parts[3]!, subPath: parts.slice(4).join("/") }
  }
  if (parts[2] === "blob" && parts.length >= 5) {
    const ref = parts[3]!
    const filePath = parts.slice(4).join("/")
    return {
      kind: "raw",
      url: `https://raw.githubusercontent.com/${owner}/${repo}/${ref}/${filePath}`,
      owner,
      repo,
      ref,
      filePath,
    }
  }
  throw new SkillRegistryError(400, "不支持的 GitHub URL 路径格式")
}

function assertRawGithubDownloadUrl(rawUrl: string): string {
  let u: URL
  try { u = new URL(rawUrl) } catch { throw new SkillRegistryError(502, "GitHub 文件下载地址无效") }
  if (u.protocol !== "https:" || u.hostname !== "raw.githubusercontent.com" || u.username || u.password || u.port) {
    throw new SkillRegistryError(502, "仅允许从 https://raw.githubusercontent.com/ 下载技能文件")
  }
  return u.toString()
}

async function readBoundedResponseBuffer(res: Response, maxBytes: number): Promise<Buffer> {
  const len = Number(res.headers.get("content-length"))
  if (Number.isFinite(len) && len > maxBytes) { await res.body?.cancel().catch(() => {}); throw new SkillRegistryError(413, "下载内容超过大小上限") }
  if (!res.body) {
    const buf = Buffer.from(await res.arrayBuffer())
    if (buf.length > maxBytes) throw new SkillRegistryError(413, "下载内容超过大小上限")
    return buf
  }
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      if ((total += value.byteLength) > maxBytes) { await reader.cancel().catch(() => {}); throw new SkillRegistryError(413, "下载内容超过大小上限") }
      chunks.push(value)
    }
  } finally { try { reader.releaseLock() } catch {} }
  return Buffer.concat(chunks, total)
}

async function fetchWithTimeout(url: string, fetcher: typeof fetch): Promise<Response> {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), GITHUB_FETCH_TIMEOUT_MS)
  try {
    const res = await fetcher(url, {
      signal: ac.signal,
      redirect: "manual",
      headers: { "user-agent": "Kausal-Skills-Importer/1.0", accept: "application/vnd.github+json,text/plain,*/*" },
    })
    if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) {
      await res.body?.cancel().catch(() => {})
      throw new SkillRegistryError(502, `拒绝跟随 GitHub 重定向（HTTP ${res.status}）`)
    }
    return res
  } catch (e) {
    if (e instanceof SkillRegistryError) throw e
    throw new SkillRegistryError(502, `拉取 GitHub 技能失败：${(e as Error).message}`)
  } finally {
    clearTimeout(timer)
  }
}

export async function importGithubSkill(
  req: SkillImportGithubRequest,
  w?: WorkspacePaths | null,
  opts?: SkillRegistryPaths & { fetcher?: typeof fetch },
): Promise<SkillDetailView> {
  const scope: SkillScope = req.scope === "workspace" ? "workspace" : "global"
  const parsed = parseGithubSkillUrl(req.url)
  const fetcher = opts?.fetcher ?? fetch
  const collected: Array<{ relPath: string; content: Buffer }> = []

  if (parsed.kind === "raw") {
    const res = await fetchWithTimeout(assertRawGithubDownloadUrl(parsed.url), fetcher)
    if (!res.ok) throw new SkillRegistryError(502, `GitHub 返回 ${res.status}`)
    const buf = await readBoundedResponseBuffer(res, MAX_IMPORT_BYTES)
    const base = path.basename(parsed.filePath)
    collected.push({ relPath: base.toLowerCase() === "skill.md" ? "SKILL.md" : base, content: buf })
  } else {
    const apiPath = parsed.subPath ? `/contents/${parsed.subPath}` : "/contents"
    const refQuery = parsed.ref ? `?ref=${encodeURIComponent(parsed.ref)}` : ""
    const res = await fetchWithTimeout(`https://api.github.com/repos/${parsed.owner}/${parsed.repo}${apiPath}${refQuery}`, fetcher)
    if (!res.ok) throw new SkillRegistryError(502, `GitHub API 返回 ${res.status}`)
    let listing: unknown
    try { listing = JSON.parse((await readBoundedResponseBuffer(res, MAX_IMPORT_BYTES * 2)).toString("utf8")) }
    catch (e) { if (e instanceof SkillRegistryError) throw e; throw new SkillRegistryError(502, "GitHub 目录响应 JSON 无效") }
    if (!Array.isArray(listing)) throw new SkillRegistryError(400, "GitHub 目标路径不是目录")
    let totalBytes = 0
    for (const item of listing as Array<{ type?: string; name?: string; download_url?: string }>) {
      if (item.type !== "file" || !item.name || !item.download_url || !TEXT_EXTS.has(path.extname(item.name).toLowerCase())) continue
      if (collected.length >= MAX_IMPORT_FILES) break
      const fRes = await fetchWithTimeout(assertRawGithubDownloadUrl(item.download_url), fetcher)
      if (!fRes.ok) throw new SkillRegistryError(502, `下载 ${item.name} 失败：HTTP ${fRes.status}`)
      const buf = await readBoundedResponseBuffer(fRes, MAX_IMPORT_BYTES - totalBytes)
      totalBytes += buf.length
      collected.push({ relPath: sanitizeRelativeSkillPath(item.name), content: buf })
    }
  }

  const fallbackName = parsed.kind === "repo" && parsed.subPath
    ? path.basename(parsed.subPath)
    : parsed.repo
  const wrapped = collected.map((f) => ({ relPath: `${fallbackName}/${f.relPath}`, content: f.content }))
  const { name, normalized } = inferSkillNameFromFiles(wrapped)
  return writeImportedSkillFiles(
    name,
    normalized,
    scope,
    { source: "github", originUrl: req.url.trim(), originRepo: `${parsed.owner}/${parsed.repo}` },
    w,
    opts,
  )
}
