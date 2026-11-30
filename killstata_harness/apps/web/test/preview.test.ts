import { afterEach, expect, test } from "bun:test"
import * as React from "react"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { MAX_PREVIEW_BYTES, MarkdownPreview, NUMERIC_CELL_RE, Preview, readResponseUpTo } from "../src/components/Preview"

const originalFetch = globalThis.fetch
afterEach(() => { globalThis.fetch = originalFetch })
const replaceFetch = (fn: (...args: any[]) => Promise<Response>) => { globalThis.fetch = Object.assign(fn, { preconnect: originalFetch.preconnect }) }

function mountPreview(initial: Parameters<typeof Preview>[0]) {
  const internal = (React as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE
  const cells: any[] = [], effects: any[] = []
  let cursor = 0, tree: any, props = initial
  const hooks = {
    useState(init: any) {
      const i = cursor++
      if (!(i in cells)) cells[i] = { value: typeof init === "function" ? init() : init }
      return [cells[i].value, (v: any) => { cells[i].value = typeof v === "function" ? v(cells[i].value) : v }]
    },
    useEffect(effect: any, deps: any[]) {
      const i = cursor++, old = cells[i]
      if (!old || deps.some((v, n) => !Object.is(v, old.deps[n]))) effects.push({ i, effect, deps })
    },
  }
  const draw = () => {
    cursor = 0
    const prev = internal.H
    internal.H = hooks
    try { tree = Preview(props) } finally { internal.H = prev }
    for (const next of effects.splice(0)) {
      cells[next.i]?.cleanup?.()
      cells[next.i] = { deps: next.deps, cleanup: next.effect() }
    }
    return tree
  }
  const collect = (node: any): any[] => Array.isArray(node) ? node.flatMap(collect) : node && typeof node === "object" && node.props ? [node, ...collect(node.props.children)] : []
  return {
    draw,
    html: () => renderToStaticMarkup(tree),
    find: (pred: (n: any) => boolean) => collect(tree).find(pred),
    settle: async () => { await new Promise(r => setTimeout(r, 0)); draw() },
    close: () => { for (const c of cells) c?.cleanup?.() },
  }
}

test("readResponseUpTo 使用流式 getReader 读取，超过 300KB 立即 cancel 停止下载并标记截断", async () => {
  let pulls = 0, cancelled = false
  const chunk = new Uint8Array(100_000).fill(65) // 'A'
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls++
      if (pulls <= 10) controller.enqueue(chunk)
      else controller.close()
    },
    cancel() {
      cancelled = true
    },
  })
  const res = new Response(stream)
  const out = await readResponseUpTo(res, MAX_PREVIEW_BYTES)
  expect(out.clipped).toBe(true)
  expect(out.text.length).toBe(MAX_PREVIEW_BYTES)
  expect(cancelled).toBe(true)
  // 读到第 4 块（累计 400KB > 300KB）即中止，绝不把 10 块（1MB）全拉进内存
  expect(pulls).toBeLessThanOrEqual(5)

  // 恰好等于 300KB 不截断
  const exactRes = new Response("B".repeat(MAX_PREVIEW_BYTES))
  const exact = await readResponseUpTo(exactRes, MAX_PREVIEW_BYTES)
  expect(exact.clipped).toBe(false)
  expect(exact.text.length).toBe(MAX_PREVIEW_BYTES)
})

test("CSV 预览粘性表头、渲染全部 >30 列无裁切、顶栏 h-11、提供复制与键盘滚动", async () => {
  const headers = Array.from({ length: 35 }, (_, i) => `c${i + 1}`)
  const row1 = Array.from({ length: 35 }, (_, i) => (i === 0 ? "企业A" : String(i * 1.5)))
  const csv = `${headers.join(",")}\n${row1.join(",")}\n`
  replaceFetch(() => Promise.resolve(new Response(csv)))
  const ui = mountPreview({ title: "wide.csv", url: "/wide.csv", downloadUrl: "/wide.csv", expanded: false, onToggleExpand() {}, onBack() {}, onClose() {} })
  try {
    ui.draw(); await ui.settle()
    const html = ui.html()
    expect(html).toContain("h-11")
    expect(html).toContain('tabindex="0"')
    expect(html).toContain("复制")
    expect(html).toContain('aria-label="全屏查看"')
    expect(html).toContain("sticky top-0")
    expect(html).toContain("c1")
    expect(html).toContain("c35")
    expect(html).not.toContain("只显示前 200 行")
  } finally {
    ui.close()
  }
})

test("图片预览带白色底色、支持加载失败重试与按 naturalWidth 切换原图尺寸", () => {
  const ui = mountPreview({ title: "plot.png", url: "/plot.png", downloadUrl: "/plot.png", onBack() {}, onClose() {} })
  try {
    ui.draw()
    const initHtml = ui.html()
    expect(initHtml).toContain("bg-white")
    expect(initHtml).not.toContain("按原图大小查看")

    // onLoad 读取 naturalWidth 后出现「原图尺寸」切换按钮
    const img = ui.find((n) => n.type === "img")
    expect(img).toBeDefined()
    img.props.onLoad({ currentTarget: { naturalWidth: 1200 } })
    ui.draw()
    expect(ui.html()).toContain("按原图大小查看")
    expect(ui.html()).toContain("原图尺寸")

    // onError 显示失败提示与重试按钮，点击重试恢复图片
    const img2 = ui.find((n) => n.type === "img")
    img2.props.onError()
    ui.draw()
    expect(ui.html()).toContain("图片加载失败")
    expect(ui.html()).toContain("重试")
    const retryBtn = ui.find((n) => n.type === "button" && renderToStaticMarkup(n).includes("重试"))
    expect(retryBtn).toBeDefined()
    retryBtn.props.onClick()
    ui.draw()
    expect(ui.html()).not.toContain("图片加载失败")
    expect(ui.html()).toContain("<img")
  } finally {
    ui.close()
  }
})

test("MarkdownPreview 仅对纯数值单元格右对齐，文本单元格保持左对齐", () => {
  expect(NUMERIC_CELL_RE.test("2.500")).toBe(true)
  expect(NUMERIC_CELL_RE.test("-1,234.56")).toBe(true)
  expect(NUMERIC_CELL_RE.test("1.23e-4")).toBe(true)
  expect(NUMERIC_CELL_RE.test("45.2%")).toBe(true)
  expect(NUMERIC_CELL_RE.test("0.250 (0.050)")).toBe(true)
  expect(NUMERIC_CELL_RE.test("北京市")).toBe(false)
  expect(NUMERIC_CELL_RE.test("CRV1")).toBe(false)
  expect(NUMERIC_CELL_RE.test("2020年")).toBe(false)

  const md = [
    "| 变量 | 方法 | 系数 | 占比 |",
    "| --- | --- | --- | --- |",
    "| 研发投入 | CRV1 | -0.250 (0.050) | 12.5% |",
  ].join("\n")
  const html = renderToStaticMarkup(createElement(MarkdownPreview, { text: md }))
  expect(html).toContain("<td>研发投入</td>")
  expect(html).toContain("<td>CRV1</td>")
  expect(html).toContain('<td style="text-align:right" class="text-right num">-0.250 (0.050)</td>')
  expect(html).toContain('<td style="text-align:right" class="text-right num">12.5%</td>')
})
