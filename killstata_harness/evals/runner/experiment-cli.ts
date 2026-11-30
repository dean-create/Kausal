// CLI参数来自可信operator；真实入口不提供owner/limit开关。
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync } from "node:fs"
import path from "node:path"
import { createExperimentFactory, createPlanExperimentFactory, ExperimentError, PLAN_CONTROL_DIR, type ExperimentPolicy, type RunSelection } from "./experiment"
const ROOT = path.resolve(import.meta.dir, "../.."), CACHE = path.join(ROOT, ".cache")
const OFFLINE_KEY = "synthetic-offline-runner-key"
const within = (root: string, file: string) => { const rel = path.relative(root, file); return !rel || !rel.startsWith(".." + path.sep) && rel !== ".." && !path.isAbsolute(rel) }
function need(ok: unknown, message: string): asserts ok { if (!ok) throw new ExperimentError("ARGS", message) }
function fixturePath(value: unknown) {
  need(typeof value === "string", "Offline fixture path must be inside the trusted repository cache")
  const full = path.resolve(value); need(full !== CACHE && within(CACHE, full), "Offline fixtures cannot select real files or owner paths")
  let part = CACHE
  for (const segment of path.relative(CACHE, full).split(path.sep)) { part = path.join(part, segment); need(!lstatSync(part).isSymbolicLink(), "Offline fixtures cannot use symbolic links") }
  return full
}
export function parseExperimentCLI(args: string[], mode: "one" | "all") {
  const allowed = new Set(["--manifest", "--approval", "--out", "--offline-fixture", "--target", ...(mode === "one" ? ["--case", "--rep", "--role"] : [])]), values = new Map<string, string>()
  for (let i = 0; i < args.length; i += 2) { const name = args[i]!, value = args[i + 1]; need(allowed.has(name) && !values.has(name) && value && !value.startsWith("--"), "Use --manifest/--approval/--out; owner, limit and task counts cannot be overridden"); values.set(name, value) }
  need(values.has("--manifest") && values.has("--approval") && values.has("--out"), "Reviewed manifest and fixed-control approval are required before Gateway or key access")
  const target = values.get("--target") ?? "deepseek"
  need(target === "deepseek" || target === "scnet-glm", "Unknown experiment target")
  let factory: ReturnType<typeof createExperimentFactory>, controlDirectory = PLAN_CONTROL_DIR, sourceRoot = ROOT
  const offlineFixture = values.get("--offline-fixture")
  need(!offlineFixture || !values.has("--target"), "Offline fixtures cannot select a real experiment target")
  if (offlineFixture) {
    const file = fixturePath(offlineFixture), stat = lstatSync(file); need(stat.isFile() && stat.size <= 16384, "Invalid offline fixture file")
    const v = JSON.parse(readFileSync(file, "utf8"))
    need(v?.schema === "killstata_offline_experiment_fixture" && v.version === 1 && typeof v.ownerId === "string" && /^synthetic-[a-zA-Z0-9._-]+$/.test(v.ownerId) && Number.isSafeInteger(v.limit) && v.limit > 0 && v.limit <= 10000, "Offline fixture must use a small synthetic owner")
    sourceRoot = fixturePath(v.sourceRoot); controlDirectory = fixturePath(v.controlDirectory)
    const endpoint = new URL(v.allowedBaseURL)
    need(endpoint.protocol === "http:" && endpoint.hostname === "127.0.0.1" && !!endpoint.port && !endpoint.username && !endpoint.password && !endpoint.search && !endpoint.hash, "Offline endpoint must be fixed HTTP 127.0.0.1 without userinfo or query")
    need(Array.isArray(v.sourcePaths) && v.sourcePaths.length > 0 && v.sourcePaths.every((p: unknown) => typeof p === "string"), "Offline source pin paths are required")
    factory = createExperimentFactory({ sourceRoot, controlDirectory, ownerId: v.ownerId, limit: v.limit, sourcePaths: v.sourcePaths, allowedBaseURL: endpoint.href.replace(/\/$/, ""), provider: v.provider, modelPrefix: v.modelPrefix } satisfies ExperimentPolicy)
    fixturePath(values.get("--manifest")); fixturePath(values.get("--approval"))
  } else factory = createPlanExperimentFactory(target)
  const outputDirectory = path.resolve(values.get("--out")!)
  need(!within(controlDirectory, outputDirectory) && !within(outputDirectory, controlDirectory), "Experiment outputs cannot overlap the fixed control owner")
  let selection: RunSelection | undefined
  if (mode === "one") { const rep = Number(values.get("--rep")); need(values.has("--case") && values.has("--role") && Number.isSafeInteger(rep) && rep > 0, "Single-case execution requires approved --case/--rep/--role"); selection = { caseId: values.get("--case")!, rep, role: values.get("--role")! } }
  const scanLiterals = offlineFixture ? [OFFLINE_KEY] : target === "scnet-glm" ? [] as string[] : undefined
  return { factory, sourceRoot, controlDirectory, target, manifestPath: path.resolve(values.get("--manifest")!), approvalPath: path.resolve(values.get("--approval")!), outputDirectory, selection, offline: !!offlineFixture, offlineFixture: offlineFixture ? path.resolve(offlineFixture) : undefined,
    // 测试模式不接触环境中的任何模型密钥；Bun预加载.env只能由启动方的--no-env-file防止。
    readKey: offlineFixture ? () => OFFLINE_KEY : target === "scnet-glm" ? () => { const key = process.env.SCNET_API_KEY ?? ""; scanLiterals![0] = key; return key } : () => process.env.DEEPSEEK_API_KEY ?? "",
    scanLiterals,
  }
}

export function createExperimentOutputDirectory(output: string, control: string) {
  let ancestor = path.resolve(output); const suffix: string[] = []
  while (!existsSync(ancestor)) { suffix.unshift(path.basename(ancestor)); ancestor = path.dirname(ancestor) }
  const canonical = path.join(realpathSync(ancestor), ...suffix), owner = realpathSync(control)
  need(!within(owner, canonical) && !within(canonical, owner), "Outputs cannot overlap the control owner through a symbolic path")
  if (existsSync(output)) need(lstatSync(output).isDirectory() && !lstatSync(output).isSymbolicLink() && readdirSync(output).length === 0, "Use a new or empty output directory; existing evidence is not overwritten")
  mkdirSync(canonical, { recursive: true, mode: 0o700 })
  return canonical
}
