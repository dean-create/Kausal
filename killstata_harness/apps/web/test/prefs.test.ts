import { describe, expect, test } from "bun:test"
import {
  DEFAULTS,
  DEFAULT_SHORTCUTS,
  FONT_MAX,
  FONT_MIN,
  eventToShortcut,
  formatShortcutParts,
  matchShortcut,
  normalizeShortcut,
  parsePrefs,
} from "../src/prefs"

describe("parsePrefs：读出来的偏好不可信，逐项校验", () => {
  test("空、坏数据、非对象：全用默认", () => {
    for (const bad of [null, undefined, "x", 3, [], {}]) expect(parsePrefs(bad)).toEqual(DEFAULTS)
  })
  test("合法值原样保留，旧 providers 标签平滑迁移到 model", () => {
    expect(parsePrefs({ theme: "dark", fontSize: 17, steps: "detailed", settingsTab: "general", language: "en", busySend: "steer" })).toEqual({
      ...DEFAULTS,
      theme: "dark",
      fontSize: 17,
      steps: "detailed",
      settingsTab: "general",
      language: "en",
      busySend: "steer",
    })
    expect(parsePrefs({ theme: "light", fontSize: 15, steps: "standard", settingsTab: "providers" })).toEqual({
      ...DEFAULTS,
      theme: "light",
      fontSize: 15,
      steps: "standard",
      settingsTab: "model",
    })
  })
  test("不认识的取值回到默认，别的项不受影响", () => {
    const p = parsePrefs({ theme: "purple", steps: "all", settingsTab: "plugins", language: "fr", busySend: "drop", fontSize: 16 })
    expect(p).toEqual({ ...DEFAULTS, fontSize: 16 })
  })
  test("字号夹在范围内，小数取整，非有限数回到默认", () => {
    expect(parsePrefs({ fontSize: 2 }).fontSize).toBe(FONT_MIN)
    expect(parsePrefs({ fontSize: 99 }).fontSize).toBe(FONT_MAX)
    expect(parsePrefs({ fontSize: 14.6 }).fontSize).toBe(15)
    for (const bad of [NaN, Infinity, "15", null]) expect(parsePrefs({ fontSize: bad }).fontSize).toBe(DEFAULTS.fontSize)
  })
  test("快捷键解析：接受合法组合，拒绝裸键/仅 Shift/重复冲突", () => {
    expect(normalizeShortcut("mod+shift+k")).toBe("Mod+Shift+K")
    expect(normalizeShortcut("Ctrl+B")).toBe("Mod+B")
    expect(normalizeShortcut("Alt+s")).toBe("Alt+S")
    expect(normalizeShortcut("Mod+,")).toBe("Mod+,")
    for (const bad of ["", "A", "Enter", "Escape", "Shift+A", "Mod+", "Mod+Shift", "Hyper+B", "Mod+FooKey", "Mod+C", "Mod+V", "Mod+A", "Mod+Z", "Mod+Shift+Z"]) {
      expect(normalizeShortcut(bad)).toBeNull()
    }
    const parsed = parsePrefs({
      shortcuts: {
        toggleSidebar: "Alt+S",
        searchThreads: "Alt+S", // 与 toggleSidebar 冲突，回退默认
        toggleCanvas: "Enter", // 裸键非法，回退默认
        openSettings: "Mod+C", // 保留编辑快捷键，回退默认
      },
    })
    expect(parsed.shortcuts.toggleSidebar).toBe("Alt+S")
    expect(parsed.shortcuts.searchThreads).toBe(DEFAULT_SHORTCUTS.searchThreads)
    expect(parsed.shortcuts.toggleCanvas).toBe(DEFAULT_SHORTCUTS.toggleCanvas)
    expect(parsed.shortcuts.openSettings).toBe(DEFAULT_SHORTCUTS.openSettings)
  })
  test("快捷键事件识别：macOS Option+S/E 变体与 Dead 键按 code 稳定识别", () => {
    const macAltS = { key: "ß", code: "KeyS", metaKey: false, ctrlKey: false, altKey: true, shiftKey: false }
    expect(eventToShortcut(macAltS)).toBe("Alt+S")
    expect(matchShortcut(macAltS, "Alt+S")).toBe(true)
    const macDeadE = { key: "Dead", code: "KeyE", metaKey: false, ctrlKey: false, altKey: true, shiftKey: false }
    expect(eventToShortcut(macDeadE)).toBe("Alt+E")
    expect(matchShortcut(macDeadE, "Alt+E")).toBe(true)
    const macModShiftK = { key: "K", code: "KeyK", metaKey: true, ctrlKey: false, altKey: false, shiftKey: true }
    expect(eventToShortcut(macModShiftK)).toBe("Mod+Shift+K")
    expect(matchShortcut(macModShiftK, "Mod+Shift+K")).toBe(true)
    const bareEnter = { key: "Enter", code: "Enter", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false }
    expect(eventToShortcut(bareEnter)).toBeNull()
    expect(formatShortcutParts("Mod+Shift+K", true)).toEqual(["⌘", "⇧", "K"])
    expect(formatShortcutParts("Mod+Shift+K", false)).toEqual(["Ctrl", "Shift", "K"])
  })
  test("modelPrefs 解析：接受合法按模型偏好、拒绝非法档位/越界窗口与原型污染键并限制条数上限", () => {
    const raw: Record<string, unknown> = {
      "deepseek:deepseek-flash": { reasoningEffort: "high", contextWindowLimit: 524288 },
      "openai:gpt-5": { reasoningEffort: null, contextWindowLimit: 131072 },
      "bad:effort": { reasoningEffort: "turbo", contextWindowLimit: 100 },
      "bad:huge": { reasoningEffort: "low", contextWindowLimit: 99_999_999 },
      "bad:float": { reasoningEffort: "low", contextWindowLimit: 128000.5 },
      constructor: { reasoningEffort: "max", contextWindowLimit: 262144 },
      prototype: { reasoningEffort: "max", contextWindowLimit: 262144 },
    }
    Object.defineProperty(raw, "__proto__", { value: { reasoningEffort: "max", contextWindowLimit: 262144 }, enumerable: true })
    const parsed = parsePrefs({ modelPrefs: raw })
    expect(parsed.modelPrefs["deepseek:deepseek-flash"]).toEqual({ reasoningEffort: "high", contextWindowLimit: 524288 })
    expect(parsed.modelPrefs["openai:gpt-5"]).toEqual({ reasoningEffort: null, contextWindowLimit: 131072 })
    expect(parsed.modelPrefs["bad:effort"]).toBeUndefined()
    expect(parsed.modelPrefs["bad:huge"]).toEqual({ reasoningEffort: "low" })
    expect(parsed.modelPrefs["bad:float"]).toEqual({ reasoningEffort: "low" })
    expect(Object.prototype.hasOwnProperty.call(parsed.modelPrefs, "__proto__")).toBe(false)
    expect(Object.prototype.hasOwnProperty.call(parsed.modelPrefs, "constructor")).toBe(false)
    expect(Object.prototype.hasOwnProperty.call(parsed.modelPrefs, "prototype")).toBe(false)

    // 超过 64 条上限时截断到最近 64 条
    const many: Record<string, unknown> = {}
    for (let i = 0; i < 80; i++) many[`p:m-${i}`] = { reasoningEffort: "low" }
    const capped = parsePrefs({ modelPrefs: many }).modelPrefs
    expect(Object.keys(capped).length).toBe(64)
    expect(capped["p:m-0"]).toBeUndefined()
    expect(capped["p:m-79"]).toEqual({ reasoningEffort: "low" })
  })
})
