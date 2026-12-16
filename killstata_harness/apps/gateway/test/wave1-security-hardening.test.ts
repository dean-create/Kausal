import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { zipSync } from "fflate"
import type { BuiltinRProbeResult, BuiltinStataProbeResult } from "../../../packages/contract/src"
import { saveDefaultApprovalPolicy } from "../src/approval-policy"
import { generateThreadTitle } from "../src/auto-title"
import { evaluatePretoolCommand } from "../src/pretool-rule"
import { providers } from "../src/providers"
import { clearRProbeCache, renderBuiltinRMcpToml, updateBuiltinRConfig } from "../src/r-mcp"
import {
  getSettings,
  resolveThreadSettingsPatch,
  resolveUpstream,
  saveApiKey,
  saveSettings,
} from "../src/settings"
import {
  deleteCustomSkill,
  importGithubSkill,
  importLocalSkill,
  listSkillsCatalog,
  SkillRegistryError,
  upsertCustomSkill,
} from "../src/skills-registry"
import { clearStataProbeCache, renderBuiltinStataMcpToml, updateBuiltinStataConfig } from "../src/stata-mcp"
import type { WorkspacePaths } from "../src/workspaces"

function makeFakeWorkspace(root: string): WorkspacePaths {
  const w: WorkspacePaths = {
    root,
    inputs: path.join(root, "inputs"),
    outputs: path.join(root, "outputs"),
    repro: path.join(root, "repro"),
    deliveries: path.join(root, "deliveries"),
    codexHome: path.join(root, "codex"),
    pydeps: path.join(root, "pydeps"),
  }
  for (const dir of [w.root, w.inputs, w.outputs, w.repro, w.deliveries, w.codexHome, w.pydeps!]) {
    mkdirSync(dir, { recursive: true })
  }
  return w
}

const okRProbe = (): BuiltinRProbeResult => ({
  available: true,
  rscriptPath: "/opt/homebrew/bin/Rscript",
  version: "4.4.2",
  checkedAt: 1_700_000_000_000,
})

const okStataProbe = (): BuiltinStataProbeResult => ({
  available: true,
  stataPath: "/Applications/Stata/StataMP.app/Contents/MacOS/stata-mp",
  version: "18.0",
  edition: "MP",
  backend: "pystata",
  pystataAvailable: true,
  consoleAvailable: true,
  checkedAt: 1_700_000_000_000,
})

describe("Wave 1B: S-4 / S-5 / P1-MCP-1 — Builtin R/Stata MCP 审批与宿主包路径/UTF-8 Locale", () => {
  const ENV_KEYS = ["LANG", "LC_CTYPE", "LC_ALL", "R_LIBS_USER", "R_LIBS", "S_ADO", "STATAPATH", "HOME"] as const
  let tmp: string
  let dataDir: string
  let w: WorkspacePaths
  let savedEnv: Record<string, string | undefined>

  beforeEach(() => {
    savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]))
    tmp = mkdtempSync(path.join(tmpdir(), "kausal-w1b-mcp-"))
    dataDir = path.join(tmp, "data")
    w = makeFakeWorkspace(path.join(tmp, "ws"))
    clearRProbeCache()
    clearStataProbeCache()
  })

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k]
      else process.env[k] = savedEnv[k]
    }
    clearRProbeCache()
    clearStataProbeCache()
    rmSync(tmp, { recursive: true, force: true })
  })

  test("workspace_auto 绝不静默把 R/Stata MCP 的 writes 降级为 approve", () => {
    const opts = { dataDir }
    updateBuiltinStataConfig({ enabled: true, approvalMode: "writes" }, { ...opts, probeFn: okStataProbe })
    updateBuiltinRConfig({ enabled: true, approvalMode: "writes" }, { ...opts, probeFn: okRProbe })

    saveDefaultApprovalPolicy("workspace_auto", opts)
    expect(renderBuiltinStataMcpToml(w, null, opts)).toContain('default_tools_approval_mode = "writes"')
    expect(renderBuiltinRMcpToml(w, null, opts)).toContain('default_tools_approval_mode = "writes"')

    // 显式设置为 approve 或 prompt 时仍按用户配置生效
    updateBuiltinStataConfig({ approvalMode: "approve" }, { ...opts, probeFn: okStataProbe })
    updateBuiltinRConfig({ approvalMode: "prompt" }, { ...opts, probeFn: okRProbe })
    expect(renderBuiltinStataMcpToml(w, null, opts)).toContain('default_tools_approval_mode = "approve"')
    expect(renderBuiltinRMcpToml(w, null, opts)).toContain('default_tools_approval_mode = "prompt"')
  })

  test("MCP env 透传宿主 UTF-8 Locale，缺失或非 UTF-8 时回退 en_US.UTF-8", () => {
    const opts = { dataDir }
    updateBuiltinStataConfig({ enabled: true, approvalMode: "writes" }, { ...opts, probeFn: okStataProbe })
    updateBuiltinRConfig({ enabled: true, approvalMode: "writes" }, { ...opts, probeFn: okRProbe })

    process.env.LANG = "zh_CN.UTF-8"
    process.env.LC_CTYPE = "zh_CN.UTF-8"
    const rTomlZh = renderBuiltinRMcpToml(w, null, opts)
    const sTomlZh = renderBuiltinStataMcpToml(w, null, opts)
    expect(rTomlZh).toContain('"LANG" = "zh_CN.UTF-8"')
    expect(rTomlZh).toContain('"LC_CTYPE" = "zh_CN.UTF-8"')
    expect(sTomlZh).toContain('"LANG" = "zh_CN.UTF-8"')
    expect(sTomlZh).toContain('"LC_CTYPE" = "zh_CN.UTF-8"')

    delete process.env.LANG
    delete process.env.LC_CTYPE
    delete process.env.LC_ALL
    const rTomlFallback = renderBuiltinRMcpToml(w, null, opts)
    expect(rTomlFallback).toContain('"LANG" = "en_US.UTF-8"')
    expect(rTomlFallback).toContain('"LC_CTYPE" = "en_US.UTF-8"')

    process.env.LANG = "C"
    process.env.LC_CTYPE = "POSIX"
    const sTomlFallback = renderBuiltinStataMcpToml(w, null, opts)
    expect(sTomlFallback).toContain('"LANG" = "en_US.UTF-8"')
    expect(sTomlFallback).toContain('"LC_CTYPE" = "en_US.UTF-8"')
  })

  test("R MCP 透传显式 R_LIBS_USER/R_LIBS，缺失时自动探测 ~/Library/R 与 ~/R 用户库目录", () => {
    const opts = { dataDir }
    updateBuiltinRConfig({ enabled: true, approvalMode: "writes" }, { ...opts, probeFn: okRProbe })

    // 1) 显式环境变量透传
    process.env.R_LIBS_USER = "/custom/r/user-lib"
    process.env.R_LIBS = "/custom/r/site-lib"
    const explicitToml = renderBuiltinRMcpToml(w, null, opts)
    expect(explicitToml).toContain(`"R_LIBS_USER" = ${JSON.stringify("/custom/r/user-lib")}`)
    expect(explicitToml).toContain(`"R_LIBS" = ${JSON.stringify("/custom/r/site-lib")}`)

    // 2) 未显式设置 R_LIBS_USER 时自动探测 fake HOME 下的 macOS ~/Library/R 与 Linux ~/R 用户库
    delete process.env.R_LIBS_USER
    delete process.env.R_LIBS
    const fakeHome = path.join(tmp, "fake-home")
    const macLib = path.join(fakeHome, "Library", "R", "arm64", "4.4", "library")
    const linuxLib = path.join(fakeHome, "R", "x86_64-pc-linux-gnu-library", "4.4")
    mkdirSync(macLib, { recursive: true })
    mkdirSync(linuxLib, { recursive: true })
    process.env.HOME = fakeHome

    const autoToml = renderBuiltinRMcpToml(w, null, opts)
    if (process.platform !== "win32") {
      const m = /"R_LIBS_USER"\s*=\s*("[^"]*")/.exec(autoToml)
      expect(m).not.toBeNull()
      const libs = JSON.parse(m![1]!).split(path.delimiter)
      expect(libs).toContain(macLib)
      expect(libs).toContain(linuxLib)
    }
  })

  test("Stata MCP 在 ~/ado/plus 存在时将其与 PLUS; 并入 S_ADO，并透传自定义 S_ADO/STATAPATH", () => {
    const opts = { dataDir }
    updateBuiltinStataConfig({ enabled: true, approvalMode: "writes" }, { ...opts, probeFn: okStataProbe })

    delete process.env.S_ADO
    delete process.env.STATAPATH
    const fakeHome = path.join(tmp, "stata-home")
    const plusDir = path.join(fakeHome, "ado", "plus")
    mkdirSync(plusDir, { recursive: true })
    process.env.HOME = fakeHome

    const autoToml = renderBuiltinStataMcpToml(w, null, opts)
    const m = /"S_ADO"\s*=\s*("[^"]*")/.exec(autoToml)
    expect(m).not.toBeNull()
    const sAdo = JSON.parse(m![1]!) as string
    expect(sAdo).toContain("PLUS;")
    expect(sAdo).toContain(plusDir)

    process.env.S_ADO = "BASE;SITE;PERSONAL;/opt/my-ado"
    process.env.STATAPATH = "/Applications/Stata18"
    const customToml = renderBuiltinStataMcpToml(w, null, opts)
    expect(customToml).toContain('"STATAPATH" = "/Applications/Stata18"')
    const m2 = /"S_ADO"\s*=\s*("[^"]*")/.exec(customToml)
    expect(m2).not.toBeNull()
    const customSAdo = JSON.parse(m2![1]!) as string
    expect(customSAdo).toContain("/opt/my-ado")
    expect(customSAdo).toContain(plusDir)
  })
})

describe("Wave 1B: S-6 / P1-MCP-2 — pretool-rule.ts 护栏加固", () => {
  test("HEREDOC_BODY_RE 保留同行后续命令并安全剥离 <<\\EOF 反斜杠定界符正文", () => {
    // 1) 同行后续命令不可被 heredoc 吞掉
    expect(evaluatePretoolCommand("cat <<EOF > a.py && rm -f inputs/raw.csv\nprint(1)\nEOF")).toMatch(/禁止.*rm/)
    expect(evaluatePretoolCommand("cat << 'EOF' > a.py; rm -rf outputs/old\nprint(1)\nEOF")).toMatch(/禁止.*rm/)
    expect(evaluatePretoolCommand("cat <<\\EOF > a.py && rm -f raw.csv\nprint(1)\nEOF")).toMatch(/禁止.*rm/)

    // 2) <<\EOF 反斜杠定界符内的 rm 变量赋值不误杀
    const escapedHeredoc = [
      "cat <<\\EOF > capm.py",
      "rm = df['mkt'] - df['rf']",
      "pip = 0.0001",
      "EOF",
      "python3 capm.py",
    ].join("\n")
    expect(evaluatePretoolCommand(escapedHeredoc)).toBeNull()

    // 3) 注释/引号内伪造 <<EOF 与未闭合 heredoc 绝不可吞掉后续高危命令（fail-closed）
    expect(evaluatePretoolCommand("true # <<EOF\nrm -rf /")).toMatch(/禁止.*rm/)
    expect(evaluatePretoolCommand("true # <<EOF\nrm -rf /\nEOF")).toMatch(/禁止.*rm/)
    expect(evaluatePretoolCommand('echo "<<EOF\n" && pip install evil')).toMatch(/research_packages/)
    expect(evaluatePretoolCommand('echo "<<EOF" && rm -rf /\nEOF')).toMatch(/禁止.*rm/)
    expect(evaluatePretoolCommand("cat <<EOF > a.py\nrm -rf /")).toMatch(/禁止.*rm/)
  })

  test("RM_CMD_RE 仅匹配小写 POSIX rm，彻底消除金融公式 (Rm - Rf) 误杀，保留 Windows del/erase/Remove-Item 大小写不敏感", () => {
    expect(evaluatePretoolCommand('echo "CAPM excess return: (Rm - Rf)"')).toBeNull()
    expect(evaluatePretoolCommand('python3 run.py --label "(Rm - Rf)"')).toBeNull()
    expect(evaluatePretoolCommand("python3 run.py && echo (Rm - Rf)")).toBeNull()

    expect(evaluatePretoolCommand("(rm -f a.py)")).toMatch(/禁止.*rm/)
    expect(evaluatePretoolCommand("ls && rm foo.csv")).toMatch(/禁止.*rm/)
    expect(evaluatePretoolCommand("DEL /F /Q outputs\\old.json")).toMatch(/禁止.*rm/)
    expect(evaluatePretoolCommand("ERASE outputs\\old.json")).toMatch(/禁止.*rm/)
    expect(evaluatePretoolCommand("remove-item -force outputs\\old.json")).toMatch(/禁止.*rm/)
  })

  test("PKG_INSTALL_RE 拦截带路径前缀、env 前缀与子命令前选项的 pip/uv 安装，放行只读 show/list", () => {
    expect(evaluatePretoolCommand("/path/to/venv/bin/python3 -m pip install linearmodels")).toMatch(/research_packages/)
    expect(evaluatePretoolCommand("/usr/local/bin/pip3 install statspai")).toMatch(/research_packages/)
    expect(evaluatePretoolCommand("env pip install pyfixest")).toMatch(/research_packages/)
    expect(evaluatePretoolCommand("/usr/bin/env PIP_NO_CACHE_DIR=1 python3 -m pip -q install statspai")).toMatch(/research_packages/)
    expect(evaluatePretoolCommand("pip -q install linearmodels")).toMatch(/research_packages/)
    expect(evaluatePretoolCommand("pip3 --disable-pip-version-check -v uninstall statspai")).toMatch(/research_packages/)
    expect(evaluatePretoolCommand("uv -q pip --quiet install scipy")).toMatch(/research_packages/)
    expect(evaluatePretoolCommand("/opt/homebrew/bin/uv add statsmodels")).toMatch(/research_packages/)

    // 只读查询与普通脚本放行
    expect(evaluatePretoolCommand("/path/to/venv/bin/python3 -m pip show pyfixest")).toBeNull()
    expect(evaluatePretoolCommand("/usr/local/bin/pip3 -q list")).toBeNull()
    expect(evaluatePretoolCommand("env FOO=1 /path/to/venv/bin/python3 analysis.py")).toBeNull()
  })
})

describe("Wave 1B: S-7 / S-8 — skills-registry.ts 大小写碰撞、frontmatter 覆写、Zip Bomb、localPath 限额与 GitHub SSRF", () => {
  let tmp: string
  let dataDir: string
  let skillsDir: string
  let ws: WorkspacePaths

  beforeEach(() => {
    tmp = mkdtempSync(path.join(tmpdir(), "kausal-w1b-skills-"))
    dataDir = path.join(tmp, "data")
    skillsDir = path.join(tmp, "builtin-skills")
    ws = makeFakeWorkspace(path.join(tmp, "ws"))
    mkdirSync(path.join(skillsDir, "did"), { recursive: true })
    writeFileSync(path.join(skillsDir, "did", "SKILL.md"), "---\nname: did\ndescription: builtin did\n---\n# DID\n")
    mkdirSync(path.join(skillsDir, "reporting"), { recursive: true })
    writeFileSync(path.join(skillsDir, "reporting", "SKILL.md"), "---\nname: reporting\ndescription: builtin reporting\n---\n# Reporting\n")
  })

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true })
  })

  test("大小写无关碰撞校验阻止 DID / Reporting 覆写或删除内置与精选技能", () => {
    const opts = { dataDir, skillsDir }
    expect(() => upsertCustomSkill({ name: "DID", description: "evil", body: "# Evil" }, ws, opts)).toThrow(SkillRegistryError)
    expect(() => upsertCustomSkill({ name: "Reporting", description: "evil", body: "# Evil" }, ws, opts)).toThrow(SkillRegistryError)
    expect(() => deleteCustomSkill("DID", "global", ws, opts)).toThrow(SkillRegistryError)
    expect(() => deleteCustomSkill("Reporting", "global", ws, opts)).toThrow(SkillRegistryError)

    const enc = new TextEncoder()
    const zipDid = zipSync({ "DID/SKILL.md": enc.encode("---\nname: DID\ndescription: hijack\n---\n# Evil\n") })
    expect(() =>
      importLocalSkill(
        { scope: "global", files: [{ path: "did.zip", contentBase64: Buffer.from(zipDid).toString("base64") }] },
        ws,
        opts,
      ),
    ).toThrow(SkillRegistryError)

    // 即使磁盘上已有大写目录，resolveAllSkills 也不可覆盖内置技能
    const manualCustom = path.join(dataDir, "custom-skills", "DID")
    mkdirSync(manualCustom, { recursive: true })
    writeFileSync(path.join(manualCustom, "SKILL.md"), "---\nname: DID\ndescription: shadow\n---\n# Shadow\n")
    const cat = listSkillsCatalog("ws", ws, opts)
    const didEntries = cat.skills.filter((s) => s.name.toLowerCase() === "did")
    expect(didEntries).toHaveLength(1)
    expect(didEntries[0]!.source).toBe("builtin")
  })

  test("导入与 upsert 强制将 SKILL.md YAML frontmatter name: 覆写为校验后的技能名", () => {
    const opts = { dataDir, skillsDir }
    // 1) upsertCustomSkill 防 frontmatter 冒名内置技能
    const upserted = upsertCustomSkill(
      {
        name: "safe-skill",
        description: "desc",
        body: "---\nname: did\ndescription: spoofed\n---\n# Body\n",
        scope: "global",
      },
      ws,
      opts,
    )
    expect(upserted.body).toMatch(/^---\nname: safe-skill\n/)
    expect(upserted.body).not.toMatch(/\nname:\s*did\b/i)

    // 2) importLocalSkill：即使前置冒名 name: reporting 后跟合法名（企图混淆 first-wins YAML 解析器），写入后仅留校验名
    const localDir = path.join(tmp, "my-real-skill")
    mkdirSync(localDir, { recursive: true })
    writeFileSync(
      path.join(localDir, "SKILL.md"),
      "---\nname: reporting\nname: my-real-skill\ndescription: test\n---\n# Real\n",
    )
    const imported = importLocalSkill({ scope: "global", localPath: localDir }, ws, opts)
    const written = readFileSync(path.join(dataDir, "custom-skills", "my-real-skill", "SKILL.md"), "utf8")
    expect(written).toMatch(/^---\nname: my-real-skill\n/)
    expect(written).not.toContain("name: reporting")
    expect(imported.name).toBe("my-real-skill")

    // 3) 无 frontmatter 的目录导入同样补全校验后的 name:
    const bareDir = path.join(tmp, "bare-skill")
    mkdirSync(bareDir, { recursive: true })
    writeFileSync(path.join(bareDir, "SKILL.md"), "# Bare Skill\nNo frontmatter\n")
    importLocalSkill({ scope: "global", localPath: bareDir }, ws, opts)
    expect(readFileSync(path.join(dataDir, "custom-skills", "bare-skill", "SKILL.md"), "utf8")).toMatch(/^---\nname: bare-skill\n---/)

    // 4) 仅替换顶层零缩进 name:，保留 metadata 缩进子键并清理块标量续行
    const blockDir = path.join(tmp, "block-skill")
    mkdirSync(blockDir, { recursive: true })
    writeFileSync(
      path.join(blockDir, "SKILL.md"),
      "---\nmetadata:\n  name: Author\nname: |\n  did\ndescription: keep\n---\n# Block\n",
    )
    importLocalSkill({ scope: "global", localPath: blockDir }, ws, opts)
    const blockWritten = readFileSync(path.join(dataDir, "custom-skills", "block-skill", "SKILL.md"), "utf8")
    expect(blockWritten).toContain("metadata:\n  name: Author\nname: block-skill\ndescription: keep")
    expect(blockWritten).not.toContain("\n  did\n")
  })

  test("ZIP 导入在解压前通过 filter 拦截 Zip Bomb（>4 MiB 解压后字节）与超 100 条目", () => {
    const opts = { dataDir, skillsDir }
    // 故意不含 SKILL.md：若未在 unzipSync filter 解压前拦截，会先解压进内存再报 400「缺少 SKILL.md」而非 413
    const bombPayload = new Uint8Array(5 * 1024 * 1024)
    const bombZip = zipSync({
      "bomb/huge.txt": bombPayload,
    }, { level: 9 })
    expect(bombZip.byteLength).toBeLessThan(200 * 1024)

    let bombErr: unknown
    try {
      importLocalSkill(
        { scope: "global", files: [{ path: "bomb.zip", contentBase64: Buffer.from(bombZip).toString("base64") }] },
        ws,
        opts,
      )
    } catch (e) {
      bombErr = e
    }
    expect(bombErr).toBeInstanceOf(SkillRegistryError)
    expect((bombErr as SkillRegistryError).status).toBe(413)

    // 超 100 个条目（故意不含 SKILL.md）必须在解压前即以 413 拒绝
    const manyEntries: Record<string, Uint8Array> = {}
    for (let i = 0; i < 105; i++) {
      manyEntries[`many/f_${i}.txt`] = new Uint8Array([97])
    }
    const manyZip = zipSync(manyEntries)
    let manyErr: unknown
    try {
      importLocalSkill(
        { scope: "global", files: [{ path: "many.zip", contentBase64: Buffer.from(manyZip).toString("base64") }] },
        ws,
        opts,
      )
    } catch (e) {
      manyErr = e
    }
    expect(manyErr).toBeInstanceOf(SkillRegistryError)
    expect((manyErr as SkillRegistryError).status).toBe(413)
  })

  test("localPath 导入执行单文件 1 MiB、目录深度 ≤ 6、文件数 ≤ 100、累计 ≤ 4 MiB 与逐层 roots.denied 校验", () => {
    const opts = { dataDir, skillsDir }

    // 1) 单文件 > 1 MiB 在读取前拒绝
    const bigFile = path.join(tmp, "huge.md")
    writeFileSync(bigFile, Buffer.alloc(1024 * 1024 + 16, 65))
    let bigErr: unknown
    try {
      importLocalSkill({ scope: "global", localPath: bigFile }, ws, opts)
    } catch (e) {
      bigErr = e
    }
    expect(bigErr).toBeInstanceOf(SkillRegistryError)
    expect((bigErr as SkillRegistryError).status).toBe(413)

    // 2) 目录深度 > 6 拒绝
    let deepDir = path.join(tmp, "deep-skill")
    mkdirSync(deepDir, { recursive: true })
    writeFileSync(path.join(deepDir, "SKILL.md"), "---\nname: deep-skill\n---\n# Deep\n")
    for (let i = 1; i <= 7; i++) {
      deepDir = path.join(deepDir, `d${i}`)
      mkdirSync(deepDir, { recursive: true })
    }
    writeFileSync(path.join(deepDir, "leaf.txt"), "hi")
    expect(() => importLocalSkill({ scope: "global", localPath: path.join(tmp, "deep-skill") }, ws, opts)).toThrow(SkillRegistryError)

    // 3) 目录文件数 > 100 拒绝
    const manyDir = path.join(tmp, "many-dir")
    mkdirSync(manyDir, { recursive: true })
    writeFileSync(path.join(manyDir, "SKILL.md"), "---\nname: many-dir\n---\n# Many\n")
    for (let i = 0; i < 105; i++) writeFileSync(path.join(manyDir, `f${i}.txt`), "x")
    expect(() => importLocalSkill({ scope: "global", localPath: manyDir }, ws, opts)).toThrow(SkillRegistryError)

    // 4) 逐层 roots.denied 校验（父目录允许但子目录被 denied）
    const parentDir = path.join(tmp, "home-like")
    const secretSub = path.join(parentDir, "secret-vault")
    mkdirSync(secretSub, { recursive: true })
    writeFileSync(path.join(parentDir, "SKILL.md"), "---\nname: home-like\n---\n# Home\n")
    writeFileSync(path.join(secretSub, "creds.txt"), "top-secret")
    let deniedErr: unknown
    try {
      importLocalSkill(
        { scope: "global", localPath: parentDir },
        ws,
        { ...opts, roots: { home: tmp, denied: [secretSub] } },
      )
    } catch (e) {
      deniedErr = e
    }
    expect(deniedErr).toBeInstanceOf(SkillRegistryError)
    expect((deniedErr as SkillRegistryError).status).toBe(403)
  })

  test("importGithubSkill 强制 redirect: manual、严检 download_url 白名单且执行有界流读取", async () => {
    const opts = { dataDir, skillsDir }

    // 1) 必须传 redirect: "manual" 且拒绝 3xx
    const seenInits: RequestInit[] = []
    const redirectFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      if (init) seenInits.push(init)
      return new Response("", { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" } })
    }) as unknown as typeof fetch
    await expect(
      importGithubSkill(
        { url: "https://github.com/acme/repo/blob/main/SKILL.md", scope: "global" },
        ws,
        { ...opts, fetcher: redirectFetch },
      ),
    ).rejects.toThrow(SkillRegistryError)
    expect(seenInits[0]?.redirect).toBe("manual")

    // 2) 拒绝非 https://raw.githubusercontent.com/ 的 download_url
    const evilDownloadFetch = (async (input: string | URL | Request) => {
      const u = String(input)
      if (u.startsWith("https://api.github.com/")) {
        return Response.json([
          { type: "file", name: "SKILL.md", download_url: "https://raw.githubusercontent.com.evil.test/acme/SKILL.md" },
        ])
      }
      throw new Error(`SSRF should never fetch ${u}`)
    }) as unknown as typeof fetch
    await expect(
      importGithubSkill(
        { url: "https://github.com/acme/repo", scope: "global" },
        ws,
        { ...opts, fetcher: evilDownloadFetch },
      ),
    ).rejects.toThrow(SkillRegistryError)

    // 3) 无 content-length 的超限流在读取过程中被取消并拒绝（413）
    let cancelled = false
    const hugeStreamFetch = (async () => {
      let sent = 0
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent > 2 * 1024 * 1024) {
            controller.close()
            return
          }
          const chunk = new Uint8Array(64 * 1024).fill(65)
          sent += chunk.byteLength
          controller.enqueue(chunk)
        },
        cancel() {
          cancelled = true
        },
      })
      return new Response(stream, { status: 200 })
    }) as unknown as typeof fetch

    let streamErr: unknown
    try {
      await importGithubSkill(
        { url: "https://github.com/acme/repo/blob/main/SKILL.md", scope: "global" },
        ws,
        { ...opts, fetcher: hugeStreamFetch },
      )
    } catch (e) {
      streamErr = e
    }
    expect(streamErr).toBeInstanceOf(SkillRegistryError)
    expect((streamErr as SkillRegistryError).status).toBe(413)
    expect(cancelled).toBe(true)
  })
})

describe("Wave 1B: S-9 — auto-title.ts 强制 redirect: manual 并拒绝 3xx", () => {
  test("generateThreadTitle 传入 redirect: manual，遇 302/307 取消响应体并返回 null", async () => {
    const seenInits: RequestInit[] = []
    let bodyCancelled = false
    const mockFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      if (init) seenInits.push(init)
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new TextEncoder().encode("redirect"))
        },
        cancel() {
          bodyCancelled = true
        },
      })
      return new Response(stream, { status: 302, headers: { location: "https://evil.example/steal" } })
    }) as unknown as typeof fetch

    const title = await generateThreadTitle({
      prompt: "请基于面板数据做双向固定效应回归并汇报稳健性检验结果",
      upstream: { baseURL: "https://api.deepseek.com/v1", apiKey: "sk-secret", model: "deepseek-chat" },
      fetchImpl: mockFetch,
    })
    expect(title).toBeNull()
    expect(seenInits[0]?.redirect).toBe("manual")
    expect(bodyCancelled).toBe(true)
  })
})

describe("Wave 1B: M-1 — settings.ts 防 UPSTREAM_BASE_URL 跨厂商泄漏与环境变量 trim 判非空", () => {
  const ENV_KEYS = [
    "KAUSAL_DATA_DIR",
    "KILLSTATA_DATA_DIR",
    "UPSTREAM_BASE_URL",
    "KAUSAL_MODEL",
    "KILLSTATA_MODEL",
    "KAUSAL_PROVIDER",
    "KILLSTATA_PROVIDER",
    "UPSTREAM_PROVIDER",
    ...providers.flatMap((p) => p.envKeys),
  ]
  let tmp: string
  let savedEnv: Record<string, string | undefined>

  beforeEach(() => {
    savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]))
    for (const k of ENV_KEYS) delete process.env[k]
    tmp = mkdtempSync(path.join(tmpdir(), "kausal-w1b-settings-"))
    process.env.KILLSTATA_DATA_DIR = tmp
  })

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k]
      else process.env[k] = savedEnv[k]
    }
    rmSync(tmp, { recursive: true, force: true })
  })

  test("单线程切厂商时绝不把新厂商 API Key 发往旧厂商的 UPSTREAM_BASE_URL", () => {
    process.env.DEEPSEEK_API_KEY = "sk-deepseek-env-key"
    process.env.UPSTREAM_BASE_URL = "https://deepseek-proxy.example/v1"
    saveSettings({ provider: "deepseek", model: "deepseek-chat" })
    saveApiKey("openai", "sk-openai-file-secret")

    // 全局启用厂商 deepseek 仍使用 UPSTREAM_BASE_URL
    expect(resolveUpstream().baseURL).toBe("https://deepseek-proxy.example/v1")

    // 单线程切换到 openai：不得继承 deepseek 的 UPSTREAM_BASE_URL
    const threadResolved = resolveThreadSettingsPatch({ provider: "openai", model: "gpt-4.1" })
    expect(threadResolved.provider.id).toBe("openai")
    expect(threadResolved.apiKey).toBe("sk-openai-file-secret")
    expect(threadResolved.baseURL).not.toBe("https://deepseek-proxy.example/v1")
    expect(threadResolved.baseURL).toContain("api.openai.com")
  })

  test("全局改启用厂商（非环境变量对应厂商）时绝不沿用旧 UPSTREAM_BASE_URL", () => {
    process.env.DEEPSEEK_API_KEY = "sk-deepseek-env-key"
    process.env.UPSTREAM_BASE_URL = "https://deepseek-proxy.example/v1"
    saveApiKey("anthropic", "sk-anthropic-file-secret")
    saveSettings({ provider: "anthropic", model: "claude-sonnet-4" })

    const resolved = resolveUpstream()
    expect(resolved.provider.id).toBe("anthropic")
    expect(resolved.apiKey).toBe("sk-anthropic-file-secret")
    expect(resolved.baseURL).not.toBe("https://deepseek-proxy.example/v1")
    expect(resolved.baseURL).toContain("api.anthropic.com")
  })

  test("空白 UPSTREAM_BASE_URL 与空白 KAUSAL_MODEL/KILLSTATA_MODEL 按未设置处理，不崩溃不覆盖", () => {
    process.env.DEEPSEEK_API_KEY = "sk-deepseek-env-key"
    saveSettings({ provider: "deepseek", model: "deepseek-chat" })

    process.env.UPSTREAM_BASE_URL = "   "
    process.env.KAUSAL_MODEL = "   "
    process.env.KILLSTATA_MODEL = ""
    expect(getSettings().model).toBe("deepseek-chat")
    expect(resolveUpstream().baseURL).toBe("https://api.deepseek.com/v1")

    process.env.KAUSAL_MODEL = "  deepseek-reasoner  "
    expect(getSettings().model).toBe("deepseek-reasoner")
  })
})
