// 线程最近一次使用的厂商与模型记录：供诊断与分叉元数据继承使用，不限制同一研究跨厂商/跨模型续聊。
import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import path from "node:path"
import { workspacePaths } from "./workspaces"
type Binding = { provider: string; model: string }
const file = (ws: string) => path.join(workspacePaths(ws).root, "thread-bindings.json")
const read = (ws: string): Record<string, Binding> => { try { return existsSync(file(ws)) ? JSON.parse(readFileSync(file(ws), "utf8")) : {} } catch { return {} } }
export const bindingOf = (ws: string, thread: string) => read(ws)[thread]
export function bind(ws: string, thread: string, b: Binding) {
  mkdirSync(path.dirname(file(ws)), { recursive: true })
  const tmp = `${file(ws)}.${process.pid}.${randomUUID()}.tmp`; writeFileSync(tmp, JSON.stringify({ ...read(ws), [thread]: b })); renameSync(tmp, file(ws))
}
