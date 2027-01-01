import { describe, expect, mock, test } from "bun:test"
import * as React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { CausalDagDrawer, type DagAnalysisResult } from "../src/components/CausalDagDrawer"
import { DeliveryDiffModal, type DeliveryDiffData } from "../src/components/DeliveryDiffModal"
import { LiveManuscriptPanel, type ManuscriptRefreshAudit } from "../src/components/LiveManuscriptPanel"
import { InteractionCard } from "../src/components/Interaction"
import { PlotStudio } from "../src/components/PlotStudio"
import { RefereePanel, type RefereeReviewRecord } from "../src/components/RefereePanel"
import { ReportLinks } from "../src/components/ReportExport"

let nextId = 0

function renderStateful<T>(renderFn: () => T) {
  const internal = (React as unknown as { __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE: { H: unknown } })
    .__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE
  const cells: unknown[] = []
  const cleanups: Array<() => void> = []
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
    useId() {
      const i = cursor++
      if (cells[i] === undefined) cells[i] = `:r${++nextId}:`
      return cells[i] as string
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
    if (node.props?.children !== undefined) findElements(node.props.children, predicate, out)
  }
  return out
}

function textContent(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node)
  if (Array.isArray(node)) return node.map(textContent).join("")
  if (React.isValidElement<{ children?: unknown }>(node)) return textContent(node.props.children)
  return ""
}

describe("PlotStudio", () => {
  test("切换 90% 与 99% 置信水平时 CI 误差线像素宽度真实增大", () => {
    const host = renderStateful(() =>
      PlotStudio({
        points: [
          { label: "treat", estimate: 0.42, se: 0.1 },
          { label: "ctrl", estimate: -0.05, se: 0.08 },
        ],
        initialTitle: "基准回归系数",
      }),
    )

    const getWidth = (tree: React.ReactElement) => {
      const bars = findElements(tree, (el) => el.type === "line" && el.props["data-role"] === "ci-bar" && el.props["data-point-index"] === 0)
      expect(bars.length).toBe(1)
      const bar = bars[0]!
      return {
        px: Math.abs(Number(bar.props.x2) - Number(bar.props.x1)),
        low: Number(bar.props["data-ci-low"]),
        high: Number(bar.props["data-ci-high"]),
      }
    }

    const findBtn = (tree: React.ReactElement, label: string) => {
      const hit = findElements(tree, (el) => el.type === "button" && textContent(el).trim() === label)[0]
      expect(hit).toBeDefined()
      return hit!
    }

    let tree = host.render() as React.ReactElement
    const w95 = getWidth(tree)
    ;(findBtn(tree, "90%").props.onClick as () => void)()
    tree = host.render() as React.ReactElement
    const w90 = getWidth(tree)
    ;(findBtn(tree, "99%").props.onClick as () => void)()
    tree = host.render() as React.ReactElement
    const w99 = getWidth(tree)

    expect(w90.px).toBeLessThan(w95.px)
    expect(w95.px).toBeLessThan(w99.px)
    expect(w90.low).toBeCloseTo(0.42 - 1.645 * 0.1, 3)
    expect(w99.high).toBeCloseTo(0.42 + 2.576 * 0.1, 3)
    host.unmount()
  })

  test("带 period 的数据自动切换为纵向事件研究图，并支持 PDF 导出回调", async () => {
    const onExportPdf = mock(async () => {})
    const html = renderToStaticMarkup(
      <PlotStudio
        points={[
          { label: "t-2", period: -2, estimate: 0.01, se: 0.04 },
          { label: "t-1", period: -1, estimate: 0, se: 0, isRef: true },
          { label: "t+1", period: 1, estimate: 0.28, se: 0.06 },
        ]}
        onExportPdf={onExportPdf}
      />,
    )
    expect(html).toContain("<path")
    expect(html).toContain("相对时期")
    expect(html).toContain("t-1")

    const host = renderStateful(() =>
      PlotStudio({
        points: [{ label: "t+1", period: 1, estimate: 0.28, se: 0.06 }],
        initialTitle: "动态效应",
        onExportPdf,
      }),
    )
    const tree = host.render() as React.ReactElement
    const pdfBtn = findElements(tree, (el) => el.type === "button" && textContent(el).trim() === "PDF")[0]!
    await (pdfBtn.props.onClick as () => Promise<void>)()
    expect(onExportPdf).toHaveBeenCalledTimes(1)
    host.unmount()
  })

  test("过滤非有限系数并在空数据时渲染空态", () => {
    const html = renderToStaticMarkup(
      <PlotStudio points={[{ label: "bad", estimate: Number.NaN, se: 0.1 }, { label: "negSe", estimate: 0.2, se: -1 }]} />,
    )
    expect(html).toContain("暂无可绘制的系数。")
  })
})

describe("LiveManuscriptPanel", () => {
  const sampleAudit: ManuscriptRefreshAudit = {
    totalUpdated: 4,
    unchangedCount: 11,
    missingKeys: ["m1.old_var.coef"],
    oldPackageSha256: "aaaa1111bbbb2222",
    newPackageSha256: "cccc3333dddd4444",
    hasSignFlip: true,
    hasSignificanceFlip: true,
    changes: [
      { key: "m1.treat.coef", label: "核心处理效应", oldValue: "0.184***", newValue: "-0.092", kind: "sign_flip", occurrences: 2 },
      { key: "m1.nobs", label: "样本量", oldValue: "1,200", newValue: "1,180", kind: "numeric", occurrences: 2 },
    ],
  }

  test("渲染变动审计单中的更新处数、符号反转、显著性变化与缺失槽位", () => {
    const html = renderToStaticMarkup(
      <LiveManuscriptPanel
        deliveryId="del-1"
        packageSha256="cccc3333dddd4444"
        initialAudit={sampleAudit}
        onExport={async () => {}}
        onRefresh={async () => sampleAudit}
      />,
    )
    expect(html).toContain("Markdown")
    expect(html).toContain("LaTeX")
    expect(html).toContain("Word")
    expect(html).toContain("上传旧草稿刷新")
    expect(html).toContain("已更新 4 处")
    expect(html).toContain("未变 11 处")
    expect(html).toContain("符号反转")
    expect(html).toContain("显著性变化")
    expect(html).toContain("核心处理效应")
    expect(html).toContain("m1.old_var.coef")
  })

  test("多行共享模型前缀时提取至表头上方并保留完整 title", () => {
    const prefixed: ManuscriptRefreshAudit = {
      ...sampleAudit,
      changes: [
        { key: "m1.did.coef", label: "Model (1) Baseline · did 系数", oldValue: "0.245***", newValue: "-0.132", kind: "sign_flip", occurrences: 1 },
        { key: "m1.did.se", label: "Model (1) Baseline · did 标准误", oldValue: "0.042", newValue: "0.088", kind: "numeric", occurrences: 1 },
      ],
    }
    const html = renderToStaticMarkup(
      <LiveManuscriptPanel deliveryId="del-1" initialAudit={prefixed} onExport={async () => {}} onRefresh={async () => prefixed} />,
    )
    expect(html).toContain(">Model (1) Baseline</p>")
    expect(html).toContain(">did 系数</span>")
    expect(html).toContain(">did 标准误</span>")
    expect(html).toContain('title="Model (1) Baseline · did 系数"')
  })

  test("拒绝不支持的文件后缀并展示错误提示", async () => {
    const onRefresh = mock(async () => sampleAudit)
    const host = renderStateful(() =>
      LiveManuscriptPanel({
        deliveryId: "del-1",
        onExport: async () => {},
        onRefresh,
      }),
    )
    let tree = host.render() as React.ReactElement
    const input = findElements(tree, (el) => el.type === "input" && el.props.type === "file")[0]!
    await (input.props.onChange as (e: unknown) => Promise<void>)({
      target: { files: [new File(["hi"], "draft.pdf")], value: "draft.pdf" },
    })
    tree = host.render() as React.ReactElement
    expect(onRefresh).not.toHaveBeenCalled()
    expect(textContent(tree)).toContain("仅支持 .md、.tex 或 .docx 草稿文件。")
    host.unmount()
  })
})

describe("RefereePanel", () => {
  const review: RefereeReviewRecord = {
    id: "rev-1",
    blindMode: "same_model_isolated",
    providerId: "deepseek",
    providerName: "DeepSeek",
    model: "deepseek-chat",
    journal: "economic_research",
    comments: [
      {
        id: "c1",
        severity: "major",
        title: "平行趋势前检验偏弱",
        critique: "请补充事件研究前置期联合显著性检验。",
        evidenceRef: "table_1.csv",
        actionPrompt: "请对主回归补充事件研究法与前置期联合 F 检验。",
      },
      {
        id: "c2",
        severity: "minor",
        title: "变量单位说明",
        critique: "建议在表注中补充因变量量纲。",
        evidenceRef: "summary.md",
        actionPrompt: "请在表注补充各变量的度量单位。",
      },
    ],
  }

  test("same_model_isolated 显示同模型盲审标签，点击填入检验仅回调 onFillPrompt", () => {
    const onSimulate = mock(async () => review)
    const onFillPrompt = mock((_prompt: string) => {})
    const onExportResponse = mock(async () => {})

    const host = renderStateful(() =>
      RefereePanel({
        deliveryId: "del-1",
        candidates: [
          { providerId: "deepseek", providerName: "DeepSeek", model: "deepseek-chat" },
          { providerId: "openai", providerName: "OpenAI", model: "gpt-4.1" },
        ],
        initialReview: review,
        followupOptions: [{ id: "del-2", label: "稳健性检验交付" }],
        onSimulate,
        onFillPrompt,
        onExportResponse,
      }),
    )

    const tree = host.render() as React.ReactElement
    const allText = textContent(tree)
    expect(allText).toContain("同模型盲审")
    expect(allText).toContain("主要意见")
    expect(allText).toContain("次要意见")

    const fillButtons = findElements(tree, (el) => el.type === "button" && textContent(el).includes("填入检验"))
    expect(fillButtons.length).toBe(2)
    ;(fillButtons[0]!.props.onClick as () => void)()

    expect(onFillPrompt).toHaveBeenCalledTimes(1)
    expect(onFillPrompt).toHaveBeenCalledWith("请对主回归补充事件研究法与前置期联合 F 检验。")
    expect(onSimulate).not.toHaveBeenCalled()
    expect(onExportResponse).not.toHaveBeenCalled()
    host.unmount()
  })

  test("候选模型加载中禁用开始盲审且不闪现同模型盲审；无可用模型时不误显同模型盲审", () => {
    const loadingHtml = renderToStaticMarkup(
      <RefereePanel
        deliveryId="del-1"
        candidates={[]}
        loadingCandidates
        initialReview={null}
        onSimulate={async () => review}
        onFillPrompt={() => {}}
      />,
    )
    expect(loadingHtml).toContain("加载中")
    expect(loadingHtml).toContain("disabled")
    expect(loadingHtml).not.toContain("同模型盲审")

    const emptyHtml = renderToStaticMarkup(
      <RefereePanel
        deliveryId="del-1"
        candidates={[]}
        initialReview={null}
        onSimulate={async () => review}
        onFillPrompt={() => {}}
      />,
    )
    expect(emptyHtml).not.toContain("同模型盲审")
    expect(emptyHtml).toContain("配置模型")
  })
})

describe("DeliveryDiffModal", () => {
  const diffData: DeliveryDiffData = {
    leftId: "d1",
    rightId: "d2",
    leftLabel: "基准交付",
    rightLabel: "加控制交付",
    coefficients: [
      {
        name: "treat",
        leftEstimate: 0.215,
        rightEstimate: -0.041,
        delta: -0.256,
        leftSe: 0.052,
        rightSe: 0.088,
        leftStars: "***",
        rightStars: "",
        signFlip: true,
        significanceFlip: true,
        status: "changed",
      },
    ],
    sample: {
      left: { initialRows: 1000, finalRows: 960, dropRate: 0.04 },
      right: { initialRows: 1000, finalRows: 910, dropRate: 0.09 },
      rowFingerprintStatus: "unavailable_legacy",
    },
    script: {
      lines: [
        { kind: "ctx", leftLine: 1, rightLine: 1, text: "import pyfixest as pf" },
        { kind: "del", leftLine: 2, rightLine: null, text: "m = pf.feols('y ~ treat', df)" },
        { kind: "add", leftLine: null, rightLine: 2, text: "m = pf.feols('y ~ treat + x1', df)" },
      ],
    },
  }

  test("open=false 时不渲染内容", () => {
    const html = renderToStaticMarkup(
      <DeliveryDiffModal open={false} options={[]} leftId="" rightId="" onSelect={() => {}} data={null} onClose={() => {}} />,
    )
    expect(html).toBe("")
  })

  test("渲染显著性翻转与符号反转、unavailable_legacy 提示及可键盘滚动脚本区", () => {
    const options = [
      { id: "d1", label: "基准交付" },
      { id: "d2", label: "加控制交付" },
    ]
    const coefHtml = renderToStaticMarkup(
      <DeliveryDiffModal open options={options} leftId="d1" rightId="d2" onSelect={() => {}} data={diffData} onClose={() => {}} />,
    )
    expect(coefHtml).toContain("显著性翻转")
    expect(coefHtml).toContain("符号反转")
    expect(coefHtml).toContain("treat")

    const sampleHtml = renderToStaticMarkup(
      <DeliveryDiffModal open options={options} leftId="d1" rightId="d2" onSelect={() => {}} data={diffData} initialTab="sample" onClose={() => {}} />,
    )
    expect(sampleHtml).toContain("历史交付无行级指纹，仅对比样本流统计。")

    const scriptHtml = renderToStaticMarkup(
      <DeliveryDiffModal open options={options} leftId="d1" rightId="d2" onSelect={() => {}} data={diffData} initialTab="script" onClose={() => {}} />,
    )
    expect(scriptHtml).toContain('tabindex="0"')
    expect(scriptHtml).toContain('aria-label="脚本差异内容"')
    expect(scriptHtml).toContain("pf.feols")
  })
})

describe("CausalDagDrawer", () => {
  const colliderAnalysis: DagAnalysisResult = {
    valid: true,
    roles: {
      treat: "treatment",
      y: "outcome",
      coll: "collider",
      conf: "confounder",
    },
    warnings: [
      { code: "COLLIDER_BIAS", severity: "danger", nodeId: "coll", message: "控制变量 coll 为碰撞因子，将打开伪相关路径。" },
    ],
    currentControlsValid: false,
    openBiasPaths: [["treat", "coll", "y"]],
    minimalAdjustmentSets: [["conf"]],
  }

  test("标红碰撞偏误节点与徽标，并确保多实例渲染零重复 SVG ID", () => {
    const html = renderToStaticMarkup(
      <div>
        <CausalDagDrawer
          treatment="treat"
          outcome="y"
          initialVariables={["conf", "coll"]}
          initialControls={["coll"]}
          initialEdges={[
            { from: "conf", to: "treat", kind: "directed" },
            { from: "conf", to: "y", kind: "directed" },
            { from: "treat", to: "coll", kind: "directed" },
            { from: "y", to: "coll", kind: "directed" },
          ]}
          initialAnalysis={colliderAnalysis}
          onAnalyze={async () => colliderAnalysis}
          defaultOpen
        />
        <CausalDagDrawer
          treatment="treat"
          outcome="y"
          initialVariables={["conf"]}
          initialAnalysis={colliderAnalysis}
          onAnalyze={async () => colliderAnalysis}
          defaultOpen
        />
      </div>,
    )

    expect(html).toContain("碰撞偏误")
    expect(html).toContain('data-node-id="coll" data-danger="true"')
    expect(html).toContain("控制变量 coll 为碰撞因子")
    expect(html).toContain("{conf}")

    const ids = [...html.matchAll(/(?<=\s)id="([^"]+)"/g)].map((m) => m[1]!)
    expect(ids.length).toBe(6)
    expect(new Set(ids).size).toBe(6)
  })

  test("点击变量胶囊切换控制并支持一键套用建议调整集", async () => {
    const onAnalyze = mock(async () => ({
      ...colliderAnalysis,
      warnings: [],
      currentControlsValid: true,
      openBiasPaths: [],
    }))
    const host = renderStateful(() =>
      CausalDagDrawer({
        treatment: "treat",
        outcome: "y",
        initialVariables: ["conf", "coll"],
        initialControls: ["coll"],
        initialAnalysis: colliderAnalysis,
        onAnalyze,
        defaultOpen: true,
      }),
    )

    let tree = host.render() as React.ReactElement
    const collNode = findElements(tree, (el) => el.type === "g" && el.props["data-node-id"] === "coll")[0]!
    ;(collNode.props.onClick as () => void)()
    expect(onAnalyze).toHaveBeenCalledTimes(1)
    expect((onAnalyze.mock.calls[0] as unknown as [{ controls: string[] }])[0].controls).toEqual([])

    tree = host.render() as React.ReactElement
    const adjBtn = findElements(tree, (el) => el.type === "button" && textContent(el).trim() === "{conf}")[0]!
    ;(adjBtn.props.onClick as () => void)()
    expect(onAnalyze).toHaveBeenCalledTimes(2)
    expect((onAnalyze.mock.calls[1] as unknown as [{ controls: string[] }])[0].controls).toEqual(["conf"])
    host.unmount()
  })

  test("无初始连边且尚未分析时给出极简连边引导，且连边下拉具备窄屏防溢出约束", () => {
    const html = renderToStaticMarkup(
      <CausalDagDrawer
        treatment="treat"
        outcome="y"
        initialVariables={["very_long_control_variable_name_for_narrow_screen"]}
        onAnalyze={async () => colliderAnalysis}
        defaultOpen
      />,
    )
    expect(html).toContain("添加")
    expect(html).toContain("连边")
    expect(html).toContain("先添加变量因果连边")
    expect(html).toContain("max-w-full")
  })

  test("ReportLinks 将主下载按钮置于缩略图上方并限制系数预览图高度", () => {
    const html = renderToStaticMarkup(
      <ReportLinks
        workspaceId="ws-1"
        report={{
          schema: "killstata_report",
          version: 1,
          id: "rep-1",
          workspaceId: "ws-1",
          deliveryId: "del-1",
          threadId: "th-1",
          createdAt: 1,
          rendererFingerprint: "a".repeat(64),
          options: { title: "主表", interpretation: "", limitations: "", precision: 3, uncertainty: "se", stars: true },
          models: [{ path: "main.json", label: "M1", role: "main" }],
          files: [
            { path: "coefficients.svg", size: 100, sha256: "b".repeat(64) },
            { path: "table.docx", size: 200, sha256: "c".repeat(64) },
          ],
          notice: "ok",
        }}
      />,
    )
    const btnPos = html.indexOf("下载论文表")
    const imgPos = html.indexOf("<img")
    expect(btnPos).toBeGreaterThan(-1)
    expect(imgPos).toBeGreaterThan(-1)
    expect(btnPos).toBeLessThan(imgPos)
    expect(html).toContain("max-h-36")
  })

  test("主规格确认卡采用更宽松高度并将确认选项固定在滚动区下方避免被因果图顶出可视区", () => {
    const html = renderToStaticMarkup(
      <InteractionCard
        keyboard={false}
        i={{
          id: "int-spec",
          kind: "question",
          threadId: "th-1",
          questions: [{
            id: "spec",
            header: "确认主规格",
            question: "请确认这次要估计的主规格",
            card: {
              title: "主规格卡",
              rows: [
                { label: "被解释变量", value: "y" },
                { label: "核心解释变量", value: "did" },
                { label: "控制变量", value: "x1、x2" },
                { label: "样本范围", value: "2005-2021" },
                { label: "固定效应", value: "region、year" },
                { label: "推断方式", value: "聚类稳健" },
                { label: "识别假设", value: "平行趋势" },
              ],
            },
            options: [{ label: "确认，按此规格执行" }],
          }],
        }}
      />,
    )
    expect(html).toContain("max-h-[76vh]")
    const fieldsetEnd = html.indexOf("</fieldset>")
    const confirmPos = html.indexOf("确认，按此规格执行")
    expect(fieldsetEnd).toBeGreaterThan(-1)
    expect(confirmPos).toBeGreaterThan(fieldsetEnd)
  })
})
