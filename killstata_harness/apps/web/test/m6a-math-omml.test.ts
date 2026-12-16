import { describe, expect, test } from "bun:test"
import * as React from "react"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { SavedResult } from "../../../packages/contract/src"
import { Md } from "../src/components/Items"
import { MarkdownPreview } from "../src/components/Preview"
import { escapeCurrencyDollars, prepareMathMarkdown, splitMarkdownMath } from "../src/math"
import { latexToOmml, markdownToWordHtml, resultsToWordHtml } from "../src/omml"

describe("M6a math.ts 货币防护与离线 KaTeX 渲染", () => {
  test("escapeCurrencyDollars 保护 $100 / $50 to $100 / $50-$100 不被误判为数学公式，同时保留真实公式与代码块", () => {
    expect(escapeCurrencyDollars("样本人均收入为 $100 美元。")).toContain("\\$100")
    expect(escapeCurrencyDollars("价格区间在 $50 to $100 之间。")).toBe("价格区间在 \\$50 to \\$100 之间。")
    expect(escapeCurrencyDollars("预算约 $50-$100 或 ($1,200.50)。")).toBe("预算约 \\$50-\\$100 或 (\\$1,200.50)。")
    expect(escapeCurrencyDollars("预算为 $100（区间 $50-$100）")).toBe("预算为 \\$100（区间 \\$50-\\$100）")
    expect(escapeCurrencyDollars("合计 $100 + $200 万元")).toContain("\\$100")

    // 真实 LaTeX 与代码块不受误转义
    expect(escapeCurrencyDollars("$ATT = \\frac{1}{N}\\sum_{i=1}^N \\tau_i$")).toBe("$ATT = \\frac{1}{N}\\sum_{i=1}^N \\tau_i$")
    expect(escapeCurrencyDollars("$1 + 1$ 与 $0.05$ 与 $2\\pi$")).toBe("$1 + 1$ 与 $0.05$ 与 $2\\pi$")
    expect(escapeCurrencyDollars("$$Y_{it} = \\alpha + \\beta D_{it}$$")).toBe("$$Y_{it} = \\alpha + \\beta D_{it}$$")
    expect(escapeCurrencyDollars("行内 `$100` 与围栏：\n```bash\necho $100\n```")).toBe("行内 `$100` 与围栏：\n```bash\necho $100\n```")

    const segs = splitMarkdownMath("费用 $50 to $100，系数 $\\hat{\\beta}_1$。")
    expect(segs.some((s) => s.kind === "inline-math" && s.value === "\\hat{\\beta}_1")).toBe(true)
    expect(segs.filter((s) => s.kind === "inline-math")).toHaveLength(1)
  })

  test("Items <Md /> 离线 KaTeX 渲染公式、保护货币、右对齐带星号数值并展示代码块语言头", () => {
    const internal = (React as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE
    const prevH = internal.H
    internal.H = {
      useState: (init: any) => [typeof init === "function" ? init() : init, () => {}],
      useEffect: () => {},
      useRef: (v: any) => ({ current: v }),
      useSyncExternalStore: (_sub: any, snap: any) => snap(),
    }
    try {
      const md = [
        "价格在 $50 to $100 之间。",
        "",
        "$$Y_{it} = \\alpha + \\beta D_{it}$$",
        "",
        "其中 $ATT = \\frac{1}{N}\\sum_{i=1}^N \\tau_i$。",
        "",
        "| 变量 | (1) OLS |",
        "| --- | --- |",
        "| Treat | 0.351*** |",
        "",
        "```python",
        "x = 1",
        "```",
      ].join("\n")

      const html = renderToStaticMarkup(createElement(Md, { text: md }))
      expect(html).toContain('class="katex"')
      expect(html).toContain('class="katex-display"')
      expect(html).toContain("价格在 $50 to $100 之间。")
      expect(html).toContain('<td style="text-align:right" class="num">0.351***</td>')
      expect(html).toContain("ks-code-block")
      expect(html).toContain("python")
      expect(html).toContain('aria-label="复制代码"')
    } finally {
      internal.H = prevH
    }
  })

  test("Items <Md /> 与 omml.ts 保护中文引号、粗体、复合单位与中文语境下的货币金额，同时保留全部真实公式与畸形降级", () => {
    const internal = (React as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE
    const prevH = internal.H
    internal.H = {
      useState: (init: any) => [typeof init === "function" ? init() : init, () => {}],
      useEffect: () => {},
      useRef: (v: any) => ({ current: v }),
      useSyncExternalStore: (_sub: any, snap: any) => snap(),
    }
    try {
      const currencyCases = [
        "预算为“$100”和“$200”。",
        "「$100」与「$200」",
        "【$100】和【$200】",
        "**$100** 和 **$200**",
        "融资 $100亿美元，估值 $200亿美元",
        "价格为$100或$200左右",
      ]
      for (const s of currencyCases) {
        const mdHtml = renderToStaticMarkup(createElement(Md, { text: s }))
        expect(mdHtml).not.toContain('class="katex"')
        expect(mdHtml).toContain("$100")
        expect(mdHtml).toContain("$200")

        const wordHtml = markdownToWordHtml(s)
        expect(wordHtml).not.toContain("<m:oMath")
        expect(wordHtml).toContain("$100")
        expect(wordHtml).toContain("$200")
      }

      const validMathHtml = renderToStaticMarkup(
        createElement(Md, {
          text: [
            "显著性 $0.05$，计算 $1 + 1$，常数 $2\\pi$，拟合优度 $R^2 = 0.85$，平均处理效应 $ATT = \\frac{1}{N}\\sum_{i=1}^N \\tau_i$。",
            "",
            "$$Y_{it} = \\alpha + \\beta D_{it}$$",
            "",
            "行内代码 `$100` 与畸形公式 $\\frac{1$。",
          ].join("\n"),
        }),
      )
      expect(validMathHtml).toContain('class="katex"')
      expect(validMathHtml).toContain('class="katex-display"')
      expect(validMathHtml).toContain("katex-error")
      expect(validMathHtml).toContain("<code>$100</code>")
    } finally {
      internal.H = prevH
    }
  })

  test("Iter3 全量数学表达式、货币散文、混合语境双侧 (<Md /> + OMML) 回归与幂等性", () => {
    const internal = (React as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE
    const prevH = internal.H
    internal.H = {
      useState: (init: any) => [typeof init === "function" ? init() : init, () => {}],
      useEffect: () => {},
      useRef: (v: any) => ({ current: v }),
      useSyncExternalStore: (_sub: any, snap: any) => snap(),
    }
    try {
      const validMathCases = [
        "$0, 1$",
        "$1, 2, 3$",
        "$100!$",
        "$1 | X$",
        "$1 ~ 2$",
        "$100 $",
        "$A^+$",
        "$[0, 1)$",
        "$Treat \\times Post$",
        "$1 + 1$",
        "$5$",
        "$0.05$",
        "$10^{3}$",
        "$2\\pi$",
        "$R^2 = 0.85$",
        "$ATT = \\frac{1}{N}\\sum_{i=1}^N \\tau_i$",
        "$x_i = 100$",
        "$100\\text{美元}$",
        "$100 - 20$",
        "$100 / 2$",
        "$100 * 2$",
        "$100 > 50$",
        "$+$",
        "$x^-$",
        "$10^{-3}$",
        "$|x|$",
        "$$Y_{it} = \\alpha_i + \\gamma_t + \\beta D_{it} + \\varepsilon_{it}$$",
      ]

      for (const expr of validMathCases) {
        expect(escapeCurrencyDollars(escapeCurrencyDollars(expr))).toBe(escapeCurrencyDollars(expr))
        const mdHtml = renderToStaticMarkup(createElement(Md, { text: expr }))
        expect(mdHtml).toContain('class="katex"')
        expect(mdHtml).not.toContain("katex-error")

        const wordHtml = markdownToWordHtml(expr)
        expect(wordHtml).toContain("<m:oMath")
      }

      // 畸形公式 $\frac{1$ 不抛异常且在 <Md /> 中降级为 .katex-error
      expect(escapeCurrencyDollars(escapeCurrencyDollars("$\\frac{1$"))).toBe(escapeCurrencyDollars("$\\frac{1$"))
      const malformedHtml = renderToStaticMarkup(createElement(Md, { text: "$\\frac{1$" }))
      expect(malformedHtml).toContain("katex-error")

      const currencyProseCases = [
        "$100+$200=$300",
        "增长了$100%，下降了$50%",
        "$100(约700元) 和 $200(约1400元)",
        "$100/人 和 $200/人",
        "A costs $50\nand B costs $100.",
        "预算为“$100”和“$200”。",
        "「$100」与「$200」",
        "【$100】和【$200】",
        "**$100** 和 **$200**",
        "融资 $100亿美元，估值 $200亿美元",
        "价格为$100或$200左右",
        "$50 to $100",
        "$100",
        "The price is $50 for `item_a` and $100 for `item_b`.",
        "Use $HOME and $PATH",
        "| $100 | $200 |",
        "Costs $1 + $2 in total",
        "$100, 同比增长$20%",
        "$500美元（约合$3,500元）",
        "约$100M到$200M",
      ]

      for (const prose of currencyProseCases) {
        expect(escapeCurrencyDollars(escapeCurrencyDollars(prose))).toBe(escapeCurrencyDollars(prose))
        const mdHtml = renderToStaticMarkup(createElement(Md, { text: prose }))
        expect(mdHtml).not.toContain('class="katex"')
        expect(mdHtml).not.toContain("katex-error")

        const wordHtml = markdownToWordHtml(prose)
        expect(wordHtml).not.toContain("<m:oMath")
      }

      const mixedCases = [
        "增长了$100%，且模型为 $y = x$",
        "Price is $100, and $x = 1$",
        "$100M $x = 1$",
        "$100 $x = 1$",
        "$100+$x$",
        "$100, $x$",
        "$100! $x$",
        "| $100 | $x$ |",
      ]
      for (const mixed of mixedCases) {
        expect(escapeCurrencyDollars(escapeCurrencyDollars(mixed))).toBe(escapeCurrencyDollars(mixed))
        const mdHtml = renderToStaticMarkup(createElement(Md, { text: mixed }))
        expect((mdHtml.match(/class="katex"/g) ?? []).length).toBe(1)
        const wordHtml = markdownToWordHtml(mixed)
        expect((wordHtml.match(/<m:oMath(?=[ >])/g) ?? []).length).toBe(1)
      }
    } finally {
      internal.H = prevH
    }
  })

  test("prepareMathMarkdown / <Md /> / <MarkdownPreview /> 清理空多美元围栏行且保护反引号行内代码", () => {
    const internal = (React as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE
    const prevH = internal.H
    internal.H = {
      useState: (init: any) => [typeof init === "function" ? init() : init, () => {}],
      useEffect: () => {},
      useRef: (v: any) => ({ current: v }),
      useSyncExternalStore: (_sub: any, snap: any) => snap(),
    }
    try {
      for (const fence of ["$$$$", "$$   $$", "$$$"]) {
        const md = [
          "Before",
          "",
          fence,
          "",
          "# Real Heading",
          "",
          "| A | B |",
          "| --- | --- |",
          "| 1 | 2 |",
        ].join("\n")

        const mdHtml = renderToStaticMarkup(createElement(Md, { text: md }))
        expect(mdHtml).toContain("<h1>Real Heading</h1>")
        expect(mdHtml).toContain("<table>")
        expect(mdHtml).not.toContain("katex-error")

        const previewHtml = renderToStaticMarkup(createElement(MarkdownPreview, { text: md }))
        expect(previewHtml).toContain("<h1>Real Heading</h1>")
        expect(previewHtml).toContain("<table>")
        expect(previewHtml).not.toContain("katex-error")
      }

      // 反引号行内代码 ```foo` 不应误开启代码块围栏，后续 $$$$ 仍被清理；真正围栏内的 $$$$ 保持原样
      const backtickInline = "```foo`\n$$$$\n# Real Heading"
      const backtickPrepared = prepareMathMarkdown(backtickInline)
      expect(backtickPrepared).toContain("\n\n# Real Heading")
      const backtickHtml = renderToStaticMarkup(createElement(Md, { text: backtickInline }))
      expect(backtickHtml).toContain("<h1>Real Heading</h1>")
      expect(backtickHtml).not.toContain("katex-error")

      const realFence = "```md\n$$$$\n```"
      expect(prepareMathMarkdown(realFence)).toBe(realFence)
    } finally {
      internal.H = prevH
    }
  })
})

describe("M6a omml.ts Word 三线表与原生 OMML 公式", () => {
  test("latexToOmml 转换方程为原生 OMML 并安全降级畸形公式", () => {
    const block = latexToOmml("Y_{it} = \\alpha + \\frac{1}{N}\\sum_{i=1}^N \\hat{\\beta}_i", true)
    expect(block).toContain('<m:oMathPara xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math">')
    expect(block).toContain("<m:oMath")
    expect(block).toContain("<m:f>")
    expect(block).toContain("<m:nary>")
    expect(block).toContain("<m:t>")

    // 畸形 LaTeX 不抛异常且转义
    const bad = latexToOmml("\\frac{1<script>", false)
    expect(bad).not.toContain("<script>")
    expect(bad).toContain("&lt;script&gt;")
  })

  test("markdownToWordHtml 与 resultsToWordHtml 输出三线表、OMML 并防 XSS 注入", () => {
    const md = [
      "$$Y_{it} = \\alpha + \\beta D_{it}$$",
      "",
      "| 变量 | 系数 |",
      "| --- | --- |",
      "| <script>alert('xss')</script> | 0.500** |",
      "| [危险链接](javascript:alert(1)) | 0.100 |",
    ].join("\n")

    const html = markdownToWordHtml(md)
    expect(html).toContain('<m:oMathPara xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math">')
    expect(html).toContain("<m:oMath")
    expect(html).toContain("border-top:1.5pt solid")
    expect(html).toContain("border-bottom:1.5pt solid")
    expect(html).not.toContain("border-left")
    expect(html).not.toContain("border-right")
    expect(html).not.toContain("<script>")
    expect(html).toContain("&lt;script&gt;")
    expect(html).not.toContain("javascript:")

    const cols: SavedResult[] = [
      {
        id: "r1",
        threadId: "t1",
        turnId: "turn1",
        path: "m1.json",
        modifiedAt: 1,
        summary: {
          label: "基准",
          dependent: "y",
          library: "pyfixest",
          modelClass: "Feols",
          spec: "y ~ treat",
          vcovType: "CRV1",
          nobs: 500,
          clusters: { variables: ["firm"], counts: { firm: 50 } },
          fixedEffects: ["firm"],
          terms: [{ name: "treat", estimate: 0.42, stdError: 0.08, p: 0.001 }],
          termCount: 1,
        },
      },
    ]
    const resHtml = resultsToWordHtml(cols)
    expect(resHtml).toContain("border-top:1.5pt solid")
    expect(resHtml).toContain("border-bottom:1.5pt solid")
    expect(resHtml).toContain("0.420")
    expect(resHtml).toContain("(0.080)")
    expect(resHtml).not.toContain("***")
  })

  test("markdownToWordHtml 遇到空 $$$$ 块不吞并后续文档且 URL 中的 * 不被转为 <em>", () => {
    const emptyBlockHtml = markdownToWordHtml("Before\n\n$$$$\n\n# Real Heading\n\nReal paragraph.")
    expect(emptyBlockHtml).toContain("Before")
    expect(emptyBlockHtml).toContain("<h1 ")
    expect(emptyBlockHtml).toContain("Real Heading</h1>")
    expect(emptyBlockHtml).toContain("Real paragraph.</p>")

    const starUrlHtml = markdownToWordHtml("查看 [带星链接](https://example.com/a*b*c) 与 **加粗**。")
    expect(starUrlHtml).toContain('<a href="https://example.com/a*b*c">带星链接</a>')
    expect(starUrlHtml).not.toContain("<em>b</em>")
    expect(starUrlHtml).toContain("<strong>加粗</strong>")
  })

  test("Iter4 回归：markdownToWordHtml 跳过孤立 $$$ 与 ```foo`、计量经济学数值公式保留、混合边界防护与长段落栈安全", () => {
    // 1. markdownToWordHtml 对孤立 $$$ 与行首 ```foo` 均不吞并后续标题与表格
    for (const marker of ["$$$", "$$$$", "$$   $$", "```foo`"]) {
      const md = [
        "Before",
        "",
        marker,
        "",
        "# Real Heading",
        "",
        "| A | B |",
        "| --- | --- |",
        "| 1 | 2 |",
      ].join("\n")
      const wordHtml = markdownToWordHtml(md)
      expect(wordHtml).toContain("<h1 ")
      expect(wordHtml).toContain("Real Heading</h1>")
      expect(wordHtml).toContain("<table ")
      expect(wordHtml).not.toContain("<pre ")
    }
    // 紧接段落的 ```foo` 与 $$$ 也不陷入死循环且保留后续标题
    expect(markdownToWordHtml("Before\n```foo`\n# Real Heading")).toContain("Real Heading</h1>")
    expect(markdownToWordHtml("Before\n$$$\n# Real Heading")).toContain("Real Heading</h1>")
    // 真正围栏代码块仍生成 <pre>
    expect(markdownToWordHtml("```py\nx = 1\n```")).toContain("<pre ")

    const internal = (React as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE
    const prevH = internal.H
    internal.H = {
      useState: (init: any) => [typeof init === "function" ? init() : init, () => {}],
      useEffect: () => {},
      useRef: (v: any) => ({ current: v }),
      useSyncExternalStore: (_sub: any, snap: any) => snap(),
    }
    try {
      // 2. 含计量经济变量名（price/cost/total）的数值开头公式在有运算符时保留 KaTeX + OMML
      const econFormulas = [
        "$2 \\times (price - cost)$",
        "$1 + total$",
        "$1 + cost$",
        "$0 < price < 100$",
        "$1 + |x|$",
        "$1 | X$",
        "$|x|$",
      ]
      for (const expr of econFormulas) {
        expect(escapeCurrencyDollars(expr)).toBe(expr)
        const mdHtml = renderToStaticMarkup(createElement(Md, { text: expr }))
        expect(mdHtml).toContain('class="katex"')
        expect(mdHtml).not.toContain("katex-error")
        expect(markdownToWordHtml(expr)).toContain("<m:oMath")
      }

      // 货币短语仍准确转义
      for (const prose of ["$100 total $x$", "$100 total cost $x$", "Costs $1 + $2 in total", "$100(approx) and $200"]) {
        const mdHtml = renderToStaticMarkup(createElement(Md, { text: prose }))
        expect(mdHtml).toContain(prose.includes("$100") ? "$100" : "$1")
        if (prose.includes("$x$")) {
          expect((mdHtml.match(/class="katex"/g) ?? []).length).toBe(1)
        } else {
          expect(mdHtml).not.toContain('class="katex"')
          expect(markdownToWordHtml(prose)).not.toContain("<m:oMath")
        }
      }

      // 3. 混合边界：表格竖线与全角破折号不误配后续 $x$
      for (const mixed of ["| $100| 200 |$x$ |", "预算$100—$x$", "预算$100–$x$"]) {
        const escaped = escapeCurrencyDollars(mixed)
        expect(escaped).toContain("\\$100")
        expect(escapeCurrencyDollars(escaped)).toBe(escaped)
        const mdHtml = renderToStaticMarkup(createElement(Md, { text: mixed }))
        expect((mdHtml.match(/class="katex"/g) ?? []).length).toBe(1)
        expect(mdHtml).not.toContain("katex-error")
        expect((markdownToWordHtml(mixed).match(/<m:oMath(?=[ >])/g) ?? []).length).toBe(1)
      }
    } finally {
      internal.H = prevH
    }

    // 4. 超长段落非递归 pairValid 栈安全测试
    expect(escapeCurrencyDollars("$100 ".repeat(12000))).toContain("\\$100")
    expect(escapeCurrencyDollars("$x$ ".repeat(5000))).toBe("$x$ ".repeat(5000))
    expect(escapeCurrencyDollars("$x $".repeat(12000))).toBe("$x $".repeat(12000))
  })

  test("omml.ts 表格单元格保留 LaTeX 反斜杠命令且紧凑列表在段落后正确渲染为 ul/ol", () => {
    const tableMd = [
      "| 变量 | 估计量 | 备注 |",
      "| --- | --- | --- |",
      "| $\\hat{\\beta}$ | $Treat \\times Post$ | 含 $\\alpha_i$ 与转义竖线 a\\|b |",
    ].join("\n")
    const tableWordHtml = markdownToWordHtml(tableMd)
    expect(tableWordHtml).toContain("<table")
    expect(tableWordHtml).toContain("<m:oMath")
    // \hat{\beta} 应转为 OMML 戴帽与 β，而不是退化成 hat{beta}
    expect(tableWordHtml).toContain("β")
    expect(tableWordHtml).not.toContain("hat{beta}")
    // \times 应转为 × 而不是 times
    expect(tableWordHtml).toContain("×")
    expect(tableWordHtml).not.toContain("Treat times Post")
    // \alpha_i 应转为 α 与下标
    expect(tableWordHtml).toContain("α")
    expect(tableWordHtml).not.toContain("alpha_i")
    // \| 仍正确反转义为 | 且不拆列
    expect(tableWordHtml).toContain("a|b")

    const tightUlMd = [
      "结论如下：",
      "- 第一项：$R^2 = 0.85$",
      "- 第二项：显著性检验通过",
    ].join("\n")
    const tightUlHtml = markdownToWordHtml(tightUlMd)
    expect(tightUlHtml).toContain("<p style=")
    expect(tightUlHtml).toContain("<ul style=")
    expect(tightUlHtml).toContain("<li>第一项：")
    expect(tightUlHtml).toContain("<li>第二项：显著性检验通过</li>")

    const tightOlMd = [
      "步骤如下：",
      "1. 基准回归",
      "2. 稳健性检验",
    ].join("\n")
    const tightOlHtml = markdownToWordHtml(tightOlMd)
    expect(tightOlHtml).toContain("<p style=")
    expect(tightOlHtml).toContain("<ol style=")
    expect(tightOlHtml).toContain("<li>基准回归</li>")
    expect(tightOlHtml).toContain("<li>稳健性检验</li>")
  })

  test("math.ts 与 omml.ts 在长空格和大量未闭合方括号输入下保持线性时间（无 O(N^2) 回溯）", () => {
    const t0 = performance.now()
    const spaced1 = prepareMathMarkdown(`$+${" ".repeat(50_000)}x$`)
    const spaced2 = prepareMathMarkdown(`$a${" ".repeat(50_000)}$`)
    const mathMs = performance.now() - t0
    expect(spaced1).toBe(`$+${" ".repeat(50_000)}x$`)
    expect(spaced2).toBe(`$a${" ".repeat(50_000)}$`)
    expect(mathMs).toBeLessThan(80)

    const t1 = performance.now()
    const wordHtml = markdownToWordHtml(`${"[a".repeat(20_000)} [链接](https://example.com)`)
    const ommlMs = performance.now() - t1
    expect(wordHtml).toContain('<a href="https://example.com">链接</a>')
    expect(ommlMs).toBeLessThan(80)
  })
})
