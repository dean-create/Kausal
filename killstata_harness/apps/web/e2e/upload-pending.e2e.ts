// 上传必须全部完成才能发送：内存File走真实onChange/上传路由，仅延迟fetch的发送时点。
import { readFileSync } from "node:fs"
import path from "node:path"
import { check, finish, idle, launchApp, say, shot } from "./lib"

const app = await launchApp({ bypassCSP: true }); const { page, script, bodies } = app
const box = page.getByLabel("研究问题"), sendButton = page.getByRole("button", { name: "发送", exact: true })
const draft = "UPLOAD-PENDING-REGRESSION 请确认收到两个CSV"
const files = [{ name: "outcomes.csv", text: "id,y\n1,2\n2,4\n" }, { name: "predictors.csv", text: "id,x\n1,1\n2,2\n" }]
let turnPosts = 0
page.on("request", (r) => { if (r.method() === "POST" && new URL(r.url()).pathname.endsWith("/turns")) turnPosts++ })

try {
  script.push(say("UPLOAD_PENDING_TEST_COMPLETE"))
  await box.fill(draft)
  await page.evaluate((inputs) => {
    const original = window.fetch.bind(window), pending: (() => void)[] = []
    const gate = { calls: 0, statuses: [] as number[], studyPosts: 0, release: () => pending.shift()?.(), restore: () => { window.fetch = original; while (pending.length) pending.shift()!() } }
    ;(window as any).uploadGate = gate
    window.fetch = async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, location.href)
      const method = init?.method ?? (input instanceof Request ? input.method : "GET")
      if (method === "POST" && /\/(threads|turns|steer)$/.test(url.pathname)) gate.studyPosts++
      if (method === "POST" && url.pathname.endsWith("/files/inputs")) {
        gate.calls++; await new Promise<void>((resolve) => pending.push(resolve))
        const response = await original(input, init); gate.statuses.push(response.status); return response
      }
      return original(input, init)
    }
    const data = new DataTransfer()
    for (const f of inputs) data.items.add(new File([f.text], f.name, { type: "text/csv" }))
    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!
    input.files = data.files; input.dispatchEvent(new Event("change", { bubbles: true }))
  }, files)
  await page.waitForFunction(() => (window as any).uploadGate.calls === 1)
  const spinners = box.locator("..").locator("svg.spin")
  check("两文件尚未上传时显示两个等待项", await spinners.count() === 2)
  check("上传未完成时发送按钮禁用", await sendButton.isDisabled())
  check("上传未完成时明确提示等待上传", (await box.getAttribute("placeholder"))!.includes("上传"))
  await box.press("Enter"); await page.waitForTimeout(500)
  check("Enter没有创建研究或发送请求", await page.evaluate(() => (window as any).uploadGate.studyPosts) === 0)
  check("Enter没有调用模型", bodies.length === 0)
  check("Enter后草稿原样保留", await box.inputValue() === draft)
  await shot(page, "upload-pending.png")
  if (await page.evaluate(() => (window as any).uploadGate.studyPosts) > 0) await idle(page)

  await page.evaluate(() => (window as any).uploadGate.release())
  await page.waitForFunction(() => (window as any).uploadGate.calls === 2 && (window as any).uploadGate.statuses[0] === 201)
  check("首文件完成但第二个仍等待时保持禁用", await sendButton.isDisabled() && await spinners.count() === 1)
  const beforeSecond = await page.evaluate(() => (window as any).uploadGate.studyPosts)
  await box.press("Enter"); await page.waitForTimeout(150)
  check("只上传一部分仍不能用Enter发送", await page.evaluate(() => (window as any).uploadGate.studyPosts) === beforeSecond && await box.inputValue() === draft)

  await page.evaluate(() => (window as any).uploadGate.release())
  await page.waitForFunction(() => (window as any).uploadGate.statuses.length === 2)
  await page.waitForFunction(() => document.querySelector('textarea[aria-label="研究问题"]')!.parentElement!.querySelectorAll("svg.spin").length === 0)
  check("两次真实上传路由均返回201", await page.evaluate(() => (window as any).uploadGate.statuses.every((status: number) => status === 201)))
  const workspaces = await page.evaluate(async () => (await fetch("/api/workspaces")).json())
  const inputRoot = path.join(process.env.KILLSTATA_DATA_DIR!, "workspaces", workspaces[0].id, "inputs")
  check("两个CSV真实落盘且字节不变", files.every((file) => readFileSync(path.join(inputRoot, file.name), "utf8") === file.text))
  check("上传完成后发送恢复可用", await sendButton.isEnabled())
  // 红版可能已经清空草稿；先记录失败，再补回文本使后续检查也能完成。
  if (await box.inputValue() !== draft) await box.fill(draft)
  const accepted = page.waitForResponse((r) => new URL(r.url()).pathname.endsWith("/turns") && r.request().method() === "POST")
  await sendButton.click(); check("上传完成后研究请求被受理", (await accepted).status() === 202)
  await idle(page)
  const isAutoTitleReq = (b: any) =>
    (typeof b?.system === "string" && b.system.startsWith("你是实证研究工作台的标题提炼器。")) ||
    (Array.isArray(b?.messages) && b.messages.some((m: any) => m?.role === "system" && typeof m?.content === "string" && m.content.startsWith("你是实证研究工作台的标题提炼器。")))
  const studyRequests = bodies.filter((b) => !isAutoTitleReq(b))
  const titleRequests = bodies.filter(isAutoTitleReq)
  check("完成上传后只发送一轮且只调用模型一次（自动标题至多一次）", turnPosts === 1 && studyRequests.length === 1 && titleRequests.length <= 1, { turnPosts, studyRequests: studyRequests.length, titleRequests: titleRequests.length })
  check("发送成功后草稿清空", await box.inputValue() === "")
  check("页面无脚本错误", app.errors.length === 0, app.errors.join(" | "))
  await shot(page, "upload-complete.png")
} finally {
  await page.evaluate(() => (window as any).uploadGate?.restore()).catch(() => {})
  await app.close()
}
finish()
