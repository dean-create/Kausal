import { afterEach, describe, expect, spyOn, test } from "bun:test"
import * as React from "react"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { Delivery, DynamicHarnessSnapshot, FileEntry, MethodParameter } from "../../../packages/contract/src"
import { api, setDemoReadOnly } from "../src/api"
import { buildFileTree, Canvas, DeliveryPanelCard } from "../src/components/Canvas"
import {
  collectMentionCandidates,
  Composer,
  formatFileMention,
  insertMentionAt,
  matchMentionCandidates,
  parseMentionTrigger,
} from "../src/components/Composer"
import {
  buildParameterOverrides,
  DynamicHarnessCard,
  initParameterFormValues,
} from "../src/components/DynamicHarnessCard"
import * as storeMod from "../src/store"

const restores: (() => void)[] = []

afterEach(() => {
  for (const r of restores.splice(0)) r()
  setDemoReadOnly(false)
  storeMod.clearAllComposerDrafts()
})

function mockStore(patch: Record<string, unknown> = {}) {
  const state = {
    readOnlyDemo: false,
    workspaceId: "ws-1",
    threadId: "thread-1",
    threads: [{ id: "thread-1", title: "研究 A", updatedAt: 1 }],
    deliveries: [] as Delivery[],
    results: [],
    compare: [],
    files: { inputs: [] as FileEntry[], outputs: [] as FileEntry[], sourceDir: undefined as string | undefined, sourceFiles: [] as FileEntry[] },
    filesGeneration: 1,
    dictionaryResources: {},
    dictionaryProposalGenerations: {},
    pending: [],
    decisions: {},
    ledger: {},
    canvasTab: "delivery" as storeMod.CanvasTab,
    dataQualityGate: null,
    pendingValidators: [],
    dynamicHarness: null,
    runningMonteCarloIds: [],
    queued: {},
    composerImages: [],
    uploading: [],
    draft: undefined,
    planMode: false,
    pendingThreadProfile: "free",
    pendingMention: undefined,
    usage: { epoch: 0, byThread: {} },
    switchingModelThreadIds: [],
    health: { ok: true, version: "0.2.0", model: "deepseek-chat", modelConfigured: true },
    ...patch,
  }
  const spy = spyOn(storeMod, "useStore").mockImplementation((sel: any) => sel(state))
  restores.push(() => spy.mockRestore())
  return state
}

function makeFile(path: string, size = 1024): FileEntry {
  return { path, size, modifiedAt: 1700000000000 }
}

function makeDelivery(overrides: Partial<Delivery> = {}): Delivery {
  return {
    id: "del-1",
    threadId: "thread-1",
    title: "基准 DID 回归",
    summary: "主规格估计完成",
    createdAt: 1700000000000,
    files: [
      { path: "model.json", size: 256, sha256: "a".repeat(64), role: "result" },
      { path: "run.py", size: 512, sha256: "b".repeat(64), role: "code" },
    ],
    verification: "unverified",
    provenance: "script_reproduced",
    entrypoint: "run.py",
    reproduction: {
      status: "reproduced",
      reason: "干净目录重跑完全一致",
      files: [{ path: "model.json", result: "match" }],
      note: "复现说明",
    },
    inputs: [],
    environment: { harnessVersion: "deadbeef12345678" },
    ...overrides,
  }
}

function makeHookHarness() {
  const internal = (React as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE
  const cells: any[] = []
  const effects = new Map<number, any>()
  let cursor = 0
  const prevH = internal.H
  const dispatcher = {
    useState(init: any) {
      const i = cursor++
      if (!(i in cells)) cells[i] = { value: typeof init === "function" ? init() : init }
      return [cells[i].value, (v: any) => { cells[i].value = typeof v === "function" ? v(cells[i].value) : v }]
    },
    useRef(init: any) {
      const i = cursor++
      return (cells[i] ??= { value: { current: init } }).value
    },
    useMemo(fn: any, deps: any[]) {
      const i = cursor++
      const old = cells[i]
      if (!old || deps.length !== old.deps.length || deps.some((v, n) => !Object.is(v, old.deps[n]))) {
        cells[i] = { value: fn(), deps }
      }
      return cells[i].value
    },
    useEffect(effect: any, deps: any[]) {
      const i = cursor++
      const old = cells[i]
      if (!old || deps.length !== old.deps.length || deps.some((v, n) => !Object.is(v, old.deps[n]))) {
        effects.set(i, { i, effect, deps })
      }
    },
    useSyncExternalStore(_sub: any, snap: any) {
      cursor++
      return snap()
    },
  }
  return {
    draw<T>(renderFn: () => T): T {
      cursor = 0
      internal.H = dispatcher
      let tree: T
      try {
        tree = renderFn()
      } finally {
        internal.H = prevH
      }
      for (const next of effects.values()) {
        cells[next.i]?.cleanup?.()
        cells[next.i] = { deps: next.deps, cleanup: next.effect() }
      }
      effects.clear()
      return tree
    },
    cleanup() {
      for (const c of cells) c?.cleanup?.()
    },
  }
}

function findElements(node: any, pred: (el: any) => boolean, out: any[] = []): any[] {
  if (!node || typeof node !== "object") return out
  if (Array.isArray(node)) {
    for (const child of node) findElements(child, pred, out)
    return out
  }
  if (pred(node)) out.push(node)
  if (node.props?.children) findElements(node.props.children, pred, out)
  return out
}

describe("Canvas buildFileTree 与极简工作台", () => {
  test("buildFileTree 按文件夹分组、文件夹优先排序并递归统计文件数", () => {
    const files = [
      makeFile("did.xlsx", 2048),
      makeFile("raw/sub/panel.dta", 4096),
      makeFile("raw/readme.txt", 128),
      makeFile("clean\\final.csv", 1024),
    ]
    const tree = buildFileTree(files)
    expect(tree.map((n) => `${n.kind}:${n.name}`)).toEqual(["folder:clean", "folder:raw", "file:did.xlsx"])

    const cleanFolder = tree[0]!
    expect(cleanFolder.kind).toBe("folder")
    if (cleanFolder.kind === "folder") {
      expect(cleanFolder.fileCount).toBe(1)
      expect(cleanFolder.children[0]?.kind).toBe("file")
    }

    const rawFolder = tree[1]!
    expect(rawFolder.kind).toBe("folder")
    if (rawFolder.kind === "folder") {
      expect(rawFolder.fileCount).toBe(2)
      expect(rawFolder.children.map((n) => `${n.kind}:${n.name}`)).toEqual(["folder:sub", "file:readme.txt"])
      const sub = rawFolder.children[0]!
      if (sub.kind === "folder") {
        expect(sub.path).toBe("raw/sub")
        expect(sub.fileCount).toBe(1)
      }
    }
  })

  test("Canvas 保持 4 个 [role=tab]，论文三线表整合进顶栏且位于 tablist 之外，数据页签渲染目录树与 @引用/载入操作", () => {
    mockStore({
      canvasTab: "data",
      files: {
        inputs: [makeFile("did.xlsx", 2048)],
        outputs: [],
        sourceDir: "/Users/researcher/project",
        sourceFiles: [makeFile("raw/panel.dta", 4096), makeFile("did.xlsx", 2048)],
      },
    })
    const html = renderToStaticMarkup(createElement(Canvas, { onClose: () => {} }))
    const tablistMatch = /role="tablist"[^>]*>([\s\S]*?)<\/div>/.exec(html)
    expect(tablistMatch).not.toBeNull()
    expect((tablistMatch![1]!.match(/role="tab"/g) ?? []).length).toBe(4)
    expect(tablistMatch![1]!).not.toContain("论文三线表")
    expect(html).toContain("论文三线表")
    expect(html).toContain('aria-pressed="false"')
    // 兼容既有 E2E 的预览 title
    expect(html).toContain('title="预览 raw/panel.dta"')
    expect(html).toContain('title="预览 did.xlsx"')
    // @ 引用按钮
    expect(html).toContain('aria-label="引用 raw/panel.dta"')
    expect(html).toContain('title="引用到输入框"')
    // 文件夹节点与未载入文件「载入」按钮
    expect(html).toContain(">raw<")
    expect(html).toContain(">载入<")
  })

  test("DeliveryPanelCard 隐藏机器哈希并将复现对账收拢进 details", () => {
    mockStore()
    const html = renderToStaticMarkup(
      createElement(DeliveryPanelCard, { ws: "ws-1", d: makeDelivery(), staticView: true }),
    )
    expect(html).not.toContain("技能与提示词版本")
    expect(html).not.toContain("deadbeef12345678")
    expect(html).toContain("复现校验与原始文件包")
    expect(html).toContain("<details")
  })
})

describe("DynamicHarnessCard 去机器腔与键值参数表单", () => {
  test("CONTEXT_STAGE_LABEL 使用自然学术阶段名，不再出现内部实现术语", () => {
    mockStore()
    const baseSnap: DynamicHarnessSnapshot = {
      schema: "killstata_dynamic_harness",
      version: 1,
      workspaceId: "ws-1",
      threadId: "thread-1",
      workflowStage: "exploration",
      contextStage: "exploration_cleaning",
      profile: "free",
      shellAllowed: true,
      grantsExecution: false,
      skills: ["did"],
      basis: [],
      rationale: "DID 路由测试",
      prunedSections: [],
      injectedSections: [],
      tokenBudget: {
        targetMinTokens: 512,
        targetMaxTokens: 28000,
        estimatedContextTokens: 900,
        prunedBytes: 0,
        totalPromptChars: 1500,
        withinHealthyWindow: true,
        cumulativeTokens: 1000,
      },
      pendingValidators: [],
      activeRecipes: [],
      triggeredSignals: [],
    }
    const s1 = renderToStaticMarkup(createElement(DynamicHarnessCard, { workspaceId: "ws-1", deliveries: [], snapshot: baseSnap }))
    const s2 = renderToStaticMarkup(createElement(DynamicHarnessCard, { workspaceId: "ws-1", deliveries: [], snapshot: { ...baseSnap, contextStage: "modeling_diagnostics" } }))
    const s3 = renderToStaticMarkup(createElement(DynamicHarnessCard, { workspaceId: "ws-1", deliveries: [], snapshot: { ...baseSnap, contextStage: "writing_tabulation" } }))
    expect(s1).toContain("数据探索与清洗")
    expect(s1).not.toContain("仅注入画像与字典")
    expect(s1).not.toContain("动态路由")
    expect(s1).not.toContain("当前路由技能")
    expect(s1).not.toContain("已裁剪")
    expect(s2).toContain("计量建模与诊断")
    expect(s3).toContain("制表与报告撰写")
  })

  test("buildParameterOverrides 构造类型安全参数对象并拒绝非法/越界输入", () => {
    const params: Record<string, MethodParameter> = {
      cluster_var: { type: "column", required: true, default: "firm_id", enum: null, minimum: null, maximum: null },
      reps: { type: "integer", required: true, default: 200, enum: null, minimum: 50, maximum: 5000 },
      alpha: { type: "number", required: false, default: 0.05, enum: null, minimum: 0, maximum: 1 },
      robust: { type: "boolean", required: false, default: true, enum: null, minimum: null, maximum: null },
      vcov: { type: "string", required: false, default: "HC1", enum: ["HC1", "CRV1"], minimum: null, maximum: null },
    }
    const init = initParameterFormValues(params)
    expect(init).toEqual({
      cluster_var: "firm_id",
      reps: "200",
      alpha: "0.05",
      robust: true,
      vcov: "HC1",
    })

    const built = buildParameterOverrides(params, { ...init, reps: "500", robust: false })
    expect(built).toEqual({
      cluster_var: "firm_id",
      reps: 500,
      alpha: 0.05,
      robust: false,
      vcov: "HC1",
    })

    // 拒绝必填空值
    expect(() => buildParameterOverrides(params, { ...init, cluster_var: "   " })).toThrow("不能为空")
    // 拒绝非整数
    expect(() => buildParameterOverrides(params, { ...init, reps: "12.5" })).toThrow("须为整数")
    // 拒绝越界数字
    expect(() => buildParameterOverrides(params, { ...init, reps: "10" })).toThrow("不能小于 50")
    // 拒绝非法枚举
    expect(() => buildParameterOverrides(params, { ...init, vcov: "INVALID" })).toThrow("不在允许范围内")
    // 无参数返回 undefined
    expect(buildParameterOverrides({}, {})).toBeUndefined()
  })

  test("DynamicHarnessCard 配方区渲染键值表单而不是裸 JSON textarea", async () => {
    const origScaffold = api.scaffoldMethodDraft
    restores.push(() => { api.scaffoldMethodDraft = origScaffold })
    api.scaffoldMethodDraft = () => Promise.resolve({
      schema: "killstata_method_draft_scaffold",
      version: 1,
      workspaceId: "ws-1",
      deliveryId: "del-1",
      draftPath: "drafts/did.json",
      sha256: "d".repeat(64),
      bytes: 100,
      grantsExecution: false,
      draft: {
        schema: "killstata_method_draft",
        version: 1,
        name: "交错 DID 模板",
        description: "",
        tags: ["did"],
        inputContract: { description: "", requiredColumns: [], uniqueKeys: [] },
        parameters: {
          cluster_var: { type: "column", required: true, default: "firm_id", enum: null, minimum: null, maximum: null },
          use_bootstrap: { type: "boolean", required: false, default: true, enum: null, minimum: null, maximum: null },
        },
        entrypoint: "run.py",
        resultAdapter: { kind: "json", path: null },
        dependencies: {},
        syntheticExample: "",
        selfCheck: "",
        validatorRef: null,
        applicability: "",
        limitations: [],
        files: [],
      },
    })
    const del = makeDelivery({
      ledger: {
        estimation: true,
        decisions: [],
        checks: [],
        method: { kind: "did", label: "DID", implementation: "pyfixest", diagnostics: [], strictness: "flag" },
      },
    })
    const snap: DynamicHarnessSnapshot = {
      schema: "killstata_dynamic_harness",
      version: 1,
      workspaceId: "ws-1",
      threadId: "thread-1",
      workflowStage: "estimation",
      contextStage: "modeling_diagnostics",
      profile: "free",
      shellAllowed: true,
      grantsExecution: false,
      skills: ["did"],
      basis: [],
      rationale: "",
      prunedSections: [],
      injectedSections: [],
      tokenBudget: { targetMinTokens: 512, targetMaxTokens: 28000, estimatedContextTokens: 800, prunedBytes: 0, totalPromptChars: 1000, withinHealthyWindow: true, cumulativeTokens: 800 },
      pendingValidators: [],
      activeRecipes: [],
      triggeredSignals: [],
    }
    mockStore({ dynamicHarness: snap })
    const h = makeHookHarness()
    try {
      let tree = h.draw(() => DynamicHarnessCard({ workspaceId: "ws-1", threadId: "thread-1", deliveries: [del], snapshot: snap }))
      const toggleBtn = findElements(tree, (el) => el.type === "button" && renderToStaticMarkup(el).includes("保存为分析模板"))[0]
      toggleBtn.props.onClick()
      tree = h.draw(() => DynamicHarnessCard({ workspaceId: "ws-1", threadId: "thread-1", deliveries: [del], snapshot: snap }))
      const scaffoldBtn = findElements(tree, (el) => el.type === "button" && renderToStaticMarkup(el).includes("生成模板草稿"))[0]
      scaffoldBtn.props.onClick()
      await Bun.sleep(10)
      tree = h.draw(() => DynamicHarnessCard({ workspaceId: "ws-1", threadId: "thread-1", deliveries: [del], snapshot: snap }))
      const html = renderToStaticMarkup(tree)
      expect(html).not.toContain("<textarea")
      expect(html).toContain('aria-label="参数 cluster_var"')
      expect(html).toContain('aria-label="参数 use_bootstrap"')
    } finally {
      h.cleanup()
    }
  })
})

describe("Composer @文件 模糊补全与 pendingMention", () => {
  test("formatFileMention 与 insertMentionAt 正确处理普通路径与含空格路径", () => {
    expect(formatFileMention("raw/did.xlsx")).toBe("@raw/did.xlsx ")
    expect(formatFileMention("raw/my panel.xlsx")).toBe("@`raw/my panel.xlsx` ")

    expect(insertMentionAt("", 0, "did.xlsx")).toEqual({ nextText: "@did.xlsx ", nextCursor: 10 })
    expect(insertMentionAt("分析", 2, "raw/did.xlsx")).toEqual({ nextText: "分析 @raw/did.xlsx ", nextCursor: 17 })
    expect(insertMentionAt("请用 做回归", 3, "did.xlsx")).toEqual({ nextText: "请用 @did.xlsx 做回归", nextCursor: 13 })
  })

  test("parseMentionTrigger 仅在词边界 @ 后触发，拒绝邮箱地址", () => {
    expect(parseMentionTrigger("@did", 4)).toEqual({ start: 0, end: 4, query: "did" })
    expect(parseMentionTrigger("请分析 @raw/p", 10)).toEqual({ start: 4, end: 10, query: "raw/p" })
    expect(parseMentionTrigger("请用@", 3)).toBeNull()
    expect(parseMentionTrigger("user@example.com", 16)).toBeNull()
    expect(parseMentionTrigger("（@did", 5)).toBeNull()
    expect(parseMentionTrigger("(@did", 5)).toEqual({ start: 1, end: 5, query: "did" })
    expect(parseMentionTrigger("@did ", 5)).toBeNull()
  })

  test("collectMentionCandidates 去重优先保留已载入，matchMentionCandidates 模糊匹配最多 8 条", () => {
    const inputs = [makeFile("did.xlsx", 2048)]
    const sourceFiles = [
      makeFile("did.xlsx", 2048),
      makeFile("raw/did_panel.dta", 4096),
      ...Array.from({ length: 10 }, (_, i) => makeFile(`extra/file_${i}.csv`, 512)),
    ]
    const candidates = collectMentionCandidates(sourceFiles, inputs)
    expect(candidates.filter((c) => c.path === "did.xlsx")).toHaveLength(1)
    expect(candidates.find((c) => c.path === "did.xlsx")?.source).toBe("input")

    expect(matchMentionCandidates(candidates, "", 8)).toHaveLength(8)
    const matched = matchMentionCandidates(candidates, "dpd", 8)
    expect(matched.some((m) => m.path === "raw/did_panel.dta")).toBe(true)
  })

  test("Composer 输入 @ 弹出 listbox 补全浮层，且消费 pendingMention 并调用 consumeFileMention", () => {
    const consumeSpy = spyOn(storeMod, "consumeFileMention").mockImplementation(() => {})
    restores.push(() => consumeSpy.mockRestore())

    const state = mockStore({
      files: {
        inputs: [makeFile("did.xlsx", 2048)],
        outputs: [],
        sourceDir: "/tmp/proj",
        sourceFiles: [makeFile("raw/panel.dta", 4096)],
      },
      pendingMention: undefined,
    })

    const h = makeHookHarness()
    try {
      let tree = h.draw(() => Composer({}))
      const textarea = findElements(tree, (el) => el.type === "textarea")[0]
      textarea.props.onChange({ target: { value: "请分析 @", selectionStart: 5 } })
      tree = h.draw(() => Composer({}))
      const html = renderToStaticMarkup(tree)
      expect(html).toContain('role="listbox"')
      expect(html).toContain('aria-label="引用项目文件"')
      expect(html).toContain("did.xlsx")
      expect(html).toContain("已载入")
      expect(html).toContain("raw/panel.dta")
      expect(html).toContain("工作目录")

      // 触发 pendingMention 消费
      state.pendingMention = { seq: 7, path: "raw/my file.csv" } as any
      tree = h.draw(() => Composer({}))
      tree = h.draw(() => Composer({}))
      expect(consumeSpy).toHaveBeenCalledWith(7)
      const textareaAfter = findElements(tree, (el) => el.type === "textarea")[0]
      expect(textareaAfter.props.value).toContain("@`raw/my file.csv` ")
    } finally {
      h.cleanup()
    }
  })

  test("waiting=true 且 running=false 时 Composer 隐藏 ModelChip，避免与上方待确认卡片重复出现双模型按钮", () => {
    mockStore({
      running: false,
      pending: [{ id: "int-1", threadId: "thread-1", turnId: "turn-1", kind: "question", questions: [{ id: "q1", header: "确认", question: "选择变量", isOther: true, options: [] }] }],
      health: { ok: true, version: "0.2.0", model: "deepseek-chat", modelConfigured: true },
    })
    const htmlWaiting = renderToStaticMarkup(createElement(Composer, {}))
    expect(htmlWaiting).not.toContain("deepseek-chat")

    mockStore({
      running: false,
      pending: [],
      health: { ok: true, version: "0.2.0", model: "deepseek-chat", modelConfigured: true },
    })
    const htmlIdle = renderToStaticMarkup(createElement(Composer, {}))
    expect(htmlIdle).toContain("deepseek-chat")
  })

  test("未配置模型密钥时点击发送：保留草稿、给出提示并直达模型设置标签页", async () => {
    const failSpy = spyOn(storeMod, "fail").mockImplementation(() => {})
    const tabSpy = spyOn(storeMod, "openSettingsTab").mockImplementation(() => {})
    restores.push(() => failSpy.mockRestore(), () => tabSpy.mockRestore())
    mockStore({
      running: false,
      health: { ok: true, version: "0.2.0", model: "deepseek-chat", modelConfigured: false },
    })

    const h = makeHookHarness()
    try {
      let tree = h.draw(() => Composer({}))
      const textarea = findElements(tree, (el) => el.type === "textarea")[0]
      textarea.props.onChange({ target: { value: "跑一下双向固定效应回归", selectionStart: 11 } })
      tree = h.draw(() => Composer({}))
      const sendBtn = findElements(tree, (el) => el.type === "button" && el.props["aria-label"] === "发送")[0]
      await sendBtn.props.onClick()
      expect(tabSpy).toHaveBeenCalledWith("model")
      expect(failSpy).toHaveBeenCalledTimes(1)
      expect((failSpy.mock.calls[0]?.[0] as Error)?.message).toContain("尚未配置密钥")
      expect(storeMod.getComposerDraft(storeMod.composerDraftKey("ws-1", "thread-1"))).toBe("跑一下双向固定效应回归")
    } finally {
      h.cleanup()
    }
  })
})
