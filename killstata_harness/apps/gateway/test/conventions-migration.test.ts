import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { inGatewayDataDir } from "../src/env"
import {
  globalConventionsFile,
  migrateAllLegacyConventions,
  readGlobalConventions,
  readGlobalConventionsView,
} from "../src/conventions"
import { createWorkspace, workspacePaths } from "../src/workspaces"

describe("multi-workspace legacy conventions migration & pure-read GET view", () => {
  let tmp: string

  beforeEach(() => {
    tmp = realpathSync(mkdtempSync(path.join(tmpdir(), "kausal-conv-mig-")))
  })

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true })
  })

  test("merges multiple legacy workspace conventions losslessly, preserves overflow (>8KB), and moves migrated files to trash/", () => {
    inGatewayDataDir(tmp, () => {
      const w1 = createWorkspace("项目A")
      const w2 = createWorkspace("项目B")
      const w3 = createWorkspace("项目C-超大")
      const f1 = path.join(workspacePaths(w1.id).root, "conventions.md")
      const f2 = path.join(workspacePaths(w2.id).root, "conventions.md")
      const f3 = path.join(workspacePaths(w3.id).root, "conventions.md")
      writeFileSync(f1, "A口径：聚类到省份")
      writeFileSync(f2, "B口径：剔除金融业")
      // 7.5KB so adding w3 after w1+w2 exceeds 8KB limit
      writeFileSync(f3, "C".repeat(8100))

      const res = migrateAllLegacyConventions()
      expect(res.migrated).toBe(2)
      expect(res.skipped).toBe(1)

      const merged = readGlobalConventions()
      expect(merged).toContain("### 原项目：项目A")
      expect(merged).toContain("A口径：聚类到省份")
      expect(merged).toContain("### 原项目：项目B")
      expect(merged).toContain("B口径：剔除金融业")
      expect(merged).not.toContain("项目C-超大")

      // Migrated legacy files moved out; overflow file preserved intact
      expect(existsSync(f1)).toBe(false)
      expect(existsSync(f2)).toBe(false)
      expect(existsSync(f3)).toBe(true)
      expect(readFileSync(f3, "utf8").length).toBe(8100)
    })
  })

  test("readGlobalConventionsView is pure read-only and returns explicit corruptError on invalid file", () => {
    inGatewayDataDir(tmp, () => {
      const f = globalConventionsFile()
      mkdirSync(path.dirname(f), { recursive: true })
      // Invalid NUL byte makes strict reader reject
      writeFileSync(f, Buffer.from([0x61, 0x00, 0x62]))
      const view = readGlobalConventionsView()
      expect(view.text).toBe("")
      expect(view.corruptError).toBeTruthy()
      // File untouched on disk
      expect(readFileSync(f).equals(Buffer.from([0x61, 0x00, 0x62]))).toBe(true)
    })
  })
})
