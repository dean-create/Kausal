import path from "node:path"
import { harnessRoot } from "../../../packages/codex-client/src/rpc"
import { dataDir, pythonBin } from "./env"
import { resolveUpstream } from "./settings"

export const paths = {
  harnessRoot,
  get data() { return dataDir() },
  engine: path.join(harnessRoot, "engine"),
  skills: path.join(harnessRoot, "skills"),
  extraSkills: path.join(harnessRoot, "config/extra-skills"),
  webDist: path.join(harnessRoot, "apps/web/dist"),
  baseInstructions: path.join(harnessRoot, "config/base-instructions.md"),
  compactPrompt: path.join(harnessRoot, "config/compact-prompt.md"),
  get python() { return pythonBin() },
}
// 模型配置每次从设置与环境变量读取，不在导入时固化。
export const model = {
  get id() { return resolveUpstream().settings.model },
  get contextWindow() { return resolveUpstream().contextWindow },
  get images() { return resolveUpstream().images },
  get provider() { return resolveUpstream().provider.id },
  apiKey: () => resolveUpstream().apiKey,
}
