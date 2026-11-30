// 可信人工operator：只准入确切单批，不启动请求，不读取模型凭据。
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import path from "node:path"
import { BudgetError, type BudgetSnapshot } from "./budget"
import { createPlanExperimentFactory, ExperimentError } from "./experiment"

type Arguments = { target: "deepseek"; manifestPath: string; approvalPath: string; authorizationPath: string; reviewedManifestSHA256: string }
function need(value: unknown): asserts value { if (!value) throw new ExperimentError("ARGS", "HTTP错误准入必须显式提供唯一批准标记、固定deepseek及M/A/R/已审SHA256。") }
export function parseHttpErrorReadmitCLI(args: readonly string[]): Arguments {
  need(Array.isArray(args) && args.every(v => typeof v === "string")); const values = new Map<string, string | true>(), allowed = new Set(["--readmit-approved", "--target", "--manifest", "--approval", "--authorization", "--reviewed-sha256"])
  for (let i = 0; i < args.length; i++) {
    const key = args[i]!; need(allowed.has(key) && !values.has(key))
    if (key === "--readmit-approved") values.set(key, true)
    else { const value = args[++i]; need(typeof value === "string" && !!value && value.trim() === value && !value.startsWith("--") && Buffer.byteLength(value) <= 4096 && !/[\x00-\x1f\x7f]/.test(value)); values.set(key, value) }
  }
  need(values.size === allowed.size && values.get("--readmit-approved") === true && values.get("--target") === "deepseek" && /^[a-f0-9]{64}$/.test(values.get("--reviewed-sha256") as string))
  return { target: "deepseek", manifestPath: path.resolve(values.get("--manifest") as string), approvalPath: path.resolve(values.get("--approval") as string), authorizationPath: path.resolve(values.get("--authorization") as string), reviewedManifestSHA256: values.get("--reviewed-sha256") as string }
}
type Factory = Pick<ReturnType<typeof createPlanExperimentFactory>, "readmitHttpError">
export function main(args: readonly string[] = process.argv.slice(2), factory: (target: "deepseek") => Factory = createPlanExperimentFactory): BudgetSnapshot {
  const cli = parseHttpErrorReadmitCLI(args), raw = readFileSync(cli.manifestPath)
  if (raw.length > 256 * 1024 || createHash("sha256").update(raw).digest("hex") !== cli.reviewedManifestSHA256) throw new ExperimentError("REVIEWED_SHA", "当前清单原始字节与已审SHA256不一致，未准入。")
  return factory("deepseek").readmitHttpError(cli.manifestPath, cli.approvalPath, cli.authorizationPath, cli.reviewedManifestSHA256)
}
if (import.meta.main) {
  try { console.log(JSON.stringify(main())) }
  catch (error) { console.error(`HTTP错误准入失败：${error instanceof ExperimentError || error instanceof BudgetError ? error.code : "READMISSION_FAILED"}。`); process.exitCode = 1 }
}
