import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { createElement } from "react"
import { flushSync } from "react-dom"
import { createRoot } from "react-dom/client"
import { renderToStaticMarkup } from "react-dom/server"
import { Md, MdBlock } from "../src/components/Items"
import { splitMarkdownBlocks } from "../src/lib/markdown-blocks"
import * as mathMod from "../src/math"
import * as storeMod from "../src/store"

const restores: (() => void)[] = []
afterEach(() => {
  for (const fn of restores.splice(0).reverse()) fn()
})

function mockStoreReadOnly(readOnlyDemo = false) {
  const state: any = { readOnlyDemo }
  const h = spyOn(storeMod, "useStore").mockImplementation((sel: any) => sel(state))
  restores.push(() => h.mockRestore())
}

/** 构造 10KB+ 实证研究报告（含多级标题、多组 KaTeX 块级/行内公式、三线回归表、代码块、引用与紧/松列表）。 */
function buildEmpiricalReport(): string {
  const sections: string[] = [
    "# 双重差分（DID）与事件研究法实证分析报告",
    [
      "本文基于 2012–2023 年中国沪深 A 股上市公司面板数据，评估绿色金融改革创新试验区政策对企业绿色全要素生产率（GTFP）的因果效应。",
      "政策样本覆盖 $N = 3,420$ 家企业、共计 $32,180$ 个企业-年度观测值；企业平均研发支出约 $50 to $100 百万美元，其中处理组占比 $28.4\\%$。",
    ].join(" "),
    [
      "$$",
      "\\begin{aligned}",
      "Y_{it} &= \\alpha_i + \\gamma_t + \\beta \\cdot (\\text{Treat}_i \\times \\text{Post}_{it}) + \\mathbf{X}_{it}'\\boldsymbol{\\theta} + \\varepsilon_{it} \\\\",
      "",
      "\\widehat{ATT}_{\\text{CS}} &= \\sum_{g \\in \\mathcal{G}} \\sum_{t \\ge g} w(g,t) \\cdot \\widehat{ATT}(g,t)",
      "\\end{aligned}",
      "$$",
    ].join("\n"),
    [
      "| 变量 | (1) 基准 TWFE | (2) 加控制变量 | (3) Sun-Abraham | (4) CS-DID |",
      "| --- | --- | --- | --- | --- |",
      "| Treat × Post | 0.351*** | 0.289*** | 0.274*** | 0.281*** |",
      "| 括号内标准误 | (0.062) | (0.058) | (0.064) | (0.061) |",
      "| 企业规模 Size | — | 0.142** | 0.138** | 0.140** |",
      "| 资产负债率 Lev | — | -0.094* | -0.091* | -0.088* |",
      "| 预算约束 ($100M) | 0.045 | 0.039 | 0.041 | 0.040 |",
      "| 观测值 N | 32,180 | 31,940 | 31,940 | 31,940 |",
      "| 调整后 R² | 0.612 | 0.684 | 0.679 | 0.681 |",
    ].join("\n"),
    [
      "> **识别假设核验**：事前平行趋势联合检验 $F(4, 3419) = 0.84, p = 0.498$，无法拒绝事前系数联合为零的原假设。",
      ">",
      "> 安慰剂检验（500 次随机分配处理状态）显示伪估计量均值接近 $0.0003$，真实估计值 $0.289$ 位于分布右尾 $0.2\\%$ 分位之外。",
    ].join("\n"),
    [
      "```python",
      "import pyfixest as pf",
      "",
      "fit = pf.feols(",
      '    "gtfp ~ treat_post + size + lev + roa | firm_id + year",',
      "    data=panel_df,",
      '    vcov={"CRV1": "city_id"},',
      ")",
      "",
      "print(fit.tidy())",
      "```",
    ].join("\n"),
    [
      "1. **基准估计与聚类层级**：标准误聚类在城市层级（$G = 285$），同时在行业-年份联合固定效应下检验稳健性。",
      "  - 子项一：替换被解释变量为绿色发明专利申请对数 $\\ln(1 + \\text{GreenPat}_{it})$。",
      "  - 子项二：剔除直辖市与省会城市样本，系数仍保持 $0.261^{***}$。",
      "",
      "2. **交错处理异质性诊断**：Bacondecomp 分解显示「后处理作为控制组」的权重仅占 $6.2\\%$，TWFE 负权重偏误有限。",
      "",
      "   ```stata",
      "   reghdfe gtfp c.treat#c.post size lev roa, absorb(firm_id year) vce(cluster city_id)",
      "",
      "   est store m_base",
      "   ```",
      "",
      "3. **机制分析与异质性检验**：融资约束较高企业与重污染行业的边际提升幅度更为显著。",
    ].join("\n"),
  ]

  // 追加多组稳健性与异质性分析段落、公式与回归表，使总字符数稳定超过 10,000（>15KB UTF-8）
  for (let k = 1; k <= 16; k++) {
    sections.push(
      `## 稳健性检验 ${k}：子样本与替代设定（组别 #${k}）`,
      `第 ${k} 组稳健性检验考察不同样本窗口与替代度量下的处理效应稳定性。估计方程保持企业与年份双向固定效应，并在 $5\\%$ 显著性水平下检验系数 $\\hat{\\beta}_{${k}} = ${(0.24 + k * 0.005).toFixed(3)}$ 与标准误 $SE = ${(0.052 + k * 0.001).toFixed(3)}$；企业均摊成本区间维持在 $50 to $100 万元，无异常样本流失。`,
      `$$\\hat{\\tau}_{${k}} = \\frac{1}{N_{${k}}} \\sum_{i \\in \\mathcal{S}_{${k}}} \\left( Y_{i,t_1} - Y_{i,t_0} \\right) - \\frac{1}{M_{${k}}} \\sum_{j \\in \\mathcal{C}_{${k}}} \\left( Y_{j,t_1} - Y_{j,t_0} \\right)$$`,
      [
        `| 检验指标（组 ${k}） | 估计系数 | 聚类标准误 | t 统计量 | p 值 |`,
        `| --- | ---: | ---: | ---: | ---: |`,
        `| 主处理项 Treat×Post | ${(0.24 + k * 0.005).toFixed(3)}*** | ${(0.052 + k * 0.001).toFixed(3)} | ${(4.6 + k * 0.05).toFixed(2)} | 0.0001 |`,
        `| 事前一期 Pre(-1) | ${(0.008 + k * 0.001).toFixed(3)} | 0.041 | 0.21 | 0.8340 |`,
        `| 滞后一期 Post(+1) | ${(0.265 + k * 0.004).toFixed(3)}*** | 0.059 | 4.52 | 0.0001 |`,
      ].join("\n"),
    )
  }

  return sections.join("\n\n")
}

/** 极简内存 DOM 环境，供真实 React 19 createRoot + flushSync 执行 Fiber diff 与 React.memo 验证。 */
function installMinimalDom() {
  const prev = {
    window: (globalThis as any).window,
    document: (globalThis as any).document,
    Node: (globalThis as any).Node,
    Element: (globalThis as any).Element,
    HTMLElement: (globalThis as any).HTMLElement,
    SVGElement: (globalThis as any).SVGElement,
    navigator: (globalThis as any).navigator,
  }

  class MiniNode {
    parentNode: MiniNode | null = null
    childNodes: MiniNode[] = []
    private _text = ""
    constructor(public nodeType: number, public nodeName: string, public ownerDocument: any) {}
    get firstChild() { return this.childNodes[0] ?? null }
    get lastChild() { return this.childNodes[this.childNodes.length - 1] ?? null }
    get nextSibling() { return this.parentNode ? (this.parentNode.childNodes[this.parentNode.childNodes.indexOf(this) + 1] ?? null) : null }
    get previousSibling() {
      if (!this.parentNode) return null
      const idx = this.parentNode.childNodes.indexOf(this)
      return idx > 0 ? (this.parentNode.childNodes[idx - 1] ?? null) : null
    }
    get nodeValue() { return this._text }
    set nodeValue(v: string) { this._text = v == null ? "" : String(v) }
    get data() { return this._text }
    set data(v: string) { this._text = v == null ? "" : String(v) }
    get textContent(): string { return this.nodeType === 3 || this.nodeType === 8 ? this._text : this.childNodes.map((c) => c.textContent).join("") }
    set textContent(v: string) {
      if (this.nodeType === 3 || this.nodeType === 8) { this._text = v == null ? "" : String(v); return }
      for (const c of this.childNodes) c.parentNode = null
      this.childNodes = []
      if (v) this.appendChild(this.ownerDocument.createTextNode(String(v)))
    }
    appendChild(child: MiniNode) {
      if (child.parentNode) child.parentNode.removeChild(child)
      child.parentNode = this
      this.childNodes.push(child)
      return child
    }
    insertBefore(child: MiniNode, ref: MiniNode | null) {
      if (!ref) return this.appendChild(child)
      if (child.parentNode) child.parentNode.removeChild(child)
      const idx = this.childNodes.indexOf(ref)
      child.parentNode = this
      if (idx < 0) this.childNodes.push(child)
      else this.childNodes.splice(idx, 0, child)
      return child
    }
    removeChild(child: MiniNode) {
      const idx = this.childNodes.indexOf(child)
      if (idx >= 0) { this.childNodes.splice(idx, 1); child.parentNode = null }
      return child
    }
    addEventListener() {}
    removeEventListener() {}
  }

  class MiniElement extends MiniNode {
    tagName: string
    attributes = new Map<string, string>()
    style: Record<string, string> = {}
    constructor(tag: string, ownerDocument: any, public namespaceURI: string | null = "http://www.w3.org/1999/xhtml") {
      super(1, namespaceURI === "http://www.w3.org/1999/xhtml" ? tag.toUpperCase() : tag, ownerDocument)
      this.tagName = this.nodeName
    }
    get className() { return this.attributes.get("class") ?? "" }
    set className(v: string) { this.attributes.set("class", String(v)) }
    setAttribute(k: string, v: string) { this.attributes.set(k, String(v)) }
    setAttributeNS(_ns: string | null, k: string, v: string) { this.attributes.set(k, String(v)) }
    removeAttribute(k: string) { this.attributes.delete(k) }
    getAttribute(k: string) { return this.attributes.get(k) ?? null }
    hasAttribute(k: string) { return this.attributes.has(k) }
    get children() { return this.childNodes.filter((n): n is MiniElement => n.nodeType === 1) }
    querySelectorAllByClass(cls: string): MiniElement[] {
      const out: MiniElement[] = []
      const walk = (n: MiniNode) => {
        if (n instanceof MiniElement && n.className.split(/\s+/).includes(cls)) out.push(n)
        for (const c of n.childNodes) walk(c)
      }
      walk(this)
      return out
    }
  }

  const doc: any = {
    nodeType: 9,
    nodeName: "#document",
    documentElement: null as any,
    body: null as any,
    defaultView: null as any,
    createElement(tag: string) { return new MiniElement(tag, doc) },
    createElementNS(ns: string | null, tag: string) { return new MiniElement(tag, doc, ns) },
    createTextNode(text: string) {
      const n = new MiniNode(3, "#text", doc)
      n.nodeValue = text
      return n
    },
    createComment(text: string) {
      const n = new MiniNode(8, "#comment", doc)
      n.nodeValue = text
      return n
    },
    addEventListener() {},
    removeEventListener() {},
  }
  doc.documentElement = new MiniElement("html", doc)
  doc.body = new MiniElement("body", doc)
  doc.documentElement.appendChild(doc.body)
  const win: any = {
    document: doc,
    Node: MiniNode,
    Element: MiniElement,
    HTMLElement: MiniElement,
    HTMLIFrameElement: class HTMLIFrameElement {},
    SVGElement: MiniElement,
    navigator: { userAgent: "bun-test" },
    addEventListener() {},
    removeEventListener() {},
  }
  doc.defaultView = win

  ;(globalThis as any).window = win
  ;(globalThis as any).document = doc
  ;(globalThis as any).Node = MiniNode
  ;(globalThis as any).Element = MiniElement
  ;(globalThis as any).HTMLElement = MiniElement
  ;(globalThis as any).SVGElement = MiniElement

  restores.push(() => {
    ;(globalThis as any).window = prev.window
    ;(globalThis as any).document = prev.document
    ;(globalThis as any).Node = prev.Node
    ;(globalThis as any).Element = prev.Element
    ;(globalThis as any).HTMLElement = prev.HTMLElement
    ;(globalThis as any).SVGElement = prev.SVGElement
    if (prev.navigator !== undefined) (globalThis as any).navigator = prev.navigator
  })

  return { doc, container: doc.createElement("div") as MiniElement }
}

describe("splitMarkdownBlocks CommonMark 块级边界切分", () => {
  test("空串、普通段落、CRLF 与多余空行、流式末尾空行处理正确", () => {
    expect(splitMarkdownBlocks("")).toEqual([""])
    expect(splitMarkdownBlocks("   \n\n\t")).toEqual(["   \n\n\t"])
    expect(splitMarkdownBlocks("第一段\r\n\r\n第二段\r\n\r\n\r\n第三段")).toEqual(["第一段", "第二段", "第三段"])
    expect(splitMarkdownBlocks("\n\n开头有空行\n\n第二段")).toEqual(["开头有空行", "第二段"])
    // 流式末尾空行暂不切分，避免下一行是缩进续行或同类型列表项时闪烁
    expect(splitMarkdownBlocks("第一段\n\n")).toEqual(["第一段\n\n"])
    expect(splitMarkdownBlocks("第一段\n\n第二段\n\n")).toEqual(["第一段", "第二段\n\n"])
  })

  test("围栏代码块（``` / ~~~ / 长度匹配 / 未闭合围栏 / 行内代码）保护内部空行", () => {
    const fencedPy = [
      "说明文字",
      "",
      "```python",
      "def est():",
      "    a = 1",
      "",
      "    # 围栏内的 [ref]: https://x 与 $$ 不应触发外部规则",
      "    return a",
      "```",
      "",
      "结论段落",
    ].join("\n")
    expect(splitMarkdownBlocks(fencedPy)).toEqual([
      "说明文字",
      "```python\ndef est():\n    a = 1\n\n    # 围栏内的 [ref]: https://x 与 $$ 不应触发外部规则\n    return a\n```",
      "结论段落",
    ])

    // 4 反引号内嵌 3 反引号不误闭合；~~~ 不被 ``` 闭合
    const nestedTicks = "````markdown\n```python\nx = 1\n```\n\nstill inside\n````\n\n后段"
    expect(splitMarkdownBlocks(nestedTicks)).toEqual([
      "````markdown\n```python\nx = 1\n```\n\nstill inside\n````",
      "后段",
    ])

    const tildeFence = "~~~stata\nreg y x\n\n```\n\nstill tilde\n~~~\n\n后段"
    expect(splitMarkdownBlocks(tildeFence)).toEqual([
      "~~~stata\nreg y x\n\n```\n\nstill tilde\n~~~",
      "后段",
    ])

    // 流式半截未闭合围栏：空行不切
    const unclosedFence = "导言\n\n```python\nx = 1\n\ny = 2\n\nz = 3"
    expect(splitMarkdownBlocks(unclosedFence)).toEqual(["导言", "```python\nx = 1\n\ny = 2\n\nz = 3"])

    // 行内代码 ```foo` 不误开启围栏
    const inlineTicks = "```foo`\n\n后段"
    expect(splitMarkdownBlocks(inlineTicks)).toEqual(["```foo`", "后段"])
  })

  test("块级公式 $$ 区分单行、多行含空行、转义 \\$、空多美元行与流式未闭合公式", () => {
    const multiMath = [
      "模型如下：",
      "",
      "$$",
      "\\begin{aligned}",
      "Y_{it} &= \\alpha_i + \\beta D_{it} \\\\",
      "",
      "&+ \\varepsilon_{it}",
      "\\end{aligned}",
      "$$",
      "",
      "$$E[Y|X] = \\mu$$",
      "",
      "后段说明",
    ].join("\n")
    expect(splitMarkdownBlocks(multiMath)).toEqual([
      "模型如下：",
      "$$\n\\begin{aligned}\nY_{it} &= \\alpha_i + \\beta D_{it} \\\\\n\n&+ \\varepsilon_{it}\n\\end{aligned}\n$$",
      "$$E[Y|X] = \\mu$$",
      "后段说明",
    ])

    // 含转义 \$ 的单行公式不锁死后续块；空多美元行 $$$$ / $$ $$ / $$$ 不进入 inMath
    expect(splitMarkdownBlocks("$$\\text{Cost}=\\$100$$\n\n后段")).toEqual(["$$\\text{Cost}=\\$100$$", "后段"])
    expect(splitMarkdownBlocks("Before\n\n$$$$\n\n# Real Heading")).toEqual(["Before", "$$$$", "# Real Heading"])
    expect(splitMarkdownBlocks("Before\n\n$$   $$\n\n后段")).toEqual(["Before", "$$   $$", "后段"])

    // 流式半截未闭合多行公式：空行不切
    const unclosedMath = "引言\n\n$$\n\\begin{aligned}\na &= 1 \\\\\n\nb &= 2"
    expect(splitMarkdownBlocks(unclosedMath)).toEqual(["引言", "$$\n\\begin{aligned}\na &= 1 \\\\\n\nb &= 2"])
  })

  test("GFM 表格、引用块、紧/松列表、嵌套子列表、缩进代码块与流式半截列表前缀保护", () => {
    const tableAndQuote = [
      "| 变量 | (1) OLS |",
      "| --- | ---: |",
      "| Treat | 0.351*** |",
      "",
      "> 引用第一段",
      ">",
      "> 引用第二段",
      "",
      "结束段落",
    ].join("\n")
    expect(splitMarkdownBlocks(tableAndQuote)).toEqual([
      "| 变量 | (1) OLS |\n| --- | ---: |\n| Treat | 0.351*** |",
      "> 引用第一段\n>\n> 引用第二段",
      "结束段落",
    ])

    // 松散列表 + 缩进续段 + 缩进代码块 + 嵌套子列表全部保留为同一块
    const looseList = [
      "1. 第一步",
      "  - 子项 A",
      "  - 子项 B",
      "",
      "   续段说明",
      "",
      "       # 缩进代码块",
      "       x = 1",
      "",
      "       y = 2",
      "",
      "2. 第二步",
      "",
      "普通段落",
    ].join("\n")
    expect(splitMarkdownBlocks(looseList)).toEqual([
      looseList.slice(0, looseList.lastIndexOf("\n\n普通段落")),
      "普通段落",
    ])

    // 列表项内嵌 2 空格围栏代码块含空行 + 松散下一项
    const listWithFence = "- 项一\n  ```py\n  a = 1\n\n  b = 2\n  ```\n\n- 项二\n\n普通段落"
    expect(splitMarkdownBlocks(listWithFence)).toEqual([
      "- 项一\n  ```py\n  a = 1\n\n  b = 2\n  ```\n\n- 项二",
      "普通段落",
    ])

    // 段落紧贴列表后接松散项不误拆
    const paraThenList = "结论如下：\n- 第一项\n\n- 第二项\n\n独立后段"
    expect(splitMarkdownBlocks(paraThenList)).toEqual([
      "结论如下：\n- 第一项\n\n- 第二项",
      "独立后段",
    ])

    // 流式半截列表前缀（`-` / `2`）不提前切分；分隔线 `---` 正常切分
    expect(splitMarkdownBlocks("- 第一项\n\n-")).toEqual(["- 第一项\n\n-"])
    expect(splitMarkdownBlocks("1. 第一项\n\n2")).toEqual(["1. 第一项\n\n2"])
    expect(splitMarkdownBlocks("- 第一项\n\n---")).toEqual(["- 第一项", "---"])
  })

  test("引用式链接定义与脚注定义安全回退整篇 [markdown]", () => {
    const refLink = "参见 [实证论文][paper] 的设定。\n\n另一段说明。\n\n[paper]: https://example.com/paper"
    expect(splitMarkdownBlocks(refLink)).toEqual([refLink])

    const multiLineRef = "参见 [链接][ref]。\n\n[ref]:\n  https://example.com"
    expect(splitMarkdownBlocks(multiLineRef)).toEqual([multiLineRef])

    const footnote = "主结果稳健[^1]。\n\n其他说明。\n\n[^1]: 详见附录表 A1。"
    expect(splitMarkdownBlocks(footnote)).toEqual([footnote])

    const quotedRef = "正文 [引文][q]。\n\n> [q]: https://example.com/q"
    expect(splitMarkdownBlocks(quotedRef)).toEqual([quotedRef])
  })
})

/** 仅归一化 remark-rehype 在顶层块元素间插入的纯换行文本节点（保留代码块内部所有换行）。 */
function normalizeInterBlockNewlines(html: string): string {
  return html.replace(/<\/(p|h[1-6]|table|blockquote|ul|ol|div|hr|pre|span)>\n<(p|h[1-6]|table|blockquote|ul|ol|div|hr|pre|span)\b/g, "</$1><$2")
}

describe("Items <Md /> 分块渲染 DOM 逐字节等价性与零额外包装不变量", () => {
  test("长实证报告（含公式+三线表+代码块+引用+松散列表）live=true/false 逐字节一致，且与未切分整篇渲染 DOM 完全等价", () => {
    mockStoreReadOnly(false)
    const report = buildEmpiricalReport()
    expect(report.length).toBeGreaterThan(10_000)
    const blocks = splitMarkdownBlocks(report)
    expect(blocks.length).toBeGreaterThan(30)

    const liveHtml = renderToStaticMarkup(createElement(Md, { text: report, live: true }))
    const staticHtml = renderToStaticMarkup(createElement(Md, { text: report, live: false }))
    const unsplitHtml = `<div class="prose-ks min-w-0">${renderToStaticMarkup(createElement(MdBlock, { text: report, readOnly: false }))}</div>`

    expect(liveHtml.startsWith('<div class="prose-ks min-w-0 live">')).toBe(true)
    expect(staticHtml.startsWith('<div class="prose-ks min-w-0">')).toBe(true)
    // 1) live=true 与 live=false 除根容器 `live` class 外逐字节 100% 一致
    expect(liveHtml.replace('<div class="prose-ks min-w-0 live">', '<div class="prose-ks min-w-0">')).toBe(staticHtml)
    // 2) 分块渲染与整篇不切分渲染除顶层块元素间纯 `\n` 空白文本节点外逐字节 100% 一致
    expect(normalizeInterBlockNewlines(staticHtml)).toBe(normalizeInterBlockNewlines(unsplitHtml))
    expect(liveHtml).toContain('class="katex-display"')
    expect(liveHtml).toContain('<td style="text-align:right" class="num">0.351***</td>')
    expect(liveHtml).toContain("ks-code-block")
  }, 20_000)

  test("含引用式链接、脚注、空多美元行与流式半截公式/代码块/列表时 live=true/false 及未切分渲染全部等价", () => {
    mockStoreReadOnly(false)
    const cases = [
      "参见 [附录][app]。\n\n补充说明。\n\n[app]: https://example.com/appendix",
      "结论见注解[^1]。\n\n下段。\n\n[^1]: 聚类标准误在城市层级。",
      "Before\n\n$$$$\n\n# Real Heading\n\n| A | B |\n| --- | --- |\n| 1 | 2 |",
      "第一段\n\n$$\n\\begin{aligned}\na &= 1 \\\\\n\nb &= 2",
      "第一段\n\n```python\nx = 1\n\ny = 2",
      "1. 第一步\n\n2",
      "- 第一项\n\n-",
      "",
    ]
    for (const text of cases) {
      const liveHtml = renderToStaticMarkup(createElement(Md, { text, live: true }))
      const staticHtml = renderToStaticMarkup(createElement(Md, { text, live: false }))
      const unsplitHtml = `<div class="prose-ks min-w-0">${renderToStaticMarkup(createElement(MdBlock, { text, readOnly: false }))}</div>`
      expect(liveHtml.replace('<div class="prose-ks min-w-0 live">', '<div class="prose-ks min-w-0">')).toBe(staticHtml)
      expect(normalizeInterBlockNewlines(staticHtml)).toBe(normalizeInterBlockNewlines(unsplitHtml))
    }
  })

  test("MdBlock 是 React.memo 包装组件、不额外包一层 div 且支持 readOnly 演示降级", () => {
    mockStoreReadOnly(true)
    expect((MdBlock as any).$$typeof).toBe(Symbol.for("react.memo"))
    const blockHtml = renderToStaticMarkup(createElement(MdBlock, { text: "单段文本", readOnly: false }))
    expect(blockHtml).toBe("<p>单段文本</p>")
    const readOnlyHtml = renderToStaticMarkup(createElement(Md, { text: "查看 [外链](https://example.com)\n\n第二段", live: true }))
    expect(readOnlyHtml).not.toContain("<a ")
    expect(readOnlyHtml).toContain("<span>外链</span>")
  })

  test("10KB+ 实证报告全部 30 个流式半截中间态，分块渲染均与未切分渲染 DOM 等价", () => {
    mockStoreReadOnly(false)
    const report = buildEmpiricalReport()
    for (let s = 1; s <= 30; s++) {
      const partial = report.slice(0, s === 30 ? report.length : Math.floor((report.length * s) / 30))
      const liveHtml = renderToStaticMarkup(createElement(Md, { text: partial, live: true }))
      const unsplitHtml = `<div class="prose-ks min-w-0 live">${renderToStaticMarkup(createElement(MdBlock, { text: partial, readOnly: false }))}</div>`
      expect(normalizeInterBlockNewlines(liveHtml)).toBe(normalizeInterBlockNewlines(unsplitHtml))
    }
  }, 20_000)
})

describe("流式 30 步追加 Memo 命中实测与耗时对比（真实 React 19 Fiber Reconciler）", () => {
  test("10KB+ 实证报告 30 步流式追加：已完成前缀块 MdBlock 渲染次数恒为 1，解析字符量与耗时显著下降", () => {
    mockStoreReadOnly(false)
    const { container } = installMinimalDom()
    const report = buildEmpiricalReport()
    expect(report.length).toBeGreaterThan(10_000)

    // 构造 30 步流式前缀（每步推进约 1/30，最后一步到达全文）
    const steps = 30
    const prefixes: string[] = []
    for (let s = 1; s <= steps; s++) {
      const end = s === steps ? report.length : Math.floor((report.length * s) / steps)
      prefixes.push(report.slice(0, end))
    }

    const finalBlocks = splitMarkdownBlocks(report)
    const blockRenderCounts = new Map<string, number>()
    let liveParsedChars = 0
    let livePrepareCalls = 0
    const origPrepare = mathMod.prepareMathMarkdown
    const spy = spyOn(mathMod, "prepareMathMarkdown").mockImplementation((input: string) => {
      livePrepareCalls++
      liveParsedChars += input.length
      blockRenderCounts.set(input, (blockRenderCounts.get(input) ?? 0) + 1)
      return origPrepare(input)
    })
    restores.push(() => spy.mockRestore())

    // 1. 实测 live=true（分块 + React.memo）30 步真实 Fiber 增量渲染
    const rootLive = createRoot(container as unknown as Element)
    const tLive0 = performance.now()
    for (const partial of prefixes) {
      flushSync(() => {
        rootLive.render(createElement(Md, { text: partial, live: true }))
      })
    }
    const liveMs = performance.now() - tLive0

    // 验证真实 DOM 完整渲染且零多余包裹 div（.prose-ks 直接子元素为 h1/p/table/blockquote/.ks-code-block 等）
    const proseDiv = container.children[0]!
    expect(proseDiv.className).toBe("prose-ks min-w-0 live")
    expect(proseDiv.querySelectorAllByClass("katex").length).toBeGreaterThan(20)
    expect(proseDiv.querySelectorAllByClass("katex-display").length).toBeGreaterThan(10)
    expect(proseDiv.querySelectorAllByClass("ks-table-block").length).toBe(17)
    expect(proseDiv.children.every((el) => el.tagName !== "DIV" || el.className === "ks-code-block" || el.className.startsWith("ks-table-block"))).toBe(true)

    // 核心断言 1：每一个已冻结的最终块在整个 30 步流式期间，MdBlock 仅渲染恰好 1 次！
    const frozenBlocks = finalBlocks.slice(0, -1)
    expect(frozenBlocks.length).toBeGreaterThan(30)
    for (const blk of frozenBlocks) {
      expect(blockRenderCounts.get(blk)).toBe(1)
    }

    // 核心断言 2：流式结束（live: true → false）收尾帧所有已完成 MdBlock 100% 命中 memo（0 次重解析）
    const callsBeforeFinish = livePrepareCalls
    flushSync(() => {
      rootLive.render(createElement(Md, { text: report, live: false }))
    })
    expect(livePrepareCalls).toBe(callsBeforeFinish)
    expect(proseDiv.className).toBe("prose-ks min-w-0")

    flushSync(() => { rootLive.unmount() })

    // 2. 对比基线：改造前整篇单块渲染（<MdBlock text={partial} />）在相同 30 步流式序列上的全量重解析耗时与字符量
    let fullParsedChars = 0
    let fullPrepareCalls = 0
    spy.mockImplementation((input: string) => {
      fullPrepareCalls++
      fullParsedChars += input.length
      return origPrepare(input)
    })

    const containerFull = container.ownerDocument.createElement("div")
    const rootFull = createRoot(containerFull as unknown as Element)
    const tFull0 = performance.now()
    for (const partial of prefixes) {
      flushSync(() => {
        rootFull.render(createElement("div", { className: "prose-ks min-w-0 live" }, createElement(MdBlock, { text: partial, readOnly: false })))
      })
    }
    const fullMs = performance.now() - tFull0
    flushSync(() => { rootFull.unmount() })

    // 验证全量基线每步都完整重算，而分块 memo 显著减少重复解析字符量（> 80% 缩减）
    expect(fullPrepareCalls).toBe(steps)
    expect(liveParsedChars).toBeLessThan(fullParsedChars * 0.25)
    expect(liveMs).toBeLessThan(fullMs)

    // 仅在显式开启时打印基准数字（日常跑单测保持静默干净）
    if (process.env.KS_BENCH_MD === "1") {
      console.info(
        `[MdBlock Memo Bench] report=${report.length}B blocks=${finalBlocks.length} steps=${steps} ` +
          `live(memo)=${liveMs.toFixed(1)}ms (${liveParsedChars} chars, ${livePrepareCalls} calls) vs ` +
          `full(unsplit)=${fullMs.toFixed(1)}ms (${fullParsedChars} chars, ${fullPrepareCalls} calls) ` +
          `speedup=${(fullMs / Math.max(liveMs, 0.1)).toFixed(2)}x charReduction=${((1 - liveParsedChars / fullParsedChars) * 100).toFixed(1)}%`,
      )
    }
  }, 20_000)

  test("列表内嵌引用/脚注定义回退整篇，同行闭合重开 $$ 保持未拆", () => {
    const listRef = "见 [官网][k]\n\n- [k]: https://example.com"
    expect(splitMarkdownBlocks(listRef)).toEqual([listRef])
    const sameLineReopen = "$$\na = 1\n$$ and $$\nb = 2\n\nc = 3\n$$"
    expect(splitMarkdownBlocks(sameLineReopen)).toEqual([sameLineReopen])
  })
})
