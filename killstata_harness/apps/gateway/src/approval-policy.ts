// 默认审批权限（安全 3 档）持久化：ask | auto | workspace_auto。
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import path from "node:path"
import type { DefaultApprovalPolicy } from "../../../packages/contract/src"
import { paths } from "./config"
import { McpRegistryError } from "./mcp-registry"

export const DEFAULT_APPROVAL_POLICY: DefaultApprovalPolicy = "auto"
export const APPROVAL_POLICIES = new Set<DefaultApprovalPolicy>(["ask", "auto", "workspace_auto"])

export type ApprovalPolicyOpts = {
  dataDir?: string
  now?: () => number
}

type StoredApprovalPolicy = {
  version: 1
  policy: DefaultApprovalPolicy
  updatedAt: number
}

function storePath(opts?: Pick<ApprovalPolicyOpts, "dataDir">): string {
  return path.join(opts?.dataDir ?? paths.data, "approval-policy.json")
}

function writePrivateJson(filePath: string, data: unknown): void {
  mkdirSync(path.dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 })
  try { chmodSync(tmp, 0o600) } catch {}
  renameSync(tmp, filePath)
  try { chmodSync(filePath, 0o600) } catch {}
}

export function isDefaultApprovalPolicy(raw: unknown): raw is DefaultApprovalPolicy {
  return typeof raw === "string" && APPROVAL_POLICIES.has(raw as DefaultApprovalPolicy)
}

export function readDefaultApprovalPolicy(opts?: Pick<ApprovalPolicyOpts, "dataDir">): DefaultApprovalPolicy {
  const file = storePath(opts)
  try {
    if (!existsSync(file)) return DEFAULT_APPROVAL_POLICY
    const raw = JSON.parse(readFileSync(file, "utf8"))
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return DEFAULT_APPROVAL_POLICY
    if (isDefaultApprovalPolicy((raw as Record<string, unknown>).policy)) {
      return (raw as Record<string, unknown>).policy as DefaultApprovalPolicy
    }
    return DEFAULT_APPROVAL_POLICY
  } catch {
    return DEFAULT_APPROVAL_POLICY
  }
}

export function saveDefaultApprovalPolicy(
  policy: unknown,
  opts?: ApprovalPolicyOpts,
): DefaultApprovalPolicy {
  if (!isDefaultApprovalPolicy(policy)) {
    throw new McpRegistryError(400, "defaultApprovalPolicy 只能是 ask、auto 或 workspace_auto")
  }
  const now = opts?.now ?? Date.now
  const payload: StoredApprovalPolicy = {
    version: 1,
    policy,
    updatedAt: now(),
  }
  writePrivateJson(storePath(opts), payload)
  return policy
}
