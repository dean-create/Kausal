// 研究工作区的权限档案：原始数据只读，输出目录可写，其余默认不可读，默认无网络。
export type WorkspaceProfile = { inputs: string; outputs: string; readonlyExtra?: string[]; writableExtra?: string[]; deniedRoots?: string[]; allowTmpdir?: boolean }
const q = (s: string) => JSON.stringify(s)
/** 权限档案表（不含顶层键）。可为同一工作区生成多个档案，例如日常研究与复现重跑。 */
export function profileTable(w: WorkspaceProfile, name: string, description = "Kausal 研究工作区：输入只读，输出可写，无网络") {
  const denied = (w.deniedRoots ?? []).map((p) => `${q(p)} = "deny"`).join("\n")
  const ro = [w.inputs, ...(w.readonlyExtra ?? [])].map((p) => `${q(p)} = "read"`).join("\n")
  const rw = [...new Set([w.outputs, ...(w.writableExtra ?? [])])].map((p) => `${q(p)} = "write"`).join("\n")
  const tmpdirRule = w.allowTmpdir === false ? "" : `\n":tmpdir" = "write"`
  return `[permissions.${name}]
description = ${q(description)}
[permissions.${name}.filesystem]
":minimal" = "read"${tmpdirRule}
${denied}
${ro}
${rw}
[permissions.${name}.network]
enabled = false
`
}
export function researchProfileToml(w: WorkspaceProfile, name = "research") {
  return `default_permissions = ${q(name)}
project_doc_max_bytes = 0
${profileTable(w, name)}`
}
