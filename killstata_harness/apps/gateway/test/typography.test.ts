import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { inGatewayDataDir } from "../src/env"
import {
  readGlobalTypography,
  renderTypographyGuidance,
  saveGlobalTypography,
  TypographyValidationError,
} from "../src/typography"

describe("global journal typography persistence & guidance rendering", () => {
  let tmp: string

  beforeEach(() => {
    tmp = realpathSync(mkdtempSync(path.join(tmpdir(), "kausal-typo-")))
  })

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true })
  })

  test("returns null and empty guidance when not yet configured", () => {
    inGatewayDataDir(tmp, () => {
      expect(readGlobalTypography()).toBeNull()
      expect(renderTypographyGuidance(null)).toBe("")
    })
  })

  test("saves and reads valid typography and renders Chinese guidance block", () => {
    inGatewayDataDir(tmp, () => {
      const saved = saveGlobalTypography({ preset: "ej_zh", uncertainty: "t", precision: 4, stars: false })
      expect(saved).toEqual({ preset: "ej_zh", uncertainty: "t", precision: 4, stars: false })
      expect(readGlobalTypography()).toEqual(saved)
      const guidance = renderTypographyGuidance(saved)
      expect(guidance).toContain("《经济研究》")
      expect(guidance).toContain('preset="ej_zh"')
      expect(guidance).toContain("4 位")
      expect(guidance).toContain('uncertainty="t"')
      expect(guidance).toContain("stars=false")
    })
  })

  test("rejects invalid preset, uncertainty, precision, or stars", () => {
    inGatewayDataDir(tmp, () => {
      expect(() => saveGlobalTypography({ preset: "unknown", uncertainty: "se", precision: 3, stars: true })).toThrow(TypographyValidationError)
      expect(() => saveGlobalTypography({ preset: "aer", uncertainty: "bad", precision: 3, stars: true })).toThrow(TypographyValidationError)
      expect(() => saveGlobalTypography({ preset: "aer", uncertainty: "se", precision: 99, stars: true })).toThrow(TypographyValidationError)
      expect(() => saveGlobalTypography({ preset: "aer", uncertainty: "se", precision: 3, stars: "yes" })).toThrow(TypographyValidationError)
      expect(readGlobalTypography()).toBeNull()
    })
  })
})
