import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { zipSync } from "fflate"
import {
  deleteCustomSkill,
  getSkillDetail,
  importGithubSkill,
  importLocalSkill,
  isSkillEnabledForContext,
  listSkillsCatalog,
  parseGithubSkillUrl,
  setSyncExternalDirs,
  SkillRegistryError,
  toggleSkill,
  upsertCustomSkill,
} from "../src/skills-registry"
import type { WorkspacePaths } from "../src/workspaces"

function makeFakeWorkspace(root: string): WorkspacePaths {
  mkdirSync(root, { recursive: true })
  return {
    root,
    inputs: path.join(root, "inputs"),
    outputs: path.join(root, "outputs"),
    repro: path.join(root, "repro"),
    deliveries: path.join(root, "deliveries"),
    codexHome: path.join(root, "codex"),
    pydeps: path.join(root, "pydeps"),
  }
}

describe("skills-registry", () => {
  let tmp: string
  let dataDir: string
  let skillsDir: string
  let ws: WorkspacePaths
  let prevExtHome: string | undefined

  beforeEach(() => {
    tmp = mkdtempSync(path.join(tmpdir(), "kausal-skills-test-"))
    dataDir = path.join(tmp, "data")
    skillsDir = path.join(tmp, "builtin-skills")
    ws = makeFakeWorkspace(path.join(tmp, "ws1"))
    mkdirSync(path.join(skillsDir, "research-workflow"), { recursive: true })
    writeFileSync(path.join(skillsDir, "research-workflow", "SKILL.md"), "---\nname: research-workflow\ndescription: core workflow\n---\n# Research Workflow\n")
    mkdirSync(path.join(skillsDir, "econ-writing"), { recursive: true })
    writeFileSync(path.join(skillsDir, "econ-writing", "SKILL.md"), "---\nname: econ-writing\ndescription: econ paper writing\n---\n# Econ Writing\n")
    prevExtHome = process.env.KAUSAL_EXTERNAL_SKILLS_HOME
  })

  afterEach(() => {
    if (prevExtHome === undefined) delete process.env.KAUSAL_EXTERNAL_SKILLS_HOME
    else process.env.KAUSAL_EXTERNAL_SKILLS_HOME = prevExtHome
    rmSync(tmp, { recursive: true, force: true })
  })

  test("classifies builtin vs curated and supports global + workspace toggles including research-workflow", () => {
    const opts = { dataDir, skillsDir }
    const cat = listSkillsCatalog("ws1", ws, opts)
    expect(cat.syncExternalDirs).toBe(false)
    const rw = cat.skills.find((s) => s.name === "research-workflow")!
    const ew = cat.skills.find((s) => s.name === "econ-writing")!
    expect(rw.source).toBe("builtin")
    expect(rw.managedCompatible).toBe(true)
    expect(ew.source).toBe("curated")
    expect(ew.originRepo).toBe("kausal-curated/econ-writing")
    expect(ew.managedCompatible).toBe(true)

    // Toggle research-workflow off globally, then override on in workspace, then reset to null
    toggleSkill("research-workflow", { enabled: false, scope: "global" }, ws, opts)
    expect(isSkillEnabledForContext("research-workflow", ws, "free", opts)).toBe(false)
    toggleSkill("research-workflow", { enabled: true, scope: "workspace" }, ws, opts)
    expect(isSkillEnabledForContext("research-workflow", ws, "free", opts)).toBe(true)
    toggleSkill("research-workflow", { enabled: null, scope: "workspace" }, ws, opts)
    expect(isSkillEnabledForContext("research-workflow", ws, "free", opts)).toBe(false)
  })

  test("custom skill CRUD rejects builtin collision, excludes managed profile, and trashes on delete", () => {
    const opts = { dataDir, skillsDir }
    expect(() => upsertCustomSkill({ name: "research-workflow", description: "bad", body: "x" }, ws, opts)).toThrow(SkillRegistryError)
    expect(() => upsertCustomSkill({ name: "../evil", description: "bad", body: "x" }, ws, opts)).toThrow(SkillRegistryError)

    const created = upsertCustomSkill({ name: "my-custom", description: "custom desc", body: "# My Custom\nBody", scope: "global" }, ws, opts)
    expect(created.source).toBe("custom")
    expect(created.managedCompatible).toBe(false)
    expect(isSkillEnabledForContext("my-custom", ws, "free", opts)).toBe(true)
    expect(isSkillEnabledForContext("my-custom", ws, "managed", opts)).toBe(false)

    const detail = getSkillDetail("my-custom", ws, opts)
    expect(detail.files).toContain("SKILL.md")

    const { trashedPath } = deleteCustomSkill("my-custom", "global", ws, opts)
    expect(existsSync(trashedPath)).toBe(true)
    expect(trashedPath).toContain(path.join(dataDir, "trash"))
    expect(listSkillsCatalog("ws1", ws, opts).skills.some((s) => s.name === "my-custom")).toBe(false)
  })

  test("importLocalSkill supports zip (rejecting zip-slip) and localPath (rejecting symlinks)", () => {
    const opts = { dataDir, skillsDir }
    const enc = new TextEncoder()
    const goodZip = zipSync({ "zip-skill/SKILL.md": enc.encode("---\nname: zip-skill\ndescription: from zip\n---\n# Zip\n") })
    const imported = importLocalSkill(
      { scope: "global", files: [{ path: "bundle.zip", contentBase64: Buffer.from(goodZip).toString("base64") }] },
      ws,
      opts,
    )
    expect(imported.name).toBe("zip-skill")
    expect(imported.source).toBe("custom")

    // Zip-slip rejection
    const badZip = zipSync({ "../escape/SKILL.md": enc.encode("# Bad") })
    expect(() =>
      importLocalSkill(
        { scope: "global", files: [{ path: "evil.zip", contentBase64: Buffer.from(badZip).toString("base64") }] },
        ws,
        opts,
      ),
    ).toThrow(SkillRegistryError)

    // Symlink rejection for localPath
    const realDir = path.join(tmp, "real-skill")
    mkdirSync(realDir, { recursive: true })
    writeFileSync(path.join(realDir, "SKILL.md"), "---\nname: real-skill\ndescription: real\n---\n# Real\n")
    const linkDir = path.join(tmp, "link-skill")
    symlinkSync(realDir, linkDir)
    expect(() => importLocalSkill({ scope: "global", localPath: linkDir }, ws, opts)).toThrow(SkillRegistryError)
  })

  test("importGithubSkill parses URLs and imports raw/blob skill with originUrl", async () => {
    const opts = { dataDir, skillsDir }
    const parsed = parseGithubSkillUrl("https://github.com/acme/econ-skills/blob/main/skills/my-gh/SKILL.md")
    expect(parsed.kind).toBe("raw")
    const mockFetch = (async () =>
      new Response("---\nname: gh-skill\ndescription: from github\n---\n# GH Skill\n", { status: 200 })) as unknown as typeof fetch
    const imported = await importGithubSkill(
      { url: "https://github.com/acme/econ-skills/blob/main/skills/gh-skill/SKILL.md", scope: "global" },
      ws,
      { ...opts, fetcher: mockFetch },
    )
    expect(imported.name).toBe("gh-skill")
    expect(imported.source).toBe("github")
    expect(imported.originUrl).toBe("https://github.com/acme/econ-skills/blob/main/skills/gh-skill/SKILL.md")
    expect(imported.managedCompatible).toBe(false)
  })

  test("opt-in external skills sync only scans when syncExternalDirs is true", () => {
    const opts = { dataDir, skillsDir }
    const extHome = path.join(tmp, "ext-home")
    process.env.KAUSAL_EXTERNAL_SKILLS_HOME = extHome
    mkdirSync(path.join(extHome, ".claude", "skills", "ext-claude"), { recursive: true })
    writeFileSync(path.join(extHome, ".claude", "skills", "ext-claude", "SKILL.md"), "---\nname: ext-claude\ndescription: claude skill\n---\n# Claude\n")
    mkdirSync(path.join(extHome, ".codex", "skills", "ext-codex"), { recursive: true })
    writeFileSync(path.join(extHome, ".codex", "skills", "ext-codex", "SKILL.md"), "---\nname: ext-codex\ndescription: codex skill\n---\n# Codex\n")

    // Default off
    expect(listSkillsCatalog("ws1", ws, opts).skills.some((s) => s.name === "ext-claude")).toBe(false)

    // Turn on
    setSyncExternalDirs(true, opts)
    const cat = listSkillsCatalog("ws1", ws, opts)
    const c = cat.skills.find((s) => s.name === "ext-claude")!
    const x = cat.skills.find((s) => s.name === "ext-codex")!
    expect(c.source).toBe("claude")
    expect(c.editable).toBe(false)
    expect(c.managedCompatible).toBe(false)
    expect(x.source).toBe("codex")
    expect(x.deletable).toBe(false)
  })

  test("merges extraSkillsDir into builtin/curated catalog and protects grill-me/learn from overwrite or delete", () => {
    const extraSkillsDir = path.join(tmp, "extra-skills")
    mkdirSync(path.join(extraSkillsDir, "grill-me"), { recursive: true })
    writeFileSync(path.join(extraSkillsDir, "grill-me", "SKILL.md"), "---\nname: grill-me\ndescription: interactive grill\n---\n# Grill Me\n")
    mkdirSync(path.join(extraSkillsDir, "learn"), { recursive: true })
    writeFileSync(path.join(extraSkillsDir, "learn", "SKILL.md"), "---\nname: learn\ndescription: extract learning\n---\n# Learn\n")
    mkdirSync(path.join(extraSkillsDir, "referee-audit"), { recursive: true })
    writeFileSync(path.join(extraSkillsDir, "referee-audit", "SKILL.md"), "---\nname: referee-audit\ndescription: referee audit\n---\n# Referee Audit\n")

    const opts = { dataDir, skillsDir, extraSkillsDir }
    const cat = listSkillsCatalog("ws1", ws, opts)
    const grill = cat.skills.find((s) => s.name === "grill-me")!
    const learn = cat.skills.find((s) => s.name === "learn")!
    const ref = cat.skills.find((s) => s.name === "referee-audit")!
    expect(grill.source).toBe("builtin")
    expect(grill.managedCompatible).toBe(true)
    expect(learn.source).toBe("builtin")
    expect(learn.managedCompatible).toBe(true)
    expect(ref.source).toBe("curated")
    expect(ref.originRepo).toBe("kausal-curated/referee-audit")
    expect(ref.managedCompatible).toBe(true)

    expect(() => upsertCustomSkill({ name: "grill-me", description: "bad", body: "x" }, ws, opts)).toThrow(SkillRegistryError)
    expect(() => upsertCustomSkill({ name: "learn", description: "bad", body: "x" }, ws, opts)).toThrow(SkillRegistryError)
    expect(() => deleteCustomSkill("grill-me", "global", ws, opts)).toThrow(SkillRegistryError)
    expect(() => deleteCustomSkill("learn", "global", ws, opts)).toThrow(SkillRegistryError)
  })

  test("optimistic locking: expectedRevision enforces 409 revision_conflict on toggle and upsert", () => {
    const opts = { dataDir, skillsDir }
    const cat0 = listSkillsCatalog("ws1", ws, opts)
    expect(cat0.revision).toBe(0)

    toggleSkill("research-workflow", { enabled: false, scope: "global", expectedRevision: 0 }, ws, opts)
    const cat1 = listSkillsCatalog("ws1", ws, opts)
    expect(cat1.revision).toBe(1)

    let conflict: SkillRegistryError | null = null
    try {
      toggleSkill("research-workflow", { enabled: true, scope: "global", expectedRevision: 0 }, ws, opts)
    } catch (e) {
      conflict = e as SkillRegistryError
    }
    expect(conflict).toBeInstanceOf(SkillRegistryError)
    expect(conflict?.status).toBe(409)
    expect(conflict?.code).toBe("revision_conflict")
    expect(conflict?.currentRevision).toBe(1)

    upsertCustomSkill({ name: "rev-skill", description: "d", body: "# Rev", scope: "global", expectedRevision: 1 }, ws, opts)
    expect(listSkillsCatalog("ws1", ws, opts).revision).toBe(2)

    let upsertConflict: SkillRegistryError | null = null
    try {
      upsertCustomSkill({ name: "rev-skill", description: "d2", body: "# Stale", scope: "global", expectedRevision: 1 }, ws, opts)
    } catch (e) {
      upsertConflict = e as SkillRegistryError
    }
    expect(upsertConflict?.status).toBe(409)
    expect(upsertConflict?.code).toBe("revision_conflict")
    expect(upsertConflict?.currentRevision).toBe(2)

    // Omitting expectedRevision stays backwards-compatible
    upsertCustomSkill({ name: "rev-skill", description: "d3", body: "# Compat", scope: "global" }, ws, opts)
    expect(listSkillsCatalog("ws1", ws, opts).revision).toBe(3)
  })
})
