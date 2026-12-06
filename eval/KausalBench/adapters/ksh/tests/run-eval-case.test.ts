import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { createHash } from "node:crypto"
import {
  extractTokenFromMarkdown,
  loadAndValidateCase,
  redactText,
  resolveExperimentProviderId,
  resolveExperimentSkillSelection,
  resolveImageInput,
} from "../run-eval-case"

describe("KausalBench v2 run-eval-case helpers", () => {
  test("resolves DeepSeek/GLM-Flash text-only default and dynamic skill selection", () => {
    expect(resolveImageInput("deepseek-chat")).toBe(false)
    expect(resolveImageInput("deepseek-reasoner")).toBe(false)
    expect(resolveImageInput("GLM-5.3-Flash")).toBe(false)
    expect(resolveImageInput("deepseek-chat", true)).toBe(true)
    expect(resolveExperimentSkillSelection("no-skill")).toBe("static")
    expect(resolveExperimentSkillSelection("free")).toBe("dynamic")
    expect(resolveExperimentSkillSelection("managed")).toBe("dynamic")
    expect(resolveExperimentProviderId("scnet", "GLM-5.3-Flash")).toBe("zhipu")
    expect(resolveExperimentProviderId("scnet", "DeepSeek-V4.1-Flash")).toBe("deepseek")
  })

  test("redacts API keys cleanly including base64 '=' padded SCNet keys", () => {
    const raw = "Authorization: Bearer sk-1234567890abcdefghijklmnop= done"
    const clean = redactText(raw)
    expect(clean).not.toContain("sk-1234567890")
    expect(clean).not.toContain("=")
    expect(clean).toContain("[REDACTED]")
  })

  test("parses SCNet markdown section with escaped colons and trailing backslashes", () => {
    const md = [
      "1、超算互联网\\",
      "baseurl：\\",
      "OpenAI 兼容https\\://api.scnet.cn/api/llm/v1  Anthropic 兼容https\\://api.scnet.cn/api/llm/anthropic\\",
      "apikey：sk-TestScnetKey1234567890123456=\\",
      "modelname：GLM-5.3-Flash  ",
      "",
      "2、deepseek官方",
      "apikey：sk-OfficialDeepSeekKey9876543210987654",
    ].join("\n")
    const scnet = extractTokenFromMarkdown(md, "scnet")
    expect(scnet.apiKey).toBe("sk-TestScnetKey1234567890123456=")
    expect(scnet.baseUrl).toBe("https://api.scnet.cn/api/llm/v1")
    expect(scnet.model).toBe("GLM-5.3-Flash")
  })

  test("loads and validates kausalbench_case_v2 with SHA-256 verification", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "kb-v2-test-"))
    try {
      const csvBytes = Buffer.from("y,x\n1,2\n3,4\n")
      const csvPath = path.join(dir, "sample.csv")
      writeFileSync(csvPath, csvBytes)
      const sha = createHash("sha256").update(csvBytes).digest("hex")
      writeFileSync(path.join(dir, "prompt.md"), "请估计 y 对 x 的回归。\n")
      const casePath = path.join(dir, "case.json")
      writeFileSync(
        casePath,
        JSON.stringify({
          schema: "kausalbench_case_v2",
          id: "kb_b01_unit_test",
          legacy_id: null,
          module: "B",
          data_source: "public-classic",
          split: "dev",
          canary: false,
          title: "Unit test",
          methods: ["ols"],
          task_kind: "point_estimate",
          expected_outcome: "estimate",
          managed_support: "full",
          inputs: [{ name: "sample.csv", path: "sample.csv", sha256: sha, read_spec: null }],
          prompt_file: "prompt.md",
          interaction_script: { answers: [], main_spec_confirm: true },
          oracle_path: null,
          limits: { wallclock_s: 60, max_turns: 5 },
        }),
      )
      const loaded = loadAndValidateCase(casePath)
      expect(loaded.spec.id).toBe("kb_b01_unit_test")
      expect(loaded.inputFiles).toHaveLength(1)
      expect(loaded.inputFiles[0]!.bytes.length).toBe(csvBytes.length)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
