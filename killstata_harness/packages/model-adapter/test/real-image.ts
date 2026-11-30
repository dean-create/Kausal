import { rejectLegacyRealEntry } from "../../../evals/runner/experiment"
rejectLegacyRealEntry("real-image")
// 以下保留旧探针实现作历史；入口现固定拒绝，无审批时不读取key、不调用模型。
// 真实图片转发（需要 DEEPSEEK_API_KEY；未设置退出码 2）。把 1x1 红色 PNG 经适配器转换后发给真实模型。
import { toChatRequest } from "../src/translate"
if (!process.env.DEEPSEEK_API_KEY) { console.log("SKIPPED: 未设置 DEEPSEEK_API_KEY，真实图片转发未验证"); process.exit(2) }
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg=="
const { chat } = toChatRequest({ model: "deepseek-flash", input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "这张图片是什么颜色？只回答一个词。" }, { type: "input_image", image_url: `data:image/png;base64,${png}` }] }] })
chat.stream = false; delete chat.stream_options; chat.max_tokens = 200
const r = await fetch("https://api.deepseek.com/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${process.env.DEEPSEEK_API_KEY}` }, body: JSON.stringify(chat) })
const j: any = await r.json()
console.log(JSON.stringify({ status: r.status, answer: j.choices?.[0]?.message?.content ?? null, error: j.error?.message ?? null }))
process.exit(r.ok && j.choices?.[0]?.message ? 0 : 1)
