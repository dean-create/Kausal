import { afterEach, describe, expect, test } from "bun:test"
import * as React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { CodeAndDiffView } from "../src/components/CodeAndDiffView"
import {
  buildSideBySideRows,
  collapseDiffContext,
  computeLineDiff,
  detectCodeLanguage,
  isCodeHighlightable,
  tokenizeCodeLine,
  type CodeLang,
} from "../src/lib/code-syntax-diff"

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
})

function replaceFetch(fn: (...args: unknown[]) => Promise<Response>) {
  globalThis.fetch = Object.assign(fn, { preconnect: originalFetch.preconnect }) as typeof fetch
}

function renderStateful<T>(renderFn: () => T) {
  const internal = (React as unknown as {
    __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE: { H: unknown }
  }).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE
  const cells: unknown[] = []
  let pendingEffects: Array<{ idx: number; fn: () => void | (() => void); deps?: unknown[] }> = []
  let cursor = 0

  const depsChanged = (prev?: unknown[], next?: unknown[]) => {
    if (!prev || !next || prev.length !== next.length) return true
    return prev.some((v, i) => !Object.is(v, next[i]))
  }

  const dispatcher = {
    useState(init: unknown) {
      const i = cursor++
      if (cells[i] === undefined) cells[i] = typeof init === "function" ? (init as () => unknown)() : init
      const set = (next: unknown) => {
        cells[i] = typeof next === "function" ? (next as (prev: unknown) => unknown)(cells[i]) : next
      }
      return [cells[i], set]
    },
    useMemo(fn: () => unknown, deps?: unknown[]) {
      const i = cursor++
      const slot = cells[i] as { value: unknown; deps?: unknown[] } | undefined
      if (!slot || depsChanged(slot.deps, deps)) {
        cells[i] = { value: fn(), deps }
      }
      return (cells[i] as { value: unknown }).value
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const i = cursor++
      const slot = cells[i] as { deps?: unknown[] } | undefined
      if (!slot || depsChanged(slot.deps, deps)) {
        pendingEffects.push({ idx: i, fn, deps })
      }
    },
    useRef(init: unknown) {
      const i = cursor++
      if (cells[i] === undefined) cells[i] = { current: init }
      return cells[i]
    },
    useCallback<F>(fn: F) {
      cursor++
      return fn
    },
  }

  const render = (): T => {
    cursor = 0
    pendingEffects = []
    const prevH = internal.H
    internal.H = dispatcher
    let out: T
    try {
      out = renderFn()
    } finally {
      internal.H = prevH
    }
    for (const eff of pendingEffects) {
      const prev = cells[eff.idx] as { cleanup?: () => void } | undefined
      if (typeof prev?.cleanup === "function") prev.cleanup()
      const cleanup = eff.fn()
      cells[eff.idx] = { deps: eff.deps, cleanup }
    }
    return out
  }

  return {
    render,
    unmount() {
      for (const cell of cells) {
        const c = cell as { cleanup?: () => void } | undefined
        if (typeof c?.cleanup === "function") c.cleanup()
      }
    },
  }
}

function findElements(
  node: unknown,
  predicate: (el: React.ReactElement<Record<string, unknown>>) => boolean,
  out: Array<React.ReactElement<Record<string, unknown>>> = [],
): Array<React.ReactElement<Record<string, unknown>>> {
  if (!node || typeof node !== "object") return out
  if (Array.isArray(node)) {
    for (const item of node) findElements(item, predicate, out)
    return out
  }
  if (React.isValidElement<Record<string, unknown>>(node)) {
    if (predicate(node)) out.push(node)
    if (typeof node.type === "function") {
      const rendered = (node.type as (p: Record<string, unknown>) => unknown)(node.props)
      findElements(rendered, predicate, out)
    } else if (node.props?.children !== undefined) {
      findElements(node.props.children, predicate, out)
    }
  }
  return out
}

function textContent(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node)
  if (Array.isArray(node)) return node.map(textContent).join("")
  if (React.isValidElement<Record<string, unknown>>(node)) {
    if (typeof node.type === "function") {
      return textContent((node.type as (p: Record<string, unknown>) => unknown)(node.props))
    }
    return textContent(node.props.children)
  }
  return ""
}

describe("detectCodeLanguage & isCodeHighlightable", () => {
  test("识别 Python/Stata/R/JSON/LaTeX 及扩展可高亮脚本", () => {
    expect(detectCodeLanguage("scripts/run_did.py")).toBe("python")
    expect(detectCodeLanguage("scripts/MAIN.PY")).toBe("python")
    expect(detectCodeLanguage("model.do")).toBe("stata")
    expect(detectCodeLanguage("pkg/myest.ado")).toBe("stata")
    expect(detectCodeLanguage("analysis.R")).toBe("r")
    expect(detectCodeLanguage("report.Rmd")).toBe("r")
    expect(detectCodeLanguage("result.json")).toBe("json")
    expect(detectCodeLanguage("table1.tex")).toBe("tex")
    expect(detectCodeLanguage("notes.txt")).toBe("plain")
    expect(detectCodeLanguage("query.sql")).toBe("plain")

    expect(isCodeHighlightable("run.py")).toBe(true)
    expect(isCodeHighlightable("est.do")).toBe(true)
    expect(isCodeHighlightable("est.ado")).toBe(true)
    expect(isCodeHighlightable("fit.r")).toBe(true)
    expect(isCodeHighlightable("meta.json")).toBe(true)
    expect(isCodeHighlightable("paper.tex")).toBe(true)
    expect(isCodeHighlightable("build.sh")).toBe(true)
    expect(isCodeHighlightable("query.sql")).toBe(true)
    expect(isCodeHighlightable("config.yml")).toBe(true)
    expect(isCodeHighlightable("config.yaml")).toBe(true)
    expect(isCodeHighlightable("pyproject.toml")).toBe(true)
    expect(isCodeHighlightable("data.csv")).toBe(false)
    expect(isCodeHighlightable("panel.xlsx")).toBe(false)
    expect(isCodeHighlightable("README")).toBe(false)
  })
})

describe("tokenizeCodeLine 词法高亮与保真性", () => {
  const samples: ReadonlyArray<{ lang: CodeLang; line: string }> = [
    { lang: "python", line: 'def run_did(df, col="wage"): # 主回归 1_000' },
    { lang: "python", line: 'msg = f"N={len(df)}, p={0.012e-1}" + r"\\raw\\" + """triple"""' },
    { lang: "stata", line: '  * 行首注释 reghdfe 不会被误判为代码' },
    { lang: "stata", line: 'reghdfe y treat x1, absorb(id year) vce(cluster id) // TWFE 回归' },
    { lang: "stata", line: 'gen double z = a * 2.5 /* 块注释 */ + egen_var' },
    { lang: "stata", line: 'esttab using `"table_main.tex"\', replace' },
    { lang: "stata", line: 'foreach v of varlist x1 x2 { ivreghdfe y (d = z), absorb(id) }' },
    { lang: "r", line: 'library(fixest); fit <- feols(y ~ treat | id + year, data = df) # DiD' },
    { lang: "r", line: 'my_fn <- function(x) df %>% summary(x) # 返回 TRUE' },
    { lang: "json", line: '{"coef": 0.412, "significant": true, "dropped": false, "note": null}' },
    { lang: "tex", line: '\\begin{tabular}{lcc} 50\\% 样本 % 表格注释' },
    { lang: "plain", line: "plain text 123 # not comment" },
    { lang: "python", line: 'unclosed = "missing quote \\' },
    { lang: "python", line: "" },
  ]

  test("所有语言分词拼接严格等于原始行，零丢字", () => {
    for (const { lang, line } of samples) {
      const tokens = tokenizeCodeLine(line, lang)
      expect(tokens.map((t) => t.text).join("")).toBe(line)
    }
  })

  test("准确识别 Python 关键字、函数、字符串、数字与注释", () => {
    const tokens = tokenizeCodeLine('def fit_ols(x=1.5): return pd.read_excel("did.xlsx") # 主模型', "python")
    expect(tokens.some((t) => t.kind === "kw" && t.text === "def")).toBe(true)
    expect(tokens.some((t) => t.kind === "kw" && t.text === "return")).toBe(true)
    expect(tokens.some((t) => t.kind === "fn" && t.text === "fit_ols")).toBe(true)
    expect(tokens.some((t) => t.kind === "fn" && t.text === "read_excel")).toBe(true)
    expect(tokens.some((t) => t.kind === "num" && t.text === "1.5")).toBe(true)
    expect(tokens.some((t) => t.kind === "str" && t.text === '"did.xlsx"')).toBe(true)
    expect(tokens.some((t) => t.kind === "comment" && t.text === "# 主模型")).toBe(true)
  })

  test("准确识别 Stata 计量关键字、行首星号注释、// 注释与中段乘号", () => {
    const leadComment = tokenizeCodeLine("   * lead comment", "stata")
    expect(leadComment).toEqual([
      { kind: "plain", text: "   " },
      { kind: "comment", text: "* lead comment" },
    ])

    const regLine = tokenizeCodeLine("reghdfe y treat, absorb(id year) // TWFE", "stata")
    expect(regLine.some((t) => t.kind === "kw" && t.text === "reghdfe")).toBe(true)
    expect(regLine.some((t) => t.kind === "fn" && t.text === "absorb")).toBe(true)
    expect(regLine.some((t) => t.kind === "comment" && t.text === "// TWFE")).toBe(true)

    const mulLine = tokenizeCodeLine("gen z = a * b", "stata")
    expect(mulLine.some((t) => t.kind === "kw" && t.text === "gen")).toBe(true)
    expect(mulLine.some((t) => t.kind === "op" && t.text === "*")).toBe(true)
    expect(mulLine.some((t) => t.kind === "comment")).toBe(false)

    for (const kw of ["ivreghdfe", "xtreg", "reg", "esttab", "egen", "keep", "drop", "merge", "foreach"]) {
      const toks = tokenizeCodeLine(`${kw} x`, "stata")
      expect(toks[0]).toEqual({ kind: "kw", text: kw })
    }
  })

  test("准确识别 R 与 JSON 关键字、管道及字面量", () => {
    const rToks = tokenizeCodeLine("library(fixest); f <- function(d) feols(y ~ x | id, d) # r", "r")
    expect(rToks.some((t) => t.kind === "kw" && t.text === "library")).toBe(true)
    expect(rToks.some((t) => t.kind === "kw" && t.text === "function")).toBe(true)
    expect(rToks.some((t) => t.kind === "kw" && t.text === "feols")).toBe(true)
    expect(rToks.some((t) => t.kind === "op" && t.text === "<-")).toBe(true)
    expect(rToks.some((t) => t.kind === "comment" && t.text === "# r")).toBe(true)

    const jsonToks = tokenizeCodeLine('{"a": true, "b": false, "c": null, "d": 42}', "json")
    expect(jsonToks.some((t) => t.kind === "str" && t.text === '"a"')).toBe(true)
    expect(jsonToks.some((t) => t.kind === "kw" && t.text === "true")).toBe(true)
    expect(jsonToks.some((t) => t.kind === "kw" && t.text === "false")).toBe(true)
    expect(jsonToks.some((t) => t.kind === "kw" && t.text === "null")).toBe(true)
    expect(jsonToks.some((t) => t.kind === "num" && t.text === "42")).toBe(true)
  })

  test("LaTeX 正确区分转义百分号与行注释，长畸形行线性耗时无 ReDoS", () => {
    const tex = tokenizeCodeLine("50\\% rate % real comment", "tex")
    expect(tex.some((t) => t.kind === "op" && t.text === "\\%")).toBe(true)
    expect(tex.some((t) => t.kind === "comment" && t.text === "% real comment")).toBe(true)

    const nasty = '"'.repeat(1) + "\\".repeat(15_000) + "a".repeat(5_000)
    const t0 = performance.now()
    const out = tokenizeCodeLine(nasty, "python")
    const elapsed = performance.now() - t0
    expect(out.map((t) => t.text).join("")).toBe(nasty)
    expect(elapsed).toBeLessThan(200)
  })
})

describe("computeLineDiff、buildSideBySideRows 与 collapseDiffContext", () => {
  test("精确 LCS Diff 增删统计与行号连续性", () => {
    const left = ["import pandas as pd", "df = pd.read_excel('did.xlsx')", "x = 1", "print(x)"].join("\n")
    const right = ["import pandas as pd", "df = pd.read_excel('did_v2.xlsx')", "x = 1", "y = 2", "print(x)"].join("\n")
    const diff = computeLineDiff(left, right)

    expect(diff.truncated).toBe(false)
    expect(diff.added).toBe(2)
    expect(diff.removed).toBe(1)
    expect(diff.unchanged).toBe(3)

    const oldNums = diff.lines.filter((l) => l.oldLine !== null).map((l) => l.oldLine)
    const newNums = diff.lines.filter((l) => l.newLine !== null).map((l) => l.newLine)
    expect(oldNums).toEqual([1, 2, 3, 4])
    expect(newNums).toEqual([1, 2, 3, 4, 5])
  })

  test("空文本边界与 CRLF 换行规范化", () => {
    expect(computeLineDiff("", "")).toEqual({
      lines: [],
      added: 0,
      removed: 0,
      unchanged: 0,
      truncated: false,
    })

    const onlyAdd = computeLineDiff("", "a\nb\n")
    expect(onlyAdd.added).toBe(2)
    expect(onlyAdd.removed).toBe(0)
    expect(onlyAdd.lines.map((l) => l.newLine)).toEqual([1, 2])
    expect(onlyAdd.lines.every((l) => l.oldLine === null)).toBe(true)

    const onlyDel = computeLineDiff("a\r\nb\r\n", "")
    expect(onlyDel.removed).toBe(2)
    expect(onlyDel.added).toBe(0)
    expect(onlyDel.lines.map((l) => l.oldLine)).toEqual([1, 2])
    expect(onlyDel.lines.every((l) => l.newLine === null)).toBe(true)

    const crlfSame = computeLineDiff("a\r\nb\r\n", "a\nb\n")
    expect(crlfSame.added).toBe(0)
    expect(crlfSame.removed).toBe(0)
    expect(crlfSame.unchanged).toBe(2)
  })

  test("buildSideBySideRows 对齐连续删除与新增块", () => {
    const diff = computeLineDiff("a\nb\nc\nd", "a\nB1\nB2\nB3\nd")
    const rows = buildSideBySideRows(diff.lines)
    expect(rows.length).toBe(5)
    expect(rows[0]?.left?.text).toBe("a")
    expect(rows[0]?.right?.text).toBe("a")
    expect(rows[1]?.left?.text).toBe("b")
    expect(rows[1]?.right?.text).toBe("B1")
    expect(rows[2]?.left?.text).toBe("c")
    expect(rows[2]?.right?.text).toBe("B2")
    expect(rows[3]?.left).toBeNull()
    expect(rows[3]?.right?.text).toBe("B3")
    expect(rows[4]?.left?.text).toBe("d")
    expect(rows[4]?.right?.text).toBe("d")
  })

  test("collapseDiffContext 保留变更前后 3 行并折叠长段未改动行", () => {
    const left = Array.from({ length: 24 }, (_, i) => `line_${i + 1}`)
    const right = [...left]
    right[1] = "line_2_changed"
    right[22] = "line_23_changed"

    const diff = computeLineDiff(left.join("\n"), right.join("\n"))
    const chunks = collapseDiffContext(diff.lines, 3)

    expect(chunks.length).toBe(3)
    expect(chunks[0]?.kind).toBe("lines")
    expect(chunks[1]?.kind).toBe("collapsed")
    expect(chunks[2]?.kind).toBe("lines")
    if (chunks[1]?.kind === "collapsed") {
      expect(chunks[1].count).toBe(chunks[1].lines.length)
      expect(chunks[1].count).toBeGreaterThanOrEqual(10)
    }
    // 拼接所有块后严密还原全部 Diff 行
    expect(chunks.flatMap((c) => c.lines)).toEqual(diff.lines)
  })

  test("超大文本（5,000 行）安全熔断不卡死且标记 truncated: true", () => {
    const left = Array.from({ length: 5000 }, (_, i) => `old_line_${i}`).join("\n")
    const right = Array.from({ length: 5000 }, (_, i) => `new_line_${i}`).join("\n")

    const t0 = performance.now()
    const diff = computeLineDiff(left, right)
    const elapsed = performance.now() - t0

    expect(diff.truncated).toBe(true)
    expect(diff.removed).toBe(2500)
    expect(diff.added).toBe(2500)
    expect(elapsed).toBeLessThan(300)

    // 即使放宽 maxLines，m * n > 2_000_000 也会触发 DP 熔断
    const dpFuse = computeLineDiff(
      Array.from({ length: 1600 }, (_, i) => `a_${i}`).join("\n"),
      Array.from({ length: 1600 }, (_, i) => `b_${i}`).join("\n"),
      { maxLines: 5000 },
    )
    expect(dpFuse.truncated).toBe(true)
    expect(dpFuse.removed).toBe(1600)
    expect(dpFuse.added).toBe(1600)
  })
})

describe("CodeAndDiffView 组件渲染与交互", () => {
  test("对含 <script>alert(1)</script> 的恶意代码安全转义，零原始标签注入", () => {
    const xssCode = 'html = "<script>alert(1)</script>"\n# <img src=x onerror=alert(1)>'
    const codeHtml = renderToStaticMarkup(
      React.createElement(CodeAndDiffView, { title: "xss.py", text: xssCode }),
    )
    expect(codeHtml).toContain("Python")
    expect(codeHtml).toContain("共 2 行")
    expect(codeHtml).not.toContain("<script")
    expect(codeHtml).not.toContain("<img")
    expect(codeHtml).toContain("&lt;script&gt;alert(1)&lt;/script&gt;")

    const diffHtml = renderToStaticMarkup(
      React.createElement(CodeAndDiffView, {
        title: "xss_v2.py",
        text: xssCode,
        initialCompare: { label: "xss_v1.py", text: 'html = "safe"\n' },
        defaultDiffMode: true,
      }),
    )
    expect(diffHtml).not.toContain("<script")
    expect(diffHtml).toContain("&lt;script&gt;alert(1)&lt;/script&gt;")
  })

  test("静态 initialCompare 零网络请求，支持统一/并排切换与折叠上下文展开", () => {
    let fetchCalls = 0
    replaceFetch(async () => {
      fetchCalls++
      return new Response("unexpected")
    })

    const oldLines = Array.from({ length: 18 }, (_, i) => `x_${i + 1} = ${i + 1}`)
    const newLines = [...oldLines]
    newLines[1] = "x_2 = 999"
    newLines.push("x_19 = 19")

    const mounted = renderStateful(() =>
      CodeAndDiffView({
        title: "analysis_v2.py",
        text: newLines.join("\n"),
        initialCompare: { label: "analysis_v1.py", text: oldLines.join("\n") },
        defaultDiffMode: true,
      }),
    )

    try {
      let tree = mounted.render()
      let html = renderToStaticMarkup(tree)
      expect(fetchCalls).toBe(0)
      expect(html).toContain("+2")
      expect(html).toContain("-1")
      expect(html).toContain("analysis_v1.py")
      expect(html).toContain("展开隐藏的")
      expect(html).not.toContain("x_10 = 10")

      // 点击展开折叠块
      const expandBtn = findElements(tree, (el) => el.type === "button" && textContent(el).includes("展开隐藏的"))[0]
      expect(expandBtn).toBeDefined()
      ;(expandBtn!.props.onClick as () => void)()
      tree = mounted.render()
      html = renderToStaticMarkup(tree)
      expect(html).toContain("x_10 = 10")

      // 切换至并排视图
      const splitBtn = findElements(tree, (el) => el.type === "button" && textContent(el).includes("并排"))[0]
      expect(splitBtn).toBeDefined()
      ;(splitBtn!.props.onClick as () => void)()
      tree = mounted.render()
      html = renderToStaticMarkup(tree)
      expect(html).toContain("grid-cols-2")
      expect(html).toContain("analysis_v2.py")

      // 切回源码模式
      const toggleBtn = findElements(tree, (el) => el.type === "button" && textContent(el).includes("对比版本"))[0]
      expect(toggleBtn).toBeDefined()
      ;(toggleBtn!.props.onClick as () => void)()
      tree = mounted.render()
      html = renderToStaticMarkup(tree)
      expect(html).toContain("代码预览：analysis_v2.py")
      expect(fetchCalls).toBe(0)
    } finally {
      mounted.unmount()
    }
  })

  test("两侧内容完全一致时展示克制提示；超大文本截断时展示截断提示", () => {
    const sameHtml = renderToStaticMarkup(
      React.createElement(CodeAndDiffView, {
        title: "model.do",
        text: "reghdfe y x, absorb(id)\n",
        initialCompare: { label: "model_prev.do", text: "reghdfe y x, absorb(id)\n" },
        defaultDiffMode: true,
      }),
    )
    expect(sameHtml).toContain("Stata")
    expect(sameHtml).toContain("两个文件内容完全一致")

    const huge = Array.from({ length: 2600 }, (_, i) => `row_${i}`).join("\n")
    const hugeHtml = renderToStaticMarkup(
      React.createElement(CodeAndDiffView, {
        title: "huge.R",
        text: huge,
        initialCompare: { label: "huge_old.R", text: huge },
        defaultDiffMode: true,
      }),
    )
    expect(hugeHtml).toContain("已安全截断")
    expect(hugeHtml).not.toContain("两个文件内容完全一致")
  })

  test("远程 compareCandidates 支持流式读取、错误态展示与切换时 AbortController 防竞态", async () => {
    const signals: AbortSignal[] = []
    let resolveFirst: ((res: Response) => void) | undefined

    replaceFetch((url: unknown, init: unknown) => {
      const sig = (init as { signal?: AbortSignal } | undefined)?.signal
      if (sig) signals.push(sig)
      if (url === "/api/files/v1.py") {
        return new Promise<Response>((resolve) => {
          resolveFirst = resolve
        })
      }
      if (url === "/api/files/v2.py") {
        return Promise.resolve(new Response("a = 1\nb = 2\n"))
      }
      return Promise.resolve(new Response("missing", { status: 404 }))
    })

    const mounted = renderStateful(() =>
      CodeAndDiffView({
        title: "current.py",
        text: "a = 1\nb = 3\n",
        compareCandidates: [
          { id: "c1", label: "v1.py", badge: "旧版", url: "/api/files/v1.py" },
          { id: "c2", label: "v2.py", url: "/api/files/v2.py" },
          { id: "c3", label: "broken.py", url: "/api/files/404.py" },
        ],
        defaultDiffMode: true,
      }),
    )

    try {
      let tree = mounted.render()
      expect(renderToStaticMarkup(tree)).toContain("正在读取对比文件")
      expect(signals.length).toBe(1)
      expect(signals[0]?.aborted).toBe(false)

      // 迅速切换到 c2，前一个请求必须被 abort，即使迟到返回也不能覆盖 c2 结果
      const select = findElements(tree, (el) => el.type === "select")[0]
      expect(select).toBeDefined()
      ;(select!.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: "c2" } })
      tree = mounted.render()
      expect(signals[0]?.aborted).toBe(true)

      await new Promise((r) => setTimeout(r, 0))
      resolveFirst?.(new Response("stale = 999\n"))
      await new Promise((r) => setTimeout(r, 0))

      tree = mounted.render()
      const html = renderToStaticMarkup(tree)
      expect(html).toContain("+1")
      expect(html).toContain("-1")
      expect(html).not.toContain("stale = 999")

      // 切换到 404 候选，展示明确错误态
      const select2 = findElements(tree, (el) => el.type === "select")[0]
      ;(select2!.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: "c3" } })
      tree = mounted.render()
      await new Promise((r) => setTimeout(r, 0))
      tree = mounted.render()
      expect(renderToStaticMarkup(tree)).toContain("无法读取对比文件（404）")
    } finally {
      mounted.unmount()
    }
  })

  test("远程流式读取超过 300KB 时立即 cancel 并提示已安全截断", async () => {
    let pulls = 0
    let cancelled = false
    const chunk = new Uint8Array(100_000).fill(97) // 'a'
    replaceFetch(async () => new Response(new ReadableStream<Uint8Array>({
      pull(ctrl) {
        pulls++
        if (pulls <= 10) ctrl.enqueue(chunk)
        else ctrl.close()
      },
      cancel() { cancelled = true },
    })))

    const mounted = renderStateful(() =>
      CodeAndDiffView({
        title: "large.py",
        text: "x = 1\n",
        compareCandidates: [{ id: "big", label: "big_prev.py", url: "/api/files/big.py" }],
        defaultDiffMode: true,
      }),
    )

    try {
      mounted.render()
      await new Promise((r) => setTimeout(r, 20))
      const html = renderToStaticMarkup(mounted.render())
      expect(cancelled).toBe(true)
      expect(pulls).toBeLessThanOrEqual(5)
      expect(html).toContain("已安全截断")
    } finally {
      mounted.unmount()
    }
  })

  test("拒绝不安全协议/外部域名/路径穿越对比 URL 并自动去重候选 ID，截断文件不误报完全一致", () => {
    let fetchCalls = 0
    replaceFetch(async () => {
      fetchCalls++
      return new Response("x = 1\n")
    })
    const html = renderToStaticMarkup(
      React.createElement(CodeAndDiffView, {
        title: "safe.py",
        text: "x = 1\n",
        compareCandidates: [
          { id: "bad1", label: "js.py", url: "javascript:alert(1)" },
          { id: "bad2", label: "file.py", url: "file:///etc/passwd" },
          { id: "bad3", label: "proto.py", url: "//evil.example/a.py" },
          { id: "bad4", label: "ext.py", url: "https://evil.example/a.py" },
          { id: "bad5", label: "trav.py", url: "/api/workspaces/w/../../etc/passwd" },
          { id: "bad6", label: "slash.py", url: "/\\evil.example/a.py" },
        ],
        defaultDiffMode: true,
      }),
    )
    expect(fetchCalls).toBe(0)
    expect(html).not.toContain("对比版本")
    expect(html).toContain("代码预览：safe.py")

    const clippedSameHtml = renderToStaticMarkup(
      React.createElement(CodeAndDiffView, {
        title: "big.py",
        text: "x = 1\n",
        currentClipped: true,
        initialCompare: { label: "prev.py", text: "x = 1\n" },
        defaultDiffMode: true,
      }),
    )
    expect(clippedSameHtml).not.toContain("两个文件内容完全一致")
    expect(clippedSameHtml).toContain("已安全截断")

    const dedupHtml = renderToStaticMarkup(
      React.createElement(CodeAndDiffView, {
        title: "safe.py",
        text: "x = 1\n",
        compareCandidates: [
          { id: "dup", label: "first.py", url: "/api/files/first.py" },
          { id: "dup", label: "second.py", url: "/api/files/second.py" },
        ],
        defaultDiffMode: true,
      }),
    )
    expect(dedupHtml).toContain("first.py")
    expect(dedupHtml).not.toContain("second.py")
  })
})
