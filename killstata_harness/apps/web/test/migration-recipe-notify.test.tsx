import { afterEach, describe, expect, test } from "bun:test"
import * as React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import {
  type PdfExtractedTable,
  PdfReplicationPanel,
  type PdfReplicationComparison,
  parseRegressionCellText,
} from "../src/components/PdfReplicationPanel"
import {
  MAX_RECIPE_BYTES,
  parseRecipeFileText,
  type RecipeCapsuleData,
  RecipeCapsuleModal,
  type RecipeSlotMapping,
} from "../src/components/RecipeCapsuleModal"
import {
  type StataCompareResult,
  type StataMigrateAnalysis,
  StataMigratePanel,
} from "../src/components/StataMigratePanel"
import {
  maybeSendDesktopNotify,
  parseKsProgress,
  requestDesktopNotifyPermission,
  syncDocumentTitle,
} from "../src/lib/turn-notify"

const origDocument = Object.getOwnPropertyDescriptor(globalThis, "document")
const origWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
const origNotification = Object.getOwnPropertyDescriptor(globalThis, "Notification")

function restoreGlobal(key: "document" | "window" | "Notification", desc: PropertyDescriptor | undefined) {
  if (desc) Object.defineProperty(globalThis, key, desc)
  else delete (globalThis as Record<string, unknown>)[key]
}

afterEach(() => {
  restoreGlobal("document", origDocument)
  restoreGlobal("window", origWindow)
  restoreGlobal("Notification", origNotification)
})

function renderStateful<T>(renderFn: () => T) {
  const internal = (React as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE
  const cells: any[] = []
  const cleanups: (() => void)[] = []
  let pendingEffects: { idx: number; fn: () => void | (() => void); deps?: unknown[] }[] = []
  let cursor = 0
  let idSeq = 0

  const depsChanged = (prev?: unknown[], next?: unknown[]) => {
    if (!prev || !next || prev.length !== next.length) return true
    return prev.some((v, i) => !Object.is(v, next[i]))
  }

  const dispatcher = {
    useState(init: any) {
      const i = cursor++
      if (cells[i] === undefined) cells[i] = typeof init === "function" ? init() : init
      const set = (next: any) => {
        cells[i] = typeof next === "function" ? next(cells[i]) : next
      }
      return [cells[i], set]
    },
    useMemo(fn: any, deps?: unknown[]) {
      const i = cursor++
      if (!cells[i] || depsChanged(cells[i].deps, deps)) cells[i] = { value: fn(), deps }
      return cells[i].value
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const i = cursor++
      if (!cells[i] || depsChanged(cells[i].deps, deps)) pendingEffects.push({ idx: i, fn, deps })
    },
    useRef(init: any) {
      const i = cursor++
      if (cells[i] === undefined) cells[i] = { current: init }
      return cells[i]
    },
    useCallback(fn: any) {
      cursor++
      return fn
    },
    useId() {
      const i = cursor++
      if (cells[i] === undefined) cells[i] = `:r${idSeq++}:`
      return cells[i]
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
      const prevCleanup = cells[eff.idx]?.cleanup
      if (typeof prevCleanup === "function") prevCleanup()
      const cleanup = eff.fn()
      cells[eff.idx] = { deps: eff.deps, cleanup }
      if (typeof cleanup === "function") cleanups.push(cleanup)
    }
    return out
  }

  return {
    render,
    unmount() {
      for (const c of cleanups.splice(0)) c()
    },
  }
}

function textOf(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node)
  if (Array.isArray(node)) return node.map(textOf).join("")
  if (React.isValidElement(node)) return textOf((node.props as any)?.children)
  return ""
}

function findElements(
  node: unknown,
  predicate: (el: React.ReactElement<any>) => boolean,
  out: React.ReactElement<any>[] = [],
): React.ReactElement<any>[] {
  if (!node || typeof node !== "object") return out
  if (Array.isArray(node)) {
    for (const item of node) findElements(item, predicate, out)
    return out
  }
  if (React.isValidElement(node)) {
    const el = node as React.ReactElement<any>
    if (predicate(el)) out.push(el)
    if (el.props?.children !== undefined) findElements(el.props.children, predicate, out)
  }
  return out
}

const SAMPLE_ANALYSIS: StataMigrateAnalysis = {
  fileCount: 3,
  macroCount: 5,
  dataReadCount: 2,
  dataWriteCount: 1,
  hasCycle: true,
  cyclePaths: [["main.do", "sub.do", "main.do"]],
  edges: [{ from: "main.do", to: "clean.do", kind: "do", line: 4 }],
  warnings: [
    {
      severity: "high",
      file: "reg.do",
      line: 18,
      command: "reghdfe y d x, absorb(id year) vce(cluster id)",
      reason: "固定效应自由度扣除口径与默认设置存在差异。",
      suggestion: "建议显式指定 fixef_rm 与聚类小样本校正。",
    },
    {
      severity: "medium",
      file: "reg.do",
      line: 25,
      command: "reg y d, robust",
      reason: "Stata robust 对应 HC1。",
    },
    {
      severity: "info",
      file: "main.do",
      line: 2,
      command: "set seed 42",
      reason: "伪随机数序列跨语言不逐位一致。",
    },
  ],
  pythonSkeleton: Array.from({ length: 18 }, (_, i) => `# line ${i + 1}`).join("\n"),
  agentPrompt: "请按依赖迁移 reg.do 并核对 reghdfe 自由度口径。",
}

const SAMPLE_COMPARE: StataCompareResult = {
  tol: 1e-8,
  summary: { green: 1, yellow: 1, red: 1, missing: 0 },
  rows: [
    { variable: "d", stataEstimate: 0.42, pythonEstimate: 0.42, delta: 0, status: "green" },
    { variable: "x1", stataEstimate: 0.12, pythonEstimate: 0.1204, delta: 0.0004, status: "yellow" },
    { variable: "x2", stataEstimate: 0.05, pythonEstimate: -0.05, delta: -0.1, status: "red" },
  ],
}

const SAMPLE_PDF_TABLE: PdfExtractedTable = {
  id: "t1",
  title: "Table 2: Baseline Results",
  page: 12,
  columns: ["(1)", "(2)"],
  rows: [
    {
      variable: "treat",
      cells: [
        { text: "0.042***", estimate: 0.042, se: 0.011, stars: "***" },
        { text: "0.039**", estimate: 0.039, se: 0.015, stars: "**" },
      ],
    },
  ],
  nobs: [1200, 1180],
}

const SAMPLE_RECIPE: RecipeCapsuleData = {
  schema: "kausal_recipe_capsule",
  version: 1,
  title: "双向固定效应 DID",
  methodKind: "DID",
  library: "pyfixest",
  steps: ["清洗样本并检查缺失", "估计双向固定效应模型"],
  diagnostics: ["平行趋势检验", "安慰剂检验"],
  slots: { y: "结果变量", d: "政策交互项" },
}

describe("StataMigratePanel", () => {
  test("渲染循环提示、口径差警示、对账表，且点击「填入迁移任务」仅回调 onFillPrompt", () => {
    const prompts: string[] = []
    let analyzeCalls = 0
    const html = renderToStaticMarkup(
      <StataMigratePanel
        sourceLabel="replication_pkg"
        initialAnalysis={SAMPLE_ANALYSIS}
        initialComparison={SAMPLE_COMPARE}
        onAnalyze={async () => {
          analyzeCalls++
          return SAMPLE_ANALYSIS
        }}
        onFillPrompt={(p) => prompts.push(p)}
      />,
    )
    expect(html).toContain("存在循环引用")
    expect(html).toContain("main.do")
    expect(html).toContain("reg.do:18")
    expect(html).toContain("reghdfe y d x, absorb(id year) vce(cluster id)")
    expect(html).toContain("固定效应自由度扣除口径与默认设置存在差异")
    expect(html).toContain("共 18 行")
    expect(html).toContain("一致")
    expect(html).toContain("口径差")
    expect(html).toContain("超差")

    const view = renderStateful(() =>
      StataMigratePanel({
        initialAnalysis: SAMPLE_ANALYSIS,
        onAnalyze: async () => {
          analyzeCalls++
          return SAMPLE_ANALYSIS
        },
        onFillPrompt: (p) => prompts.push(p),
      }),
    )
    let tree = view.render()
    const toggleBtn = findElements(tree, (el) => el.type === "button" && textOf(el).includes("Python 骨架预览"))[0]!
    toggleBtn.props.onClick()
    tree = view.render()
    const pre = findElements(tree, (el) => el.type === "pre")[0]
    expect(pre?.props.tabIndex).toBe(0)

    const fillBtn = findElements(tree, (el) => el.type === "button" && textOf(el).includes("填入迁移任务"))[0]!
    fillBtn.props.onClick()
    expect(prompts).toEqual([SAMPLE_ANALYSIS.agentPrompt])
    expect(analyzeCalls).toBe(0)
    view.unmount()
  })

  test("fileCount 为 0 时展示空文件提示并禁用填入迁移任务按钮", () => {
    const prompts: string[] = []
    const emptyAnalysis = {
      ...SAMPLE_ANALYSIS,
      fileCount: 0,
      macroCount: 0,
      dataReadCount: 0,
      dataWriteCount: 0,
      hasCycle: false,
      cyclePaths: [],
      edges: [],
      warnings: [],
      pythonSkeleton: "",
      agentPrompt: "共 0 个 .do 文件",
    }
    const view = renderStateful(() =>
      StataMigratePanel({
        initialAnalysis: emptyAnalysis,
        onAnalyze: async () => emptyAnalysis,
        onFillPrompt: (p) => prompts.push(p),
      }),
    )
    const tree = view.render()
    expect(textOf(tree)).toContain("未找到 .do 文件")
    const fillBtn = findElements(tree, (el) => el.type === "button" && textOf(el).includes("填入迁移任务"))[0]!
    expect(fillBtn.props.disabled).toBe(true)
    fillBtn.props.onClick()
    expect(prompts).toEqual([])
    view.unmount()
  })
})

describe("PdfReplicationPanel", () => {
  test("解析回归单元格数值与星号", () => {
    expect(parseRegressionCellText("0.042***")).toEqual({ text: "0.042***", estimate: 0.042, stars: "***" })
    expect(parseRegressionCellText("−1.234**")).toEqual({ text: "−1.234**", estimate: -1.234, stars: "**" })
    expect(parseRegressionCellText("1,200.5*")).toEqual({ text: "1,200.5*", estimate: 1200.5, stars: "*" })
    expect(parseRegressionCellText("—")).toEqual({ text: "—", estimate: null, stars: "" })
    expect(parseRegressionCellText("(0.011)")).toEqual({ text: "(0.011)", estimate: null, stars: "" })
  })

  test("扫描件 PDF 返回 SCAN_PDF_UNSUPPORTED 时展示简洁中文提示", async () => {
    const view = renderStateful(() =>
      PdfReplicationPanel({
        pdfFiles: ["scanned.pdf"],
        deliveries: [],
        onExtract: async () => ({ ok: false, code: "SCAN_PDF_UNSUPPORTED", message: "raw scan error" }),
        onCompare: async () => ({ columns: [], rows: [] }),
        onFillPrompt: () => {},
      }),
    )
    let tree = view.render()
    const extractBtn = findElements(tree, (el) => el.type === "button" && textOf(el).includes("抽取回归表"))[0]!
    await extractBtn.props.onClick()
    tree = view.render()
    const alert = findElements(tree, (el) => el.props?.role === "alert")[0]
    expect(textOf(alert)).toContain("扫描版")
    expect(textOf(alert)).toContain("可复制文字的 PDF")
    view.unmount()
  })

  test("单元格就地编辑后触发重对账时传入新编辑值且不改写原始 prop", async () => {
    const captured: Array<{ table: PdfExtractedTable; bindings: Array<{ columnIndex: number; deliveryId: string }> }> = []
    const forked: string[] = []
    const mockComp: PdfReplicationComparison = {
      columns: ["(1)"],
      summary: { green: 0, yellow: 0, red: 1, missing: 0 },
      rows: [{ variable: "treat", cells: [{ status: "red", delta: -0.227, actualText: "0.042***" }] }],
      nobsDiffs: [{ columnIndex: 0, target: 1200, actual: 1150, matched: false }],
    }
    const view = renderStateful(() =>
      PdfReplicationPanel({
        pdfFiles: ["paper.pdf"],
        deliveries: [
          { id: "del-1", label: "基准交付" },
          { id: "del-2", label: "稳健性交付" },
        ],
        initialTables: [SAMPLE_PDF_TABLE],
        onExtract: async () => ({ ok: true, tables: [SAMPLE_PDF_TABLE] }),
        onCompare: async (table, bindings) => {
          captured.push({ table, bindings })
          return mockComp
        },
        onFillPrompt: () => {},
        onForkDelivery: (id) => forked.push(id),
      }),
    )

    let tree = view.render()
    const cellBtn = findElements(tree, (el) => el.type === "button" && el.props["aria-label"] === "编辑 treat (1)")[0]!
    cellBtn.props.onClick()
    tree = view.render()

    const editInput = findElements(tree, (el) => el.type === "input" && el.props["aria-label"] === "treat (1) 数值")[0]!
    editInput.props.onChange({ target: { value: "-0.185**" } })
    tree = view.render()

    const editInput2 = findElements(tree, (el) => el.type === "input" && el.props["aria-label"] === "treat (1) 数值")[0]!
    editInput2.props.onBlur()
    tree = view.render()

    const colSelect = findElements(tree, (el) => el.type === "select" && el.props["aria-label"] === "(1) 绑定交付")[0]!
    colSelect.props.onChange({ target: { value: "del-1" } })
    tree = view.render()

    const compareBtn = findElements(tree, (el) => el.type === "button" && textOf(el).includes("生成偏差矩阵"))[0]!
    await compareBtn.props.onClick()
    tree = view.render()

    expect(captured).toHaveLength(1)
    expect(captured[0]!.bindings).toEqual([{ columnIndex: 0, deliveryId: "del-1" }])
    expect(captured[0]!.table.rows[0]!.cells[0]).toMatchObject({
      text: "-0.185**",
      estimate: -0.185,
      stars: "**",
    })
    expect(SAMPLE_PDF_TABLE.rows[0]!.cells[0]!.estimate).toBe(0.042)
    expect(textOf(tree)).toContain("翻转")
    expect(textOf(tree)).toContain("1200 / 1150")

    const forkBtn = findElements(tree, (el) => el.type === "button" && textOf(el).includes("从此版本分叉"))[0]!
    forkBtn.props.onClick()
    expect(forked).toEqual(["del-1"])
    view.unmount()
  })
})

describe("RecipeCapsuleModal", () => {
  test("open=false 返回 null；parseRecipeFileText 拒绝超限、畸形与原型污染 JSON", () => {
    const closed = RecipeCapsuleModal({
      open: false,
      mode: "import",
      onApply: async () => "",
      onFillPrompt: () => {},
      onClose: () => {},
    })
    expect(closed).toBeNull()

    const oversized = JSON.stringify({ ...SAMPLE_RECIPE, title: "x".repeat(MAX_RECIPE_BYTES) })
    const overRes = parseRecipeFileText(oversized)
    expect(overRes.ok).toBe(false)
    if (!overRes.ok) expect(overRes.message).toContain("128 KiB")

    expect(parseRecipeFileText("{bad json").ok).toBe(false)
    expect(parseRecipeFileText(JSON.stringify({ schema: "other", version: 1, title: "a", steps: [] })).ok).toBe(false)
    expect(
      parseRecipeFileText('{"schema":"kausal_recipe_capsule","version":1,"title":"a","steps":[],"__proto__":{"x":1}}').ok,
    ).toBe(false)
  })

  test("导入态上传超限文件报错，填写 5 槽位后提交草稿并关闭", async () => {
    Object.defineProperty(globalThis, "document", { value: { activeElement: null }, configurable: true })
    Object.defineProperty(globalThis, "window", {
      value: { addEventListener: () => {}, removeEventListener: () => {} },
      configurable: true,
    })

    const applied: Array<{ recipe: RecipeCapsuleData; mapping: RecipeSlotMapping }> = []
    const filled: string[] = []
    let closedCount = 0

    const view = renderStateful(() => {
      const outer = RecipeCapsuleModal({
        open: true,
        mode: "import",
        availableColumns: ["ln_y", "treat", "size", "firm_id", "year"],
        initialRecipe: SAMPLE_RECIPE,
        onApply: async (recipe, mapping) => {
          applied.push({ recipe, mapping })
          return `按 ${recipe.title} 使用 ${mapping.y} ~ ${mapping.d}`
        },
        onFillPrompt: (p) => filled.push(p),
        onClose: () => {
          closedCount++
        },
      })
      return outer ? (outer.type as any)(outer.props) : null
    })

    let tree = view.render()
    const fileInput = findElements(tree, (el) => el.type === "input" && el.props.type === "file")[0]!
    const bigFile = new File(["a".repeat(MAX_RECIPE_BYTES + 1)], "huge.kausal-recipe.json", { type: "application/json" })
    await fileInput.props.onChange({ target: { files: [bigFile], value: "huge" } })
    tree = view.render()
    expect(textOf(findElements(tree, (el) => el.props?.role === "alert")[0])).toContain("128 KiB")

    // 重新导入合法配方文件
    const validFile = new File([JSON.stringify(SAMPLE_RECIPE)], "did.kausal-recipe.json", { type: "application/json" })
    await fileInput.props.onChange({ target: { files: [validFile], value: "did" } })
    tree = view.render()

    const submitDisabled = findElements(tree, (el) => el.type === "button" && el.props.type === "submit")[0]!
    expect(submitDisabled.props.disabled).toBe(true)

    const options = findElements(tree, (el) => el.type === "option").map((el) => el.props.value)
    expect(options).toEqual(["ln_y", "treat", "size", "firm_id", "year"])

    const values = [" ln_y ", "treat", "size", "firm_id", "year"]
    for (let i = 0; i < values.length; i++) {
      const textInputs = findElements(tree, (el) => el.type === "input" && el.props.type === "text")
      textInputs[i]!.props.onChange({ target: { value: values[i] } })
      tree = view.render()
    }

    const form = findElements(tree, (el) => el.type === "form")[0]!
    await form.props.onSubmit({ preventDefault: () => {} })

    expect(applied).toHaveLength(1)
    expect(applied[0]!.mapping).toEqual({ y: "ln_y", d: "treat", x: "size", id: "firm_id", time: "year" })
    expect(filled).toEqual(["按 双向固定效应 DID 使用 ln_y ~ treat"])
    expect(closedCount).toBe(1)
    view.unmount()
  })
})

describe("turn-notify", () => {
  test("parseKsProgress 解析合法行、多行取末条合法并拒收畸形与 NaN", () => {
    expect(
      parseKsProgress('KS_PROGRESS {"stage":"bootstrap","label":"自助法抽样","current":50,"total":200,"etaSeconds":12.5}'),
    ).toEqual({
      stage: "bootstrap",
      label: "自助法抽样",
      current: 50,
      total: 200,
      etaSeconds: 12.5,
    })

    const multi = [
      "starting...",
      'KS_PROGRESS {"stage":"fit","label":"基准回归","current":1,"total":4}',
      'KS_PROGRESS {"stage":"fit","label":"稳健性检验","current":3,"total":4,"etaSeconds":4}',
      'KS_PROGRESS {"stage":"fit","label":"坏行","current":NaN,"total":4}',
    ].join("\n")
    expect(parseKsProgress(multi)).toEqual({
      stage: "fit",
      label: "稳健性检验",
      current: 3,
      total: 4,
      etaSeconds: 4,
    })

    expect(parseKsProgress("")).toBeNull()
    expect(parseKsProgress("no progress here")).toBeNull()
    expect(parseKsProgress("KS_PROGRESS {not json}")).toBeNull()
    expect(parseKsProgress('KS_PROGRESS {"stage":"s","label":"l","current":-1,"total":10}')).toBeNull()
    expect(parseKsProgress('KS_PROGRESS {"stage":"s","label":"l","current":0,"total":0}')).toBeNull()
    expect(parseKsProgress('KS_PROGRESS {"stage":"s","label":"l","current":101,"total":10}')).toBeNull()
    expect(parseKsProgress('KS_PROGRESS {"stage":"s","label":"l","current":"1","total":10}')).toBeNull()
    expect(parseKsProgress('KS_PROGRESS {"stage":"s","label":"l","current":1,"total":10,"etaSeconds":-2}')).toBeNull()
    expect(parseKsProgress('KS_PROGRESS {"stage":"","label":"l","current":1,"total":10}')).toBeNull()
    expect(parseKsProgress('KS_PROGRESS {"stage":"s","label":"l","current":1,"total":10,"__proto__":{"a":1}}')).toBeNull()
  })

  test("syncDocumentTitle 三态切换、复位与 SSR 安全跳过", () => {
    delete (globalThis as Record<string, unknown>).document
    expect(() => syncDocumentTitle("Kausal", "completed")).not.toThrow()

    const fakeDoc = { title: "Kausal", hidden: true }
    Object.defineProperty(globalThis, "document", { value: fakeDoc, configurable: true })
    syncDocumentTitle("Kausal", "waiting_input")
    expect(fakeDoc.title).toBe("[待确认] Kausal")
    syncDocumentTitle("Kausal", "completed")
    expect(fakeDoc.title).toBe("[已完成] Kausal")
    syncDocumentTitle("Kausal", "idle")
    expect(fakeDoc.title).toBe("Kausal")
  })

  test("桌面通知权限与后台发送门禁", async () => {
    delete (globalThis as Record<string, unknown>).Notification
    expect(await requestDesktopNotifyPermission()).toBe("unsupported")
    expect(maybeSendDesktopNotify({ enabled: true, title: "完成", body: "ok" })).toBe(false)

    let focused = false
    let closed = false
    const sent: Array<{ title: string; opts: unknown; instance: any }> = []
    class FakeNotification {
      static permission: NotificationPermission = "granted"
      static async requestPermission(): Promise<NotificationPermission> {
        return "granted"
      }
      onclick: (() => void) | null = null
      constructor(title: string, opts?: unknown) {
        sent.push({ title, opts, instance: this })
      }
      close() {
        closed = true
      }
    }

    const fakeDoc = { title: "Kausal", hidden: false }
    Object.defineProperty(globalThis, "document", { value: fakeDoc, configurable: true })
    Object.defineProperty(globalThis, "window", { value: { focus: () => { focused = true } }, configurable: true })
    Object.defineProperty(globalThis, "Notification", { value: FakeNotification, configurable: true })

    expect(await requestDesktopNotifyPermission()).toBe("granted")
    expect(maybeSendDesktopNotify({ enabled: false, title: "完成", body: "结果就绪" })).toBe(false)
    expect(maybeSendDesktopNotify({ enabled: true, title: "完成", body: "结果就绪" })).toBe(false)

    fakeDoc.hidden = true
    expect(maybeSendDesktopNotify({ enabled: true, title: "完成", body: "结果就绪", tag: "t1" })).toBe(true)
    expect(sent).toHaveLength(1)
    expect(sent[0]!.title).toBe("完成")
    sent[0]!.instance.onclick?.()
    expect(focused).toBe(true)
    expect(closed).toBe(true)
  })
})
