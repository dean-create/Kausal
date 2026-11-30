import { startAdapter } from "./server"
const server = startAdapter({
  upstreamBaseURL: process.env.UPSTREAM_BASE_URL ?? "https://api.deepseek.com/v1",
  apiKey: () => process.env.DEEPSEEK_API_KEY, port: Number(process.env.ADAPTER_PORT ?? 18932), model: process.env.UPSTREAM_MODEL,
})
console.log(`model-adapter listening on http://127.0.0.1:${server.port}/v1`)
