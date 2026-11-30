import { createHash } from "node:crypto"
import type { DecisionReference } from "../../../packages/contract/src"
import type { DataChangePreviewReceipt } from "./data-changes"
import { readDictionary } from "./data-dictionary"
import type { WorkspacePaths } from "./workspaces"

export type DecisionReferenceInput = DecisionReference["inputs"][number] & { confirmationSHA256: string | null; dictionarySHA256: string }
const sha = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex")

/** 已校验预览的读法和当前用户字典。字典的修订号不影响语义摘要。 */
export function decisionReferenceScope(w: WorkspacePaths, receipt: DataChangePreviewReceipt) {
  const inputs: DecisionReferenceInput[] = []
  for (const item of receipt.prepared.inputs) {
    const fact = receipt.preview.reads.find((row: any) => row.inputName === item.inputName)
    const readSpecHash = fact?.receipt?.rowIdentity?.readSha256
    if (!fact || fact.receipt.sha256 !== item.sha256 || typeof readSpecHash !== "string" || !/^[a-f0-9]{64}$/.test(readSpecHash)) throw Error("决定语义来源缺失。")
    const { columns, relations } = readDictionary(w, { workspaceId: receipt.prepared.workspaceId, inputName: item.inputName,
      inputSHA256: item.sha256, readSpecHash, columns: fact.state.statistics.columns.map((column: { name: string }) => column.name) })
    inputs.push({ inputName: item.inputName, inputSHA256: item.sha256, readSpecHash, confirmationSHA256: item.confirmation?.sha256 ?? null,
      dictionarySHA256: sha({ columns, relations }) })
  }
  return { inputs, digest: sha(inputs) }
}
