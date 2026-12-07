import { describe, expect, test } from "bun:test"
import path from "node:path"
import { evaluatePretoolCommand } from "../src/pretool-rule"

const HOOK = path.resolve(import.meta.dir, "../hooks/pretool-guard.ts")

describe("PreToolUse 前置阻断规则", () => {
  test("阻断 rm / del / Remove-Item 删文件命令（含绝对路径、子 shell 与 Windows 命令）", () => {
    expect(evaluatePretoolCommand("rm -rf outputs/old.py")).toMatch(/禁止.*rm/)
    expect(evaluatePretoolCommand("ls && rm analysis.py")).toMatch(/禁止.*rm/)
    expect(evaluatePretoolCommand("/bin/rm -f foo.json")).toMatch(/禁止.*rm/)
    expect(evaluatePretoolCommand("/usr/bin/rm foo.json")).toMatch(/禁止.*rm/)
    expect(evaluatePretoolCommand("(rm -f a.py)")).toMatch(/禁止.*rm/)
    expect(evaluatePretoolCommand("del /f /q outputs\\old.json")).toMatch(/禁止.*rm/)
    expect(evaluatePretoolCommand("Remove-Item -Force outputs\\old.json")).toMatch(/禁止.*rm/)
  })

  test("阻断 shell 内直接 pip / uv 安装或修改依赖", () => {
    expect(evaluatePretoolCommand("pip install linearmodels")).toMatch(/research_packages/)
    expect(evaluatePretoolCommand("pip3 uninstall statspai")).toMatch(/research_packages/)
    expect(evaluatePretoolCommand("python3 -m pip install statspai")).toMatch(/research_packages/)
    expect(evaluatePretoolCommand("python3.12 -m pip download scipy")).toMatch(/research_packages/)
    expect(evaluatePretoolCommand("uv pip install scipy")).toMatch(/research_packages/)
    expect(evaluatePretoolCommand("uv add statsmodels")).toMatch(/research_packages/)
  })

  test("阻断 inspect.getsource 翻查库源码（即使在 heredoc 或 python -c 内）", () => {
    expect(evaluatePretoolCommand('python3 -c "import inspect, statspai; print(inspect.getsource(statspai.did2s))"')).toMatch(/research_inspect/)
    expect(evaluatePretoolCommand("python3 - << 'EOF'\nimport inspect, pyfixest\nprint(inspect.getsource(pyfixest.feols))\nEOF")).toMatch(/research_inspect/)
  })

  test("绝不误杀多行 Python 脚本中的 rm / pip 变量名或只读 pip show/list", () => {
    // 金融实证极常见：rm = 市场超额收益 mkt - rf；外汇点子 pip = 0.0001
    const heredocPy = [
      "cat << 'EOF' > analysis.py",
      "import pandas as pd",
      "def calc_factors(df):",
      "    rm = df['mkt'] - df['rf']",
      "    pip = 0.0001",
      "    return rm * pip",
      "EOF",
      "python3 analysis.py",
    ].join("\n")
    expect(evaluatePretoolCommand(heredocPy)).toBeNull()

    const inlinePy = 'python3 -c "import pandas as pd\nrm = 1.5 - 0.2\npip = 0.0001\nprint(rm + pip)"'
    expect(evaluatePretoolCommand(inlinePy)).toBeNull()

    // 只读包查询放行
    expect(evaluatePretoolCommand("python3 -m pip show pyfixest")).toBeNull()
    expect(evaluatePretoolCommand("pip list")).toBeNull()
    expect(evaluatePretoolCommand("uv pip list")).toBeNull()

    // 常规研究脚本与只读命令
    expect(evaluatePretoolCommand("python3 analysis.py")).toBeNull()
    expect(evaluatePretoolCommand("ls -la ../inputs")).toBeNull()
    expect(evaluatePretoolCommand("cat report.md")).toBeNull()
    expect(evaluatePretoolCommand("echo 'transform_data' > out.txt")).toBeNull()
    expect(evaluatePretoolCommand("")).toBeNull()
    expect(evaluatePretoolCommand(undefined)).toBeNull()
  })

  test("Hook 进程 stdin→stdout 协议：违规输出 block JSON，合规静默退出 0", async () => {
    const runHook = async (payload: unknown) => {
      const p = Bun.spawn([process.execPath, HOOK], { stdin: "pipe", stdout: "pipe", stderr: "pipe" })
      p.stdin.write(JSON.stringify(payload))
      p.stdin.end()
      const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited])
      return { out: out.trim(), code }
    }
    const blocked = await runHook({ tool_name: "Bash", tool_input: { command: "rm -f main_result.json" } })
    expect(blocked.code).toBe(0)
    const parsed = JSON.parse(blocked.out)
    expect(parsed.hookSpecificOutput?.hookEventName).toBe("PreToolUse")
    expect(parsed.hookSpecificOutput?.permissionDecision).toBe("deny")
    expect(parsed.hookSpecificOutput?.permissionDecisionReason).toMatch(/rm/)

    const allowed = await runHook({ tool_name: "Bash", tool_input: { command: "python3 analysis.py" } })
    expect(allowed.code).toBe(0)
    expect(allowed.out).toBe("")
  })
})
