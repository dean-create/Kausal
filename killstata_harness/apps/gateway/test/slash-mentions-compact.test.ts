import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { CodexRpc } from "../../../packages/codex-client/src/rpc"
import { listSourceDirFolders } from "../src/local-files"
import {
  matchEnabledExtraSkills,
  materializeProductSkills,
  prepareCodexHome,
  recordSourceAiGenerated,
  refreshResearchConfigToml,
  renderConfig,
  selectDynamicHarnessSkills,
  selectProductSkills,
} from "../src/codex-home"
import { writeWorkspaceSourceDir } from "../src/workspaces"
import { deleteCustomSkill, toggleSkill, upsertCustomSkill } from "../src/skills-registry"
import { GRILL_ME_TURN_INSTRUCTIONS, parseSessionToolItemsByTurn, QUESTION_CARD_REQUEST_RE, WorkspaceWorker } from "../src/worker"
import { paths } from "../src/config"
import type { WorkspacePaths } from "../src/workspaces"

function makeWs(root: string): WorkspacePaths {
  const w: WorkspacePaths = {
    root,
    inputs: path.join(root, "inputs"),
    outputs: path.join(root, "outputs"),
    repro: path.join(root, "repro"),
    deliveries: path.join(root, "deliveries"),
    codexHome: path.join(root, "codex"),
    pydeps: path.join(root, "pydeps"),
  }
  mkdirSync(w.inputs, { recursive: true })
  mkdirSync(w.outputs, { recursive: true })
  mkdirSync(w.codexHome, { recursive: true })
  return w
}

describe("slash, mentions, folders & dynamic skill routing", () => {
  let tmp: string

  beforeEach(() => {
    tmp = mkdtempSync(path.join(tmpdir(), "kausal-smc-test-"))
  })

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true })
  })

  test("listSourceDirFolders returns sorted folders containing valid IMPORT_EXTS files and skips hidden/symlinks", () => {
    const src = path.join(tmp, "project")
    mkdirSync(path.join(src, "data", "panel"), { recursive: true })
    mkdirSync(path.join(src, "empty-dir"), { recursive: true })
    mkdirSync(path.join(src, ".hidden"), { recursive: true })
    writeFileSync(path.join(src, "data", "panel", "main.csv"), "a,b\n1,2\n")
    writeFileSync(path.join(src, ".hidden", "secret.csv"), "a\n1\n")
    writeFileSync(path.join(src, "empty-dir", "notes.bin"), "binary")
    const outside = path.join(tmp, "outside")
    mkdirSync(outside, { recursive: true })
    writeFileSync(path.join(outside, "leak.csv"), "a\n1\n")
    symlinkSync(outside, path.join(src, "sym-dir"))

    const folders = listSourceDirFolders(realpathSync(src), { roots: { home: realpathSync(tmp), denied: [] } })
    expect(folders).toEqual(["data", "data/panel"])
  })

  test("materializeProductSkills force-materializes explicitSkillNames for workspace custom skill in free mode and excludes in managed mode", () => {
    const ws = makeWs(path.join(tmp, "ws"))
    upsertCustomSkill({ name: "my-ws-skill", description: "panel robustness helper", body: "# WS Skill\n", scope: "workspace" }, ws)

    // Free mode: explicitSkillNames materializes custom skill
    const freeRes = materializeProductSkills(ws, { explicitNames: [], explicitSkillNames: ["my-ws-skill"], profile: "free" }, null)
    expect(freeRes.materializedSkills).toContain("my-ws-skill")
    expect(existsSync(path.join(ws.codexHome, "skills", "my-ws-skill", "SKILL.md"))).toBe(true)

    // Managed mode: custom skill is not managedCompatible so excluded
    const managedRes = materializeProductSkills(ws, { explicitNames: [], explicitSkillNames: ["my-ws-skill"], profile: "managed" }, null)
    expect(managedRes.materializedSkills).not.toContain("my-ws-skill")
    expect(existsSync(path.join(ws.codexHome, "skills", "my-ws-skill", "SKILL.md"))).toBe(false)
  })

  test("selectDynamicHarnessSkills keyword-matches workspace custom skill in free mode only", () => {
    const ws = makeWs(path.join(tmp, "ws2"))
    upsertCustomSkill({ name: "custom-synth-helper", description: "synthetic control helper", body: "# Synth\n", scope: "workspace" }, ws)

    const freeSel = selectDynamicHarnessSkills(ws, {
      workflowStage: "modeling",
      profile: "free",
      query: "请用 custom-synth-helper 做合成控制",
      product: null,
    })
    expect(freeSel.selectedSkills).toContain("custom-synth-helper")

    const managedSel = selectDynamicHarnessSkills(ws, {
      workflowStage: "modeling",
      profile: "managed",
      query: "请用 custom-synth-helper 做合成控制",
      product: null,
    })
    expect(managedSel.selectedSkills).not.toContain("custom-synth-helper")
    // Ensure paths.skills wasn't mutated
    expect(existsSync(path.join(paths.skills, "custom-synth-helper"))).toBe(false)
  })

  test("matchEnabledExtraSkills & selectDynamicHarnessSkills route enabled curated skills and respect workspace disable toggle", () => {
    const ws = makeWs(path.join(tmp, "ws-curated-route"))
    const matched = matchEnabledExtraSkills(ws, "free", "请帮我按审稿人标准挑刺并把 Stata .do 迁移成 Python")
    expect(matched).toContain("referee-audit")
    expect(matched).toContain("stata-to-python")

    const dyn = selectDynamicHarnessSkills(ws, {
      workflowStage: "modeling",
      profile: "free",
      query: "按审稿人意见挑刺",
      product: null,
    })
    expect(dyn.selectedSkills).toContain("referee-audit")

    // Disabling referee-audit in workspace immediately stops auto-routing
    toggleSkill("referee-audit", { enabled: false, scope: "workspace", workspaceId: "ws-curated-route" }, ws)
    expect(matchEnabledExtraSkills(ws, "free", "按审稿人意见挑刺")).not.toContain("referee-audit")
    expect(
      selectDynamicHarnessSkills(ws, { workflowStage: "modeling", profile: "free", query: "按审稿人意见挑刺", product: null }).selectedSkills,
    ).not.toContain("referee-audit")
  })

  test("renderConfig grants research write access to bound sourceDir while keeping inputs and repro read-only", () => {
    const realTmp = realpathSync(tmp)
    const ws = makeWs(path.join(realTmp, "ws3"))
    const boundDir = path.join(realTmp, "bound-project")
    mkdirSync(boundDir, { recursive: true })
    writeWorkspaceSourceDir(ws, boundDir)

    const toml = renderConfig(ws, "http://127.0.0.1:19999/v1")
    const researchSection = toml.slice(toml.indexOf("[permissions.research.filesystem]"), toml.indexOf("[permissions.repro]"))
    const reproSection = toml.slice(toml.indexOf("[permissions.repro.filesystem]"))

    expect(researchSection).toContain(`${JSON.stringify(boundDir)} = "write"`)
    expect(researchSection).toContain(`${JSON.stringify(ws.inputs)} = "read"`)
    expect(reproSection).toContain(`${JSON.stringify(boundDir)} = "read"`)
    expect(reproSection).not.toContain(`${JSON.stringify(boundDir)} = "write"`)
  })

  test("COMMAND_SKILLS (grill-me / learn) are excluded from auto routing and static mode, but materialize from paths.skills even on old snapshots", () => {
    const ws = makeWs(path.join(tmp, "ws-cmd-skills"))
    const prod = selectProductSkills(ws, { query: "grill-me learn 对齐方案 提炼技能", skillSelection: "static" }, null)
    expect(prod.selectedSkills).not.toContain("grill-me")
    expect(prod.selectedSkills).not.toContain("learn")

    const dynStatic = selectDynamicHarnessSkills(ws, {
      workflowStage: "modeling",
      profile: "free",
      query: "请用 grill-me 和 learn",
      skillSelection: "static",
      product: null,
    })
    expect(dynStatic.selectedSkills).not.toContain("grill-me")
    expect(dynStatic.selectedSkills).not.toContain("learn")

    const dynAuto = selectDynamicHarnessSkills(ws, {
      workflowStage: "modeling",
      profile: "managed",
      query: "grill-me learn",
      product: null,
    })
    expect(dynAuto.selectedSkills).not.toContain("grill-me")
    expect(dynAuto.selectedSkills).not.toContain("learn")

    // Simulate an older workspace harness-product snapshot that lacks grill-me
    const snapDir = path.join(ws.codexHome, "harness-product")
    mkdirSync(path.join(snapDir, "skills", "research-workflow"), { recursive: true })
    const fakeSnapshot = {
      directory: snapDir,
      digest: "0".repeat(64),
      files: {},
    } as any
    const mat = materializeProductSkills(ws, { profile: "managed", explicitSkillNames: ["grill-me"] }, fakeSnapshot)
    expect(mat.materializedSkills).toContain("grill-me")
    expect(existsSync(path.join(ws.codexHome, "skills", "grill-me", "SKILL.md"))).toBe(true)
    expect(existsSync(path.join(snapDir, "skills", "grill-me"))).toBe(false)
  })

  test("QUESTION_CARD_REQUEST_RE & GRILL_ME_TURN_INSTRUCTIONS enforce interactive request_user_input cards", () => {
    expect(QUESTION_CARD_REQUEST_RE.test("随便问我几个问题，给我选项，我想看看问题选项卡片")).toBe(true)
    expect(QUESTION_CARD_REQUEST_RE.test("给我几个选项选一下")).toBe(true)
    expect(QUESTION_CARD_REQUEST_RE.test("用卡片问我研究设定")).toBe(true)
    expect(QUESTION_CARD_REQUEST_RE.test("请用 did.xlsx 跑一下基准回归")).toBe(false)
    expect(GRILL_ME_TURN_INSTRUCTIONS).toContain("request_user_input")
    expect(GRILL_ME_TURN_INSTRUCTIONS).toContain("严禁")
  })

  test("research_learn rejects invalid/duplicate names, does not write on rejection, and saves global custom skill on approval", () => {
    const ws = makeWs(path.join(tmp, "ws-learn"))
    const worker = new (WorkspaceWorker as any)("00000000-0000-4000-8000-000000000001", "http://127.0.0.1:19999/v1", { learn: true })
    ;(worker as any).paths = ws
    const responses: any[] = []
    const fakeRpc = { respond: (_id: any, res: any) => responses.push(res), serverVersion: "test" }
    ;(worker as any).rpc = fakeRpc
    ;(worker as any).active.set("t-learn", "turn-1")

    const callLearn = (args: unknown) => {
      responses.length = 0
      ;(worker as any).onLearnTool({
        id: 1,
        method: "item/tool/call",
        params: { tool: "research_learn", threadId: "t-learn", turnId: "turn-1", arguments: args },
      })
    }

    // 1. Invalid name rejected
    callLearn({ name: "../evil", description: "bad", body: "# bad" })
    expect(responses.length).toBe(1)
    expect(responses[0].success).toBe(false)
    expect(JSON.parse(responses[0].contentItems[0].text).code).toBe("invalid_name")

    // 2. Duplicate builtin name rejected
    callLearn({ name: "did", description: "dup", body: "# dup" })
    expect(responses.length).toBe(1)
    expect(responses[0].success).toBe(false)
    expect(JSON.parse(responses[0].contentItems[0].text).code).toBe("skill_exists")

    // 3. Valid draft -> reject ("不保存") writes nothing
    const uniqueName = `test-learn-skill-${Date.now()}`
    const pendingList: any[] = []
    const origAdd = (worker as any).addInteraction.bind(worker)
    ;(worker as any).addInteraction = (_m: any, interaction: any, opts: any) => {
      pendingList.push({ interaction, opts })
    }
    callLearn({ name: uniqueName, description: "测试提炼技能", body: "# 测试正文\n\n步骤 1" })
    expect(pendingList.length).toBe(1)
    expect(pendingList[0].interaction.questions[0].header).toBe("保存为技能")
    const rejectedRes = pendingList[0].opts.finish({ approve_learn_skill: ["不保存"] })
    expect(JSON.parse(rejectedRes.contentItems[0].text).approved).toBe(false)
    expect(existsSync(path.join(paths.data, "custom-skills", uniqueName, "SKILL.md"))).toBe(false)

    // 4. Valid draft -> approve ("仅保存到当前项目") saves workspace custom skill
    const wsSkillName = `test-learn-ws-${Date.now()}`
    callLearn({ name: wsSkillName, description: "项目级技能", body: "# 项目正文\n\n步骤 1" })
    expect(pendingList.length).toBe(2)
    expect(pendingList[1].interaction.questions[0].options.map((o: any) => o.label)).toEqual([
      "保存为全局技能",
      "仅保存到当前项目",
      "不保存",
    ])
    const wsApproved = pendingList[1].opts.finish({ approve_learn_skill: ["仅保存到当前项目"] })
    expect(wsApproved.success).toBe(true)
    const wsParsed = JSON.parse(wsApproved.contentItems[0].text)
    expect(wsParsed.ok).toBe(true)
    expect(wsParsed.approved).toBe(true)
    expect(wsParsed.skill.scope).toBe("workspace")
    expect(existsSync(path.join(ws.root, "custom-skills", wsSkillName, "SKILL.md"))).toBe(true)
    expect(existsSync(path.join(paths.data, "custom-skills", wsSkillName, "SKILL.md"))).toBe(false)

    // 5. Valid draft -> approve ("保存为全局技能") saves global custom skill
    try {
      const approvedRes = pendingList[0].opts.finish({ approve_learn_skill: ["保存为全局技能"] })
      expect(approvedRes.success).toBe(true)
      const parsed = JSON.parse(approvedRes.contentItems[0].text)
      expect(parsed.ok).toBe(true)
      expect(parsed.approved).toBe(true)
      expect(parsed.skill.scope).toBe("global")
      expect(parsed.skill.name).toBe(uniqueName)
      expect(existsSync(path.join(paths.data, "custom-skills", uniqueName, "SKILL.md"))).toBe(true)
    } finally {
      ;(worker as any).addInteraction = origAdd
      try { deleteCustomSkill(uniqueName, "global", ws) } catch {}
    }
  })

  test("CodexRpc Seatbelt sandbox allows creating new files in sourceDir but blocks overwriting/deleting existing did.xlsx", async () => {
    const realTmp = realpathSync(tmp)
    const ws = makeWs(path.join(realTmp, "ws-seatbelt"))
    mkdirSync(ws.repro, { recursive: true })
    mkdirSync(ws.deliveries, { recursive: true })
    mkdirSync(ws.pydeps, { recursive: true })
    const boundDir = path.join(realTmp, "bound-seatbelt")
    mkdirSync(boundDir, { recursive: true })
    const didPath = path.join(boundDir, "did.xlsx")
    writeFileSync(didPath, "ORIGINAL-DID-BYTES")
    writeWorkspaceSourceDir(ws, boundDir)
    prepareCodexHome(ws, "http://127.0.0.1:19999/v1")

    const rpc = new CodexRpc({ KILLSTATA_ADAPTER_TOKEN: "test-token" }, ws.codexHome, ws.outputs)
    try {
      await rpc.init()
      const createRes = (await rpc.request(
        "command/exec",
        {
          command: ["sh", "-c", `echo 'print(1)' > '${path.join(boundDir, "new_script.py")}'`],
          cwd: boundDir,
          permissionProfile: "research",
          timeoutMs: 10000,
        },
        15000,
      )) as { exitCode: number }
      expect(createRes.exitCode).toBe(0)
      expect(existsSync(path.join(boundDir, "new_script.py"))).toBe(true)

      const overwriteRes = (await rpc.request(
        "command/exec",
        {
          command: ["sh", "-c", `echo 'TAMPERED' > '${didPath}'`],
          cwd: boundDir,
          permissionProfile: "research",
          timeoutMs: 10000,
        },
        15000,
      )) as { exitCode: number }
      expect(overwriteRes.exitCode).not.toBe(0)
      expect(readFileSync(didPath, "utf8")).toBe("ORIGINAL-DID-BYTES")

      const deleteRes = (await rpc.request(
        "command/exec",
        {
          command: ["sh", "-c", `rm '${didPath}'`],
          cwd: boundDir,
          permissionProfile: "research",
          timeoutMs: 10000,
        },
        15000,
      )) as { exitCode: number }
      expect(deleteRes.exitCode).not.toBe(0)
      expect(existsSync(didPath)).toBe(true)
      expect(readFileSync(didPath, "utf8")).toBe("ORIGINAL-DID-BYTES")

      // Step 2: AI creates ai_out.csv and records it in source-ai-generated.json;
      // meanwhile user drops raw2.csv mid-session.
      const aiOutPath = path.join(boundDir, "ai_out.csv")
      const createAiRes = (await rpc.request(
        "command/exec",
        {
          command: ["sh", "-c", `echo 'v1' > '${aiOutPath}'`],
          cwd: boundDir,
          permissionProfile: "research",
          timeoutMs: 10000,
        },
        15000,
      )) as { exitCode: number }
      expect(createAiRes.exitCode).toBe(0)
      recordSourceAiGenerated(ws, ["ai_out.csv"])

      const raw2Path = path.join(boundDir, "raw2.csv")
      writeFileSync(raw2Path, "USER-RAW2")
      refreshResearchConfigToml(ws, "http://127.0.0.1:19999/v1")

      // Step 3: WITHOUT restarting rpc, newly dropped raw2.csv is locked read-only,
      // while AI-generated ai_out.csv remains writable.
      const raw2Overwrite = (await rpc.request(
        "command/exec",
        {
          command: ["sh", "-c", `echo 'HACKED' > '${raw2Path}'`],
          cwd: boundDir,
          permissionProfile: "research",
          timeoutMs: 10000,
        },
        15000,
      )) as { exitCode: number }
      expect(raw2Overwrite.exitCode).not.toBe(0)
      expect(readFileSync(raw2Path, "utf8")).toBe("USER-RAW2")

      const aiOverwrite = (await rpc.request(
        "command/exec",
        {
          command: ["sh", "-c", `echo 'v2' > '${aiOutPath}'`],
          cwd: boundDir,
          permissionProfile: "research",
          timeoutMs: 10000,
        },
        15000,
      )) as { exitCode: number }
      expect(aiOverwrite.exitCode).toBe(0)
      expect(readFileSync(aiOutPath, "utf8").trim()).toBe("v2")
    } finally {
      await rpc.closeAndWait().catch(() => {})
    }
  }, 60000)

  test("parseSessionToolItemsByTurn accurately restores exec_command & dynamicToolCall in turn order", () => {
    const t1 = "01a243f0-5eef-7b60-8dcb-8f608cee6e8e"
    const jsonl = [
      JSON.stringify({ type: "event_msg", payload: { type: "task_started", turn_id: t1 } }),
      JSON.stringify({ type: "response_item", payload: { type: "function_call", id: "fc_1", name: "exec_command", call_id: "call_1", arguments: JSON.stringify({ cmd: "cat SKILL.md", workdir: "/tmp/out" }) } }),
      JSON.stringify({ type: "response_item", payload: { type: "function_call_output", call_id: "call_1", output: "Chunk ID: 1\nWall time: 0.2500 seconds\nProcess exited with code 0\nOutput:\nhello-skill" } }),
      JSON.stringify({ type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "我先看一下文件名。" }] } }),
      JSON.stringify({ type: "response_item", payload: { type: "function_call", id: "fc_2", name: "research_inspect", call_id: "call_2", arguments: JSON.stringify({ action: "files" }) } }),
      JSON.stringify({ type: "response_item", payload: { type: "function_call_output", call_id: "call_2", output: JSON.stringify({ schema: "killstata_inspect_files", sourceFiles: [{ name: "did.xlsx" }] }) } }),
      JSON.stringify({ type: "response_item", payload: { type: "function_call", id: "fc_3", name: "request_user_input", call_id: "call_3", arguments: "{}" } }),
    ].join("\n")

    const map = parseSessionToolItemsByTurn(jsonl)
    const buckets = map.get(t1)
    expect(buckets).toBeDefined()
    expect(buckets!.beforeMsg).toHaveLength(1)
    expect(buckets!.beforeMsg[0]![0]).toMatchObject({
      id: "call_1",
      type: "commandExecution",
      command: "cat SKILL.md",
      status: "completed",
      exitCode: 0,
      durationMs: 250,
      aggregatedOutput: "hello-skill",
    })
    expect(buckets!.afterLastMsg).toHaveLength(1)
    expect(buckets!.afterLastMsg[0]).toMatchObject({
      id: "call_2",
      type: "dynamicToolCall",
      tool: "research_inspect",
      arguments: { action: "files" },
      success: true,
    })
  })
})
