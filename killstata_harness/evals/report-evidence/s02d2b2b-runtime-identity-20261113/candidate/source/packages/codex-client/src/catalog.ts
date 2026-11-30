// 第三方模型的运行目录：基于锁定模板写入声明与明确运行选择，不代表已独立验证能力。
import { readFileSync } from "node:fs"
import path from "node:path"
import { harnessRoot } from "./rpc"

// images是运行开关，不能直接以端点的图片声明赋值。
export type CatalogModel = { id: string; name?: string; contextWindow: number | null; images?: boolean; efforts?: ("low" | "medium" | "high" | "xhigh" | "max")[]; defaultEffort?: "low" | "medium" | "high" | "xhigh" | "max" }
const DESC: Record<string, string> = { low: "较快，较少推理", medium: "兼顾速度与推理深度", high: "更深入的推理", xhigh: "超深推理", max: "最大推理深度" }

export function buildCatalog(models: CatalogModel[]) {
  if (!Array.isArray(models) || !models.length) throw new Error("模型目录不能为空")
  const ids = new Set<string>()
  for (const model of models) {
    if (!model || typeof model.id !== "string" || !model.id || model.id.trim() !== model.id) throw new Error("模型ID不能为空或包含首尾空白")
    if (ids.has(model.id)) throw new Error("模型目录不能包含重复ID")
    ids.add(model.id)
    if (model.contextWindow !== null && (typeof model.contextWindow !== "number" || !Number.isSafeInteger(model.contextWindow) || model.contextWindow <= 0)) throw new Error("上下文窗口须为正安全整数或null")
    if (model.images !== undefined && typeof model.images !== "boolean") throw new Error("图片运行开关须为布尔值")
  }
  const tpl = JSON.parse(readFileSync(path.join(harnessRoot, "config/model-catalog.template.json"), "utf8")).models[0]
  return {
    models: models.map((m, i) => {
      const efforts = m.efforts ?? ["low", "high"]
      return {
        ...tpl, slug: m.id, display_name: m.name ?? m.id, description: `${m.name ?? m.id}（第三方模型，经本地适配层接入）`,
        priority: i, visibility: "list", supported_in_api: true,
        default_reasoning_level: m.defaultEffort ?? efforts.at(-1),
        supported_reasoning_levels: efforts.map((e) => ({ effort: e, description: DESC[e] })),
        context_window: m.contextWindow, max_context_window: m.contextWindow,
        input_modalities: m.images === true ? ["text", "image"] : ["text"],
        // 搜索与网页工具由产品关闭；apply_patch 保持 freeform，由适配层转成函数调用。
        supports_search_tool: false, web_search_tool_type: "text",
        additional_speed_tiers: [], service_tiers: [], availability_nux: null, upgrade: null,
      }
    }),
  }
}
