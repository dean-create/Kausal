import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import * as React from "react"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { setDemoReadOnly } from "../src/api"
import { shortTabName, useWorkbenchTabSync, WorkbenchTabBar } from "../src/components/WorkbenchTabBar"
import {
  activateWorkbenchTab,
  applyWorkbenchTabsStorageValue,
  closeOtherWorkbenchTabs,
  closeWorkbenchTab,
  cycleWorkbenchTab,
  EMPTY_WORKBENCH_STATE,
  getWorkspaceWorkbenchTabs,
  MAX_WORKBENCH_TABS,
  MAX_WORKBENCH_WORKSPACES,
  openWorkbenchTab,
  resetWorkbenchTabsForTest,
  showWorkbenchHome,
  syncPreviewIntoWorkbenchTabs,
  togglePinWorkbenchTab,
  useWorkspaceWorkbenchTabs,
  WORKBENCH_TABS_STORAGE_KEY,
  workbenchTabId,
} from "../src/lib/workbench-tabs"
import * as storeMod from "../src/store"
import type { PreviewTarget } from "../src/store"

class MemoryStorage implements Storage {
  private data = new Map<string, string>()
  get length() { return this.data.size }
  clear() { this.data.clear() }
  getItem(key: string) { return this.data.get(key) ?? null }
  key(index: number) { return [...this.data.keys()][index] ?? null }
  removeItem(key: string) { this.data.delete(key) }
  setItem(key: string, value: string) { this.data.set(key, String(value)) }
}

const origLocalStorage = (globalThis as { localStorage?: Storage }).localStorage
const origWindow = (globalThis as { window?: unknown }).window
const origDocument = (globalThis as { document?: unknown }).document
const origRAF = globalThis.requestAnimationFrame
const origCancelRAF = globalThis.cancelAnimationFrame
const restores: (() => void)[] = []

function makeTarget(
  title: string,
  opts?: { scope?: PreviewTarget["previewScope"]; workspaceId?: string; url?: string; download?: string },
): PreviewTarget {
  const ws = opts?.workspaceId ?? "ws1"
  const scope = opts?.scope ?? "files"
  const folder = scope === "inputs" ? "inputs" : scope === "source" ? "source" : "outputs"
  const url = opts?.url ?? `/api/workspaces/${ws}/files/${folder}/${encodeURIComponent(title)}`
  return {
    title,
    url,
    download: opts?.download ?? url,
    previewScope: scope,
    workspaceId: ws,
  }
}

function makeFakeWindow() {
  const map = new Map<string, Set<(ev: any) => void>>()
  return {
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener(type: string, fn: (ev: any) => void) {
      let s = map.get(type)
      if (!s) { s = new Set(); map.set(type, s) }
      s.add(fn)
    },
    removeEventListener(type: string, fn: (ev: any) => void) {
      map.get(type)?.delete(fn)
    },
    dispatch(type: string, ev: any) {
      for (const fn of [...(map.get(type) ?? [])]) fn(ev)
    },
  }
}

function depsChanged(prev: unknown[] | undefined, next: unknown[] | undefined): boolean {
  if (!prev || !next || prev.length !== next.length) return true
  return prev.some((v, i) => !Object.is(v, next[i]))
}

function mountHook<T>(renderFn: () => T) {
  const internal = (React as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE
  const cells: any[] = []
  const cleanups: (void | (() => void))[] = []
  let pendingEffects: { idx: number; fn: () => void | (() => void); deps?: unknown[] }[] = []
  let cursor = 0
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
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const i = cursor++
      if (!(i in cells) || depsChanged(cells[i].deps, deps)) pendingEffects.push({ idx: i, fn, deps })
    },
    useSyncExternalStore(_sub: any, snap: () => any) {
      cursor++
      return snap()
    },
  }
  const render = (): T => {
    const prev = internal.H
    internal.H = dispatcher
    cursor = 0
    pendingEffects = []
    try {
      return renderFn()
    } finally {
      internal.H = prev
      for (const eff of pendingEffects) {
        cleanups[eff.idx]?.()
        cells[eff.idx] = { deps: eff.deps }
        cleanups[eff.idx] = eff.fn()
      }
    }
  }
  const unmount = () => { for (const c of cleanups) c?.() }
  return { render, unmount }
}

beforeEach(() => {
  ;(globalThis as { localStorage?: Storage }).localStorage = new MemoryStorage()
  globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => { cb(0); return 1 }) as typeof requestAnimationFrame
  globalThis.cancelAnimationFrame = (() => {}) as typeof cancelAnimationFrame
  setDemoReadOnly(false)
  resetWorkbenchTabsForTest()
})

afterEach(() => {
  for (const r of restores.splice(0)) r()
  setDemoReadOnly(false)
  resetWorkbenchTabsForTest()
  if (origLocalStorage === undefined) delete (globalThis as { localStorage?: Storage }).localStorage
  else (globalThis as { localStorage?: Storage }).localStorage = origLocalStorage
  if (origWindow === undefined) delete (globalThis as { window?: unknown }).window
  else (globalThis as { window?: unknown }).window = origWindow
  if (origDocument === undefined) delete (globalThis as { document?: unknown }).document
  else (globalThis as { document?: unknown }).document = origDocument
  if (origRAF === undefined) delete (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame
  else globalThis.requestAnimationFrame = origRAF
  if (origCancelRAF === undefined) delete (globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame
  else globalThis.cancelAnimationFrame = origCancelRAF
})

describe("workbench-tabs 状态管理与淘汰策略", () => {
  test("workbenchTabId 按 scope/workspace/title 生成唯一稳定键", () => {
    expect(workbenchTabId(makeTarget("did.xlsx", { scope: "inputs", workspaceId: "w1" }))).toBe("inputs:w1:did.xlsx")
    expect(workbenchTabId(makeTarget("did.xlsx", { scope: "source", workspaceId: "w1" }))).toBe("source:w1:did.xlsx")
    expect(workbenchTabId({ title: "a.py", url: "/api/a", download: "/api/a" })).toBe("files::a.py")
  })

  test("openWorkbenchTab 去重、置前固定排序，超出 12 项优先淘汰最旧未固定标签并保留固定项", () => {
    const previewSpy = spyOn(storeMod, "setPreview")
    restores.push(() => previewSpy.mockRestore())

    const first = openWorkbenchTab("ws1", makeTarget("f01.py"))
    const second = openWorkbenchTab("ws1", makeTarget("f02.py"))
    // 重复打开同一文件去重，不新增 Tab
    const dup = openWorkbenchTab("ws1", makeTarget("f01.py"))
    expect(dup.id).toBe(first.id)
    expect(getWorkspaceWorkbenchTabs("ws1").tabs).toHaveLength(2)
    expect(getWorkspaceWorkbenchTabs("ws1").activeTabId).toBe(first.id)
    expect(previewSpy).toHaveBeenCalled()

    // 固定 f02 置前
    togglePinWorkbenchTab("ws1", second.id)
    expect(getWorkspaceWorkbenchTabs("ws1").tabs.map((t) => t.title)).toEqual(["f02.py", "f01.py"])
    expect(getWorkspaceWorkbenchTabs("ws1").tabs[0]!.pinned).toBe(true)

    // 再开 10 个补满到 12 个（此时 f02 已固定，f01 是最早打开的未固定项）
    for (let i = 3; i <= MAX_WORKBENCH_TABS; i++) {
      openWorkbenchTab("ws1", makeTarget(`f${String(i).padStart(2, "0")}.py`))
    }
    expect(getWorkspaceWorkbenchTabs("ws1").tabs).toHaveLength(MAX_WORKBENCH_TABS)

    // 打开第 13 个：淘汰最旧未固定项 f01，完整保留已固定的 f02
    const t13 = openWorkbenchTab("ws1", makeTarget("f13.py"))
    const st = getWorkspaceWorkbenchTabs("ws1")
    expect(st.tabs).toHaveLength(MAX_WORKBENCH_TABS)
    expect(st.activeTabId).toBe(t13.id)
    expect(st.tabs.some((t) => t.title === "f02.py" && t.pinned)).toBe(true)
    expect(st.tabs.some((t) => t.title === "f01.py")).toBe(false)
    expect(st.tabs[0]!.title).toBe("f02.py")
  })

  test("极端边界：12 个全部已固定后再开第 13 个仍受限于 12 且新标签成功打开", () => {
    for (let i = 1; i <= MAX_WORKBENCH_TABS; i++) {
      const tab = openWorkbenchTab("ws1", makeTarget(`p${i}.py`))
      togglePinWorkbenchTab("ws1", tab.id)
    }
    const extra = openWorkbenchTab("ws1", makeTarget("new.py"))
    const st = getWorkspaceWorkbenchTabs("ws1")
    expect(st.tabs).toHaveLength(MAX_WORKBENCH_TABS)
    expect(st.activeTabId).toBe(extra.id)
    expect(st.tabs.some((t) => t.title === "new.py")).toBe(true)
    expect(st.tabs.some((t) => t.title === "p1.py")).toBe(false)
  })

  test("closeWorkbenchTab 自动激活相邻 Tab 或回到主视图，关闭非激活项不打扰当前视图", () => {
    const previewSpy = spyOn(storeMod, "setPreview")
    restores.push(() => previewSpy.mockRestore())

    const a = openWorkbenchTab("ws1", makeTarget("a.py"))
    const b = openWorkbenchTab("ws1", makeTarget("b.py"))
    const c = openWorkbenchTab("ws1", makeTarget("c.py"))
    previewSpy.mockClear()

    // 关闭非激活项 a：不调用 setPreview，保持 c 激活
    closeWorkbenchTab("ws1", a.id)
    expect(getWorkspaceWorkbenchTabs("ws1").activeTabId).toBe(c.id)
    expect(previewSpy).not.toHaveBeenCalled()

    // 关闭末尾激活项 c：回退激活左侧相邻项 b
    closeWorkbenchTab("ws1", c.id)
    expect(getWorkspaceWorkbenchTabs("ws1").activeTabId).toBe(b.id)
    expect(previewSpy).toHaveBeenLastCalledWith(b.target)

    // 关闭最后一个项 b：回到主视图（activeTabId = null，setPreview(undefined)）
    closeWorkbenchTab("ws1", b.id)
    expect(getWorkspaceWorkbenchTabs("ws1")).toBe(EMPTY_WORKBENCH_STATE)
    expect(previewSpy).toHaveBeenLastCalledWith(undefined)
  })

  test("closeOtherWorkbenchTabs 保留固定项并在原激活项被关时切换到保留项", () => {
    const previewSpy = spyOn(storeMod, "setPreview")
    restores.push(() => previewSpy.mockRestore())

    const p = openWorkbenchTab("ws1", makeTarget("did.xlsx", { scope: "inputs" }))
    togglePinWorkbenchTab("ws1", p.id)
    const a = openWorkbenchTab("ws1", makeTarget("a.py"))
    const b = openWorkbenchTab("ws1", makeTarget("b.py"))
    const c = openWorkbenchTab("ws1", makeTarget("c.py")) // 当前激活

    // 在 c 激活时对 b 执行“关闭其他”：保留固定项 p 与目标 b，且自动切至 b
    closeOtherWorkbenchTabs("ws1", b.id)
    const st = getWorkspaceWorkbenchTabs("ws1")
    expect(st.tabs.map((t) => t.title)).toEqual(["did.xlsx", "b.py"])
    expect(st.activeTabId).toBe(b.id)
    expect(previewSpy).toHaveBeenLastCalledWith(b.target)
    expect(a.id).not.toBe(b.id)
    expect(c.id).not.toBe(b.id)

    // 传入不存在的 keepTabId 应安全忽略不误删
    closeOtherWorkbenchTabs("ws1", "non-existent")
    expect(getWorkspaceWorkbenchTabs("ws1").tabs).toHaveLength(2)
  })

  test("showWorkbenchHome、activateWorkbenchTab、cycleWorkbenchTab 与 syncPreviewIntoWorkbenchTabs 联动", () => {
    const a = openWorkbenchTab("ws1", makeTarget("a.py"))
    const b = openWorkbenchTab("ws1", makeTarget("b.py"))
    showWorkbenchHome("ws1")
    expect(getWorkspaceWorkbenchTabs("ws1").tabs).toHaveLength(2)
    expect(getWorkspaceWorkbenchTabs("ws1").activeTabId).toBeNull()

    // 从主视图正向循环切到第一个，反向循环绕回最后一个
    cycleWorkbenchTab("ws1", 1)
    expect(getWorkspaceWorkbenchTabs("ws1").activeTabId).toBe(a.id)
    cycleWorkbenchTab("ws1", -1)
    expect(getWorkspaceWorkbenchTabs("ws1").activeTabId).toBe(b.id)

    // syncPreviewIntoWorkbenchTabs 自动纳入未登记文件并保持幂等
    const cTarget = makeTarget("c.md")
    syncPreviewIntoWorkbenchTabs("ws1", cTarget)
    const snap1 = getWorkspaceWorkbenchTabs("ws1")
    expect(snap1.tabs.map((t) => t.title)).toEqual(["a.py", "b.py", "c.md"])
    expect(snap1.activeTabId).toBe(workbenchTabId(cTarget))
    syncPreviewIntoWorkbenchTabs("ws1", makeTarget("c.md"))
    expect(getWorkspaceWorkbenchTabs("ws1")).toBe(snap1)

    // 同步 undefined 时清空激活态但保留列表
    syncPreviewIntoWorkbenchTabs("ws1", undefined)
    expect(getWorkspaceWorkbenchTabs("ws1").activeTabId).toBeNull()
    expect(getWorkspaceWorkbenchTabs("ws1").tabs).toHaveLength(3)

    // activateWorkbenchTab 再次激活
    activateWorkbenchTab("ws1", a.id)
    expect(getWorkspaceWorkbenchTabs("ws1").activeTabId).toBe(a.id)
  })
})

describe("workbench-tabs 持久化、安全校验与 React 19 快照稳定性", () => {
  test("localStorage 持久化读写、重载恢复与 30 工作区上限裁剪", () => {
    const pinned = openWorkbenchTab("ws-a", makeTarget("did.xlsx", { scope: "inputs", workspaceId: "ws-a" }))
    togglePinWorkbenchTab("ws-a", pinned.id)
    const active = openWorkbenchTab("ws-a", makeTarget("analysis.py", { workspaceId: "ws-a" }))

    // 模拟页面刷新（重置内存状态但保留 localStorage）
    resetWorkbenchTabsForTest()
    const restored = getWorkspaceWorkbenchTabs("ws-a")
    expect(restored.tabs.map((t) => t.title)).toEqual(["did.xlsx", "analysis.py"])
    expect(restored.tabs[0]!.pinned).toBe(true)
    expect(restored.activeTabId).toBe(active.id)

    // 写入超过 30 个工作区，仅保留最近活跃的 30 个
    for (let i = 1; i <= MAX_WORKBENCH_WORKSPACES + 5; i++) {
      openWorkbenchTab(`w-${i}`, makeTarget(`f${i}.py`, { workspaceId: `w-${i}` }))
    }
    const raw = JSON.parse(localStorage.getItem(WORKBENCH_TABS_STORAGE_KEY) ?? "{}")
    expect(Object.keys(raw.workspaces)).toHaveLength(MAX_WORKBENCH_WORKSPACES)
    expect(raw.workspaces["w-1"]).toBeUndefined()
    expect(raw.workspaces[`w-${MAX_WORKBENCH_WORKSPACES + 5}`]).toBeDefined()
  })

  test("损坏 JSON、危险 URL、凭据查询参数与原型污染键均被安全拒绝", () => {
    localStorage.setItem(WORKBENCH_TABS_STORAGE_KEY, "{broken-json")
    resetWorkbenchTabsForTest()
    expect(getWorkspaceWorkbenchTabs("ws1")).toBe(EMPTY_WORKBENCH_STATE)

    localStorage.setItem(
      WORKBENCH_TABS_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        workspaces: {
          __proto__: { tabs: [{ title: "x", target: { title: "x", url: "/api/a", download: "/api/a" } }] },
          ws1: {
            activeTabId: "files:ws1:good.py",
            tabs: [
              { title: "xss.html", target: { title: "xss.html", url: "javascript:alert(1)", download: "/api/a" }, openedAt: 1 },
              { title: "ext.py", target: { title: "ext.py", url: "https://evil.example/a.py", download: "/api/a" }, openedAt: 2 },
              { title: "bslash.py", target: { title: "bslash.py", url: "/\\evil.example/a.py", download: "/api/a" }, openedAt: 2 },
              { title: "nonapi.py", target: { title: "nonapi.py", url: "/not-api/a.py", download: "/api/a" }, openedAt: 2 },
              { title: "leak.py", target: { title: "leak.py", url: "/api/workspaces/ws1/files/outputs/a.py?token=secret123", download: "/api/a" }, openedAt: 3 },
              { title: "good.py", target: { title: "good.py", url: "/api/workspaces/ws1/files/outputs/good.py", download: "/api/workspaces/ws1/files/outputs/good.py", previewScope: "files", workspaceId: "ws1" }, openedAt: 4 },
            ],
          },
        },
      }),
    )
    resetWorkbenchTabsForTest()
    const st = getWorkspaceWorkbenchTabs("ws1")
    expect(st.tabs.map((t) => t.title)).toEqual(["good.py"])
    expect(st.activeTabId).toBe("files:ws1:good.py")
    expect(getWorkspaceWorkbenchTabs("__proto__")).toBe(EMPTY_WORKBENCH_STATE)

    // 写入侧同样拒绝把带 token 查询参数的 URL 落盘到 localStorage
    openWorkbenchTab("ws-sec", makeTarget("secret.py", { workspaceId: "ws-sec", url: "/api/x?token=topsecret", download: "/api/x?token=topsecret" }))
    expect(localStorage.getItem(WORKBENCH_TABS_STORAGE_KEY) ?? "").not.toContain("topsecret")
  })

  test("demo 只读模式不读写 localStorage", () => {
    setDemoReadOnly(true)
    openWorkbenchTab("demo", makeTarget("demo.py", { workspaceId: "demo" }))
    expect(localStorage.getItem(WORKBENCH_TABS_STORAGE_KEY)).toBeNull()
  })

  test("useWorkspaceWorkbenchTabs 返回稳定缓存快照引用，满足 React 19 useSyncExternalStore 安全要求", () => {
    const hook = mountHook(() => useWorkspaceWorkbenchTabs("ws-react19"))
    const empty1 = hook.render()
    const empty2 = hook.render()
    expect(empty1).toBe(EMPTY_WORKBENCH_STATE)
    expect(Object.is(empty1, empty2)).toBe(true)

    openWorkbenchTab("ws-react19", makeTarget("model.py", { workspaceId: "ws-react19" }))
    const s1 = hook.render()
    const s2 = hook.render()
    expect(Object.is(s1, s2)).toBe(true)
    expect(Object.is(s1.tabs, s2.tabs)).toBe(true)

    // 修改其他工作区不影响当前工作区引用
    openWorkbenchTab("ws-other", makeTarget("other.py", { workspaceId: "ws-other" }))
    expect(Object.is(hook.render(), s1)).toBe(true)

    // 跨窗 storage 同步：未变动的工作区保持引用，变更的工作区实时更新
    const syncedRaw = JSON.stringify({
      version: 1,
      order: ["ws-react19", "ws-other"],
      workspaces: {
        "ws-react19": { tabs: s1.tabs, activeTabId: s1.activeTabId },
        "ws-other": {
          tabs: [
            { id: "files:ws-other:synced.do", title: "synced.do", target: makeTarget("synced.do", { workspaceId: "ws-other" }), pinned: true, openedAt: 99 },
          ],
          activeTabId: "files:ws-other:synced.do",
        },
      },
    })
    applyWorkbenchTabsStorageValue(syncedRaw)
    expect(Object.is(hook.render(), s1)).toBe(true)
    expect(getWorkspaceWorkbenchTabs("ws-other").tabs.map((t) => t.title)).toEqual(["synced.do"])
    expect(getWorkspaceWorkbenchTabs("ws-other").tabs[0]!.pinned).toBe(true)
    // 跨窗 storage 同步不劫持本窗 activeTabId（本窗仍高亮原有标签或本地关闭态）
    expect(getWorkspaceWorkbenchTabs("ws-other").activeTabId).toBeNull()
    hook.unmount()
  })
})

function findElements(node: unknown, pred: (el: React.ReactElement<any>) => boolean, out: React.ReactElement<any>[] = []): React.ReactElement<any>[] {
  if (!node) return out
  if (Array.isArray(node)) { for (const c of node) findElements(c, pred, out); return out }
  if (React.isValidElement<any>(node)) {
    if (pred(node)) out.push(node)
    if (node.props?.children) findElements(node.props.children, pred, out)
  }
  return out
}

describe("WorkbenchTabBar 渲染与快捷键交互", () => {
  test("空态返回 null 零噪音输出，staticPreview 渲染 3 个典型标签且零网络请求", () => {
    const emptyHtml = renderToStaticMarkup(createElement(WorkbenchTabBar, { workspaceId: "ws-empty" }))
    expect(emptyHtml).toBe("")

    const staticHtml = renderToStaticMarkup(createElement(WorkbenchTabBar, { staticPreview: true }))
    expect(staticHtml).toContain('role="tablist"')
    expect(staticHtml).toContain('aria-label="已打开的文件标签"')
    expect(staticHtml).toContain("工作台")
    expect(staticHtml).toContain("did.xlsx")
    expect(staticHtml).toContain("analysis.py")
    expect(staticHtml).toContain("table1.docx")
    expect(staticHtml).toContain('aria-label="取消固定 did.xlsx"')
    expect(staticHtml).toContain('aria-selected="true"')
  })

  test("WorkbenchTabBar 点击切换、工作台回主视图、固定、中键关闭与按钮关闭完整交互", () => {
    const t1 = openWorkbenchTab("ws-ui", makeTarget("sub/did.xlsx", { scope: "inputs", workspaceId: "ws-ui" }))
    const t2 = openWorkbenchTab("ws-ui", makeTarget("scripts/analysis.py", { workspaceId: "ws-ui" }))
    const view = mountHook(() => WorkbenchTabBar({ workspaceId: "ws-ui" }))
    const tree1 = view.render()

    // 校验短文件名与完整路径 title
    const tabs = findElements(tree1, (el) => el.type === "button" && el.props.role === "tab")
    expect(tabs).toHaveLength(3) // 工作台 + 2 文件
    expect(tabs[1]!.props.title).toBe("sub/did.xlsx")
    expect(tabs[2]!.props.title).toBe("scripts/analysis.py")
    expect(tabs[2]!.props["aria-selected"]).toBe(true)

    // 点击「工作台」回到主视图但保留已打开标签
    tabs[0]!.props.onClick()
    expect(getWorkspaceWorkbenchTabs("ws-ui").activeTabId).toBeNull()
    expect(getWorkspaceWorkbenchTabs("ws-ui").tabs).toHaveLength(2)

    // 点击 did.xlsx 标签重新激活
    tabs[1]!.props.onClick()
    expect(getWorkspaceWorkbenchTabs("ws-ui").activeTabId).toBe(t1.id)

    // 点击固定 analysis.py 使其置前
    const pinBtn = findElements(view.render(), (el) => el.type === "button" && el.props["aria-label"] === "固定 analysis.py")[0]!
    pinBtn.props.onClick()
    expect(getWorkspaceWorkbenchTabs("ws-ui").tabs[0]!.id).toBe(t2.id)
    expect(getWorkspaceWorkbenchTabs("ws-ui").tabs[0]!.pinned).toBe(true)

    // 中键点击 did.xlsx 关闭该标签
    const didTabBtn = findElements(view.render(), (el) => el.type === "button" && el.props.title === "sub/did.xlsx")[0]!
    let midPrevented = false
    didTabBtn.props.onMouseDown({ button: 1, preventDefault() { midPrevented = true } })
    expect(midPrevented).toBe(true)
    expect(getWorkspaceWorkbenchTabs("ws-ui").tabs.map((t) => t.id)).toEqual([t2.id])

    // 点击关闭按钮关掉最后一个标签后组件回到 null 空态
    const closeBtn = findElements(view.render(), (el) => el.type === "button" && el.props["aria-label"] === "关闭 analysis.py")[0]!
    closeBtn.props.onClick()
    expect(view.render()).toBeNull()
    view.unmount()
  })

  test("shortTabName 提取短文件名，useWorkbenchTabSync 支持 Alt+]/Alt+[ 并尊重输入框聚焦", () => {
    expect(shortTabName("outputs/tables/table1.docx")).toBe("table1.docx")
    expect(shortTabName("a\\b\\script.do")).toBe("script.do")

    const fakeWin = makeFakeWindow()
    ;(globalThis as { window?: unknown }).window = fakeWin
    ;(globalThis as { document?: unknown }).document = { querySelector: () => null, activeElement: null }

    const t1 = makeTarget("a.py", { workspaceId: "ws-kbd" })
    const t2 = makeTarget("b.py", { workspaceId: "ws-kbd" })
    openWorkbenchTab("ws-kbd", t1)
    openWorkbenchTab("ws-kbd", t2)
    activateWorkbenchTab("ws-kbd", workbenchTabId(t1))

    const hook = mountHook(() => { useWorkbenchTabSync("ws-kbd", t1) })
    hook.render()

    // Alt+]（模拟 macOS Option+] 产出 code=BracketRight, key=‘）切到 b.py
    let prevented = false
    fakeWin.dispatch("keydown", {
      altKey: true, metaKey: false, ctrlKey: false, shiftKey: false,
      code: "BracketRight", key: "‘", defaultPrevented: false, isComposing: false,
      preventDefault() { prevented = true },
    })
    expect(prevented).toBe(true)
    expect(getWorkspaceWorkbenchTabs("ws-kbd").activeTabId).toBe(workbenchTabId(t2))

    // 焦点在 INPUT 内时忽略 Alt+[
    ;(globalThis as { document?: unknown }).document = {
      querySelector: () => null,
      activeElement: { tagName: "INPUT", isContentEditable: false },
    }
    let ignoredPrevent = false
    fakeWin.dispatch("keydown", {
      altKey: true, metaKey: false, ctrlKey: false, shiftKey: false,
      code: "BracketLeft", key: "[", defaultPrevented: false, isComposing: false,
      preventDefault() { ignoredPrevent = true },
    })
    expect(ignoredPrevent).toBe(false)
    expect(getWorkspaceWorkbenchTabs("ws-kbd").activeTabId).toBe(workbenchTabId(t2))
    hook.unmount()
  })
})
