import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { pathsOverlap } from "../src/codex-home"
import { classifyNotice } from "../src/worker-notices"

describe("上游安全与错误分类回归守卫", () => {
  test("classifyNotice 将含 forbidden/unauthorized/billing/rate limit 的 content_filter 拒答消息优先判为安全拦截且不可重试", () => {
    const samples = [
      "模型服务已拦截或拒绝本次响应（content_filter）：I cannot assist with unauthorized access.",
      "模型服务已拦截或拒绝本次响应（content_filter）：This action is forbidden by our policy.",
      "模型服务已拦截或拒绝本次响应（content_filter）：I cannot help with billing fraud.",
      "模型服务已拦截或拒绝本次响应（content_filter）：Exceeds rate limit safety policy.",
    ]
    for (const msg of samples) {
      const hit = classifyNotice(msg, true, { provider: "openai", model: "gpt-5" })
      expect(hit).not.toBeNull()
      expect(hit!.meta.category).toBe("general")
      expect(hit!.meta.retryable).toBe(false)
      expect(hit!.meta.title).toContain("拦截")
    }
  })

  test("pathsOverlap 准确识别相等、祖先、子孙、.. 前缀子目录与未创建软链子路径，并拒绝空串与兄弟目录", () => {
    const base = mkdtempSync(path.join(tmpdir(), "ks-overlap-"))
    try {
      const a = path.join(base, "dir-a")
      const child = path.join(a, "sub")
      const dotdotChild = path.join(a, "..cache")
      const sibling = path.join(base, "dir-a-2")
      mkdirSync(child, { recursive: true })
      mkdirSync(dotdotChild, { recursive: true })
      mkdirSync(sibling, { recursive: true })
      expect(pathsOverlap(a, a)).toBe(true)
      expect(pathsOverlap(a, child)).toBe(true)
      expect(pathsOverlap(child, a)).toBe(true)
      expect(pathsOverlap(a, dotdotChild)).toBe(true)
      expect(pathsOverlap(dotdotChild, a)).toBe(true)
      expect(pathsOverlap(a, path.join(a, "not-yet-created"))).toBe(true)
      expect(pathsOverlap(a, sibling)).toBe(false)
      expect(pathsOverlap("", process.cwd())).toBe(false)
      expect(pathsOverlap("   ", a)).toBe(false)
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })
})
