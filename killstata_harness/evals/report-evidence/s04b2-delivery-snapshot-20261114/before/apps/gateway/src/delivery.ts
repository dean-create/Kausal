// research_deliver 的后端校验：模型只能选择输出目录内的真实文件，清单由 Gateway 写入沙箱外。
import { randomUUID } from "node:crypto"
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs"
import path from "node:path"
import type { Delivery, DeliveryFile, Reproduction } from "../../../packages/contract/src"
import { NOTE, hashInputs, environmentInfo, planReproduction, reproduce, sha256File, type Exec } from "./repro"
import { applyRecompute, assessDelivery, buildEvidence } from "./ledger"
import type { WorkspacePaths } from "./workspaces"

export const deliverToolSpec = {
  name: "research_deliver",
  description: "正式交付研究成果。files 是输出目录内的相对路径（报告、表图、结果数据、程序）。Core 会冻结这些文件并记录哈希。entrypoint 是能从原始输入重新生成全部结果文件的 .py 入口脚本（只用相对路径写输出）；提供后会在干净目录中重跑并比较结果文件。support 列出入口脚本依赖的其他程序文件。复现只说明程序可重跑，不代表结论已被核验。",
  inputSchema: { type: "object", additionalProperties: false, required: ["title", "summary", "files"],
    properties: { title: { type: "string" }, summary: { type: "string" }, files: { type: "array", minItems: 1, maxItems: 100, items: { type: "string" } },
      entrypoint: { type: "string", description: "输出目录内的 .py 入口脚本" }, support: { type: "array", maxItems: 50, items: { type: "string" } },
      method: { type: "object", additionalProperties: false, required: ["kind", "implementation"], description: "估计结果的交付必须声明方法。kind：ols / panel_fe / did / staggered_did / event_study / iv / rdd / psm / other。implementation：library（用成熟库）或 handwritten（自己手写估计量，必须附 recovery 与 crosscheck 两份验证文件，否则拒绝交付）。diagnostics：该方法必做诊断（如 did 的 pretrend、iv 的 first_stage_f、rdd 的 density_test 与 bandwidth_sensitivity、psm 的 common_support 与 balance）逐项指向已交付的文件。",
        properties: { kind: { type: "string" }, implementation: { type: "string", enum: ["library", "handwritten"] }, library: { type: "string", description: "用到的库与函数，如 pyfixest.feols" },
          diagnostics: { type: "array", maxItems: 30, items: { type: "object", additionalProperties: false, required: ["name", "file"], properties: { name: { type: "string" }, file: { type: "string" } } } },
          validation: { type: "array", maxItems: 10, items: { type: "object", additionalProperties: false, required: ["kind", "file"], properties: { kind: { type: "string", enum: ["recovery", "crosscheck"] }, file: { type: "string" } } } } } } } },
}

/** 解析输出目录内的相对路径；越界、符号链接、非普通文件一律拒绝。 */
export function resolveOutput(w: WorkspacePaths, rel: string) {
  if (typeof rel !== "string" || !rel || rel.includes("\0") || path.isAbsolute(rel)) throw new Error(`路径无效：${rel}`)
  const root = realpathSync(w.outputs)
  const full = path.resolve(root, rel)
  if (!full.startsWith(root + path.sep)) throw new Error(`路径超出输出目录：${rel}`)
  if (!existsSync(full)) throw new Error(`文件不存在：${rel}`)
  let cursor = full
  while (cursor !== root) { if (lstatSync(cursor).isSymbolicLink()) throw new Error(`不接受符号链接：${rel}`); cursor = path.dirname(cursor) }
  if (!statSync(full).isFile()) throw new Error(`不是普通文件：${rel}`)
  return full
}

export async function createDelivery(w: WorkspacePaths, threadId: string, args: any, exec?: Exec): Promise<Delivery> {
  const title = String(args?.title ?? "").trim(); const summary = String(args?.summary ?? "").trim()
  if (!title || !summary) throw new Error("title 和 summary 不能为空")
  if (!Array.isArray(args?.files) || !args.files.length) throw new Error("files 至少包含一个文件")
  const requested = [...new Set<string>(args.files.map(String))]
  const plan = planReproduction(w, args, requested)
  // 估计结果的交付必须有用户确认的主规格卡和衔接正确的样本流转表，且结果与主规格对得上（后端检查，不靠提示词）。
  const { ledger, problems } = assessDelivery(w, threadId, { title, summary, method: args?.method }, requested)
  if (problems.length) throw new Error(problems.join(" "))
  // 入口脚本与依赖也属于交付内容
  const all = [...new Set([...requested, ...(plan ? [plan.entry, ...plan.support] : [])])]
  const id = randomUUID(); const snap = path.join(w.deliveries, id, "files")
  const files: DeliveryFile[] = []; const hashes = new Map<string, string>()
  try {
    for (const rel of all) {
      const src = resolveOutput(w, rel); const dst = path.join(snap, rel)
      mkdirSync(path.dirname(dst), { recursive: true }); copyFileSync(src, dst) // 冻结：之后输出目录里的文件再变化也不影响已交付版本
      const sha = await sha256File(dst); hashes.set(rel, sha)
      files.push({ path: rel, size: statSync(dst).size, sha256: sha, role: plan?.code.has(rel) ? "code" : "result" })
    }
  } catch (e) { rmSync(path.join(w.deliveries, id), { recursive: true, force: true }); throw e }
  let reproduction: Reproduction
  if (!plan) reproduction = { status: "not_requested", reason: "没有提供入口脚本，未做复现检查", files: [], note: NOTE }
  else if (!exec) reproduction = { status: "not_requested", reason: "当前环境无法执行复现", entrypoint: plan.entry, files: [], note: NOTE }
  else reproduction = await reproduce(w, id, plan, hashes, exec)
  // 验证与诊断文件必须出自复现重跑：不满足就拒绝，并清掉刚冻结的目录。
  const recompute = applyRecompute(ledger, reproduction)
  if (recompute.length) { rmSync(path.join(w.deliveries, id), { recursive: true, force: true }); throw new Error(recompute.join(" ")) }
  ledger.evidence = buildEvidence(ledger, reproduction)
  const delivery: Delivery = { id, threadId, title: title.slice(0, 200), summary: summary.slice(0, 4000), createdAt: Date.now(), files, verification: "unverified",
    entrypoint: plan?.entry, reproduction, ledger, inputs: await hashInputs(w), environment: environmentInfo() }
  writeFileSync(path.join(w.deliveries, id + ".json"), JSON.stringify(delivery, null, 2))
  return delivery
}

export const deliveryById = (w: WorkspacePaths, id: string): Delivery | undefined => {
  if (!/^[0-9a-f-]{36}$/.test(id)) return undefined
  const f = path.join(w.deliveries, id + ".json"); return existsSync(f) ? (JSON.parse(readFileSync(f, "utf8")) as Delivery) : undefined
}
/** 交付的冻结副本；路径与符号链接同样校验。 */
export function snapshotFile(w: WorkspacePaths, d: Delivery, rel: string) {
  if (!d.files.some((f) => f.path === rel)) throw new Error("交付里没有这个文件")
  const root = realpathSync(path.join(w.deliveries, d.id, "files")); const full = path.join(root, rel)
  if (!full.startsWith(root + path.sep) || lstatSync(full).isSymbolicLink() || !statSync(full).isFile()) throw new Error("文件无效")
  return full
}

export function listDeliveries(w: WorkspacePaths): Delivery[] {
  if (!existsSync(w.deliveries)) return []
  return readdirSync(w.deliveries).filter((f) => f.endsWith(".json"))
    .map((f) => JSON.parse(readFileSync(path.join(w.deliveries, f), "utf8")) as Delivery)
    .map((d) => ({ ...d, reproduction: d.reproduction ?? { status: "not_requested" as const, reason: "旧版交付，未做复现检查", files: [], note: NOTE }, inputs: d.inputs ?? [], environment: d.environment ?? {},
      files: d.files.map((f) => ({ ...f, role: f.role ?? "result" })) }))
    .sort((a, b) => b.createdAt - a.createdAt)
}
