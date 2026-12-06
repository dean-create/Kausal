import { describe, expect, test } from "bun:test"
import { readFileSync, readdirSync } from "node:fs"
import path from "node:path"
import { tidyPaths, whereLabel } from "../src/hygiene"

const W = "/Users/user/.killstata-harness/workspaces/9fc2443f-cbd8-4411-b4ae-1cc41b7c882e"
const LEAK = /\/Users\/|\/private\/|\.killstata-harness|\.kausal(?:-app)?|workspaces\/[0-9a-f]{8}-|\/var\/folders/

describe("路径改写", () => {
  test("输入/输出目录：绝对路径变成用户的说法，文件名保留", () => {
    expect(tidyPaths(`ls -la ${W}/inputs ${W}/outputs`)).toBe("ls -la 输入目录 输出目录")
    expect(tidyPaths(`cat ${W}/inputs/data.csv`)).toBe("cat 输入目录/data.csv")
    expect(tidyPaths(`python ${W}/outputs/run.py > ${W}/outputs/log.txt`)).toBe("python 输出目录/run.py > 输出目录/log.txt")
  })
  test("真实命令样本（录像里出现过）：带 /private 前缀、技能目录、find 整个工作区", () => {
    expect(tidyPaths(`cat "/private${W}/codex-home/skills/research-workflow/SKILL.md"`)).toBe('cat "技能目录/research-workflow/SKILL.md"')
    expect(tidyPaths(`find ${W} -maxdepth 3 -type f 2>/dev/null | head -50`)).toBe("find 工作区 -maxdepth 3 -type f 2>/dev/null | head -50")
  })
  test("复现目录、内部目录、运行环境、引擎", () => {
    expect(tidyPaths(`${W}/repro/abc-123/outputs/x.json`)).toBe("复现目录/outputs/x.json")
    expect(tidyPaths(`${W}/codex-home/hooks.json`)).toBe("内部目录/hooks.json")
    expect(tidyPaths("File \"/Users/user/.killstata-harness/runtime/venv/lib/python3.12/site-packages/pandas/core/frame.py\", line 1")).toBe('File "运行环境/lib/python3.12/site-packages/pandas/core/frame.py", line 1')
    expect(tidyPaths("/Users/user/Desktop/KillStata-main/killstata_harness/engine/src/x/y.py")).toBe("计量引擎/src/x/y.py")
  })
  test("数据目录不在默认位置（KILLSTATA_DATA_DIR）也能识别", () => {
    expect(tidyPaths("cat /data/ks/workspaces/9fc2443f-cbd8-4411-b4ae-1cc41b7c882e/outputs/a.csv")).toBe("cat 输出目录/a.csv")
  })
  test("反例：用户自己的路径和普通文字不被改写；相似目录名不被误伤", () => {
    for (const s of ["cat /tmp/我的数据.csv", "ls ../inputs", "echo 输入目录", "open /Users/user/Documents/a.csv", `cat ${W}/inputs-old/a.csv`.replace(W, "/x/workspaces/not-a-uuid"), "没有路径的一句话"]) expect(tidyPaths(s)).toBe(s)
    expect(tidyPaths(`ls ${W}/inputs-old`)).toBe("ls 工作区/inputs-old") // 只有工作区前缀被改写，inputs-old 不是输入目录
  })
  test("改写后不再含内部路径特征", () => {
    const raw = `ls -la ${W}/inputs && cat "/private${W}/codex-home/skills/a/SKILL.md" && find ${W} -type f`
    expect(LEAK.test(tidyPaths(raw))).toBe(false)
  })
  test("whereLabel：工作区目录给出说明，其他目录不说", () => {
    expect(whereLabel(`${W}/outputs`)).toBe("输出目录"); expect(whereLabel("/tmp")).toBeUndefined(); expect(whereLabel(undefined)).toBeUndefined()
  })
  test("录像里每条命令和输出经改写后都不含内部路径", () => {
    const dir = path.join(import.meta.dir, "../e2e/fixtures/sessions"); let n = 0
    for (const f of readdirSync(dir)) for (const e of JSON.parse(readFileSync(path.join(dir, f), "utf8")).events) {
      const it = e.ev.item; if (e.ev.type === "item.completed" && it?.type === "commandExecution") { n++; for (const s of [it.command, it.aggregatedOutput ?? "", it.cwd ?? ""]) expect(LEAK.test(tidyPaths(String(s))), `${f}: ${String(s).slice(0, 100)}`).toBe(false) }
    }
    expect(n).toBeGreaterThan(5)
  })
})

describe("Windows 反斜杠路径与 .kausal 前缀改写", () => {
  const WIN_UID = "9fc2443f-cbd8-4411-b4ae-1cc41b7c882e"
  test("Windows 盘符、.kausal / .kausal-app / %USERPROFILE% 路径与引擎路径改写", () => {
    expect(tidyPaths(`C:\\Users\\alice\\.kausal\\workspaces\\${WIN_UID}\\inputs\\data.csv`)).toBe("输入目录\\data.csv")
    expect(tidyPaths(`C:\\Users\\alice\\.killstata-harness\\workspaces\\${WIN_UID}\\outputs\\run.py`)).toBe("输出目录\\run.py")
    expect(tidyPaths(`%USERPROFILE%\\.kausal\\runtime\\venv\\Scripts\\python.exe`)).toBe("运行环境\\Scripts\\python.exe")
    expect(tidyPaths(`C:\\Users\\alice\\.kausal-app\\runtime\\python.exe`)).toBe("运行环境\\python.exe")
    expect(tidyPaths(`D:\\Kausal\\killstata_harness\\engine\\src\\x\\y.py`)).toBe("计量引擎\\src\\x\\y.py")
    expect(whereLabel(`C:\\Users\\alice\\.kausal\\workspaces\\${WIN_UID}\\outputs`)).toBe("输出目录")
  })

  test("UNC 路径与含空格 Windows 路径改写（不泄漏前缀且不吞掉前导文字/反例）", () => {
    expect(tidyPaths(`\\\\server\\share\\.kausal\\workspaces\\${WIN_UID}\\inputs\\a.csv`)).toBe("输入目录\\a.csv")
    expect(tidyPaths(`\\\\server\\My Share\\.kausal\\workspaces\\${WIN_UID}\\outputs\\a.csv`)).toBe("输出目录\\a.csv")
    expect(tidyPaths(`C:\\Users\\Alice Smith\\.kausal\\workspaces\\${WIN_UID}\\inputs\\a.csv`)).toBe("输入目录\\a.csv")
    expect(tidyPaths(`C:\\Program Files\\Kausal\\killstata_harness\\engine\\src\\x.py`)).toBe("计量引擎\\src\\x.py")
    expect(tidyPaths(`C:\\Program Files (x86)\\Kausal\\killstata_harness\\engine\\run.py`)).toBe("计量引擎\\run.py")
    expect(tidyPaths(`Reading C:\\Users\\Alice Smith\\.kausal\\workspaces\\${WIN_UID}\\inputs\\a.csv`)).toBe("Reading 输入目录\\a.csv")
    expect(tidyPaths(`Reading C:\\Users\\alice\\Documents\\data.csv and C:\\Users\\Alice Smith\\.kausal\\workspaces\\${WIN_UID}\\inputs\\a.csv`)).toBe(
      "Reading C:\\Users\\alice\\Documents\\data.csv and 输入目录\\a.csv",
    )
    expect(tidyPaths(`Reading C:\\Users\\alice\\Documents\\data.csv and \\\\server\\share\\.kausal\\workspaces\\${WIN_UID}\\inputs\\a.csv`)).toBe(
      "Reading C:\\Users\\alice\\Documents\\data.csv and 输入目录\\a.csv",
    )
  })

  test("反例：普通 Windows 用户路径与相对路径不被误改", () => {
    expect(tidyPaths("C:\\Users\\alice\\Documents\\data.csv")).toBe("C:\\Users\\alice\\Documents\\data.csv")
    expect(tidyPaths("dir ..\\inputs")).toBe("dir ..\\inputs")
  })

  test("性能与准确度：50KB 高斜杠密度文本在 <50ms 内完成且仍准确脱敏嵌入内部路径", () => {
    const slashHeavy = "/a/b/c/d/e/f/g/h/i/j/k/l/m/n/o/p/q/r/s/t".repeat(1300) // > 50KB
    const t0 = performance.now()
    expect(tidyPaths(slashHeavy)).toBe(slashHeavy)
    const dtNoMatch = performance.now() - t0
    expect(dtNoMatch).toBeLessThan(50)

    const withInternal = `${slashHeavy} ${W}/inputs/panel.csv ${slashHeavy.slice(0, 5000)}`
    const t1 = performance.now()
    const rewritten = tidyPaths(withInternal)
    const dtWithMatch = performance.now() - t1
    expect(dtWithMatch).toBeLessThan(50)
    expect(rewritten).toContain("输入目录/panel.csv")
    expect(LEAK.test(rewritten)).toBe(false)
  })
})
