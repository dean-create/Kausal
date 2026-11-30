// 密钥扫描：字面匹配 DEEPSEEK_API_KEY（只在内存里取值，不打印）+ 常见密钥格式。
// 用法：bun evals/runner/scan.ts <目录...>；命中返回非 0，只打印文件路径与命中类别，不打印命中内容。
import { lstatSync, readdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"

const PATTERNS: [string, RegExp][] = [
  ["sk-密钥", /sk-[A-Za-z0-9_-]{20,}/],
  ["Bearer", /Bearer [A-Za-z0-9._-]{24,}/],
  ["JWT", /eyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{15,}/],
  ["AWS", /AKIA[0-9A-Z]{16}/],
  ["私钥头", /-----BEGIN [A-Z ]*PRIVATE KEY/],
]
export type Hit = { file: string; kind: string }
export function scanText(text: string, extraLiterals: string[] = []): string[] {
  const kinds: string[] = []
  for (const [k, re] of PATTERNS) if (re.test(text)) kinds.push(k)
  for (const lit of extraLiterals) if (lit && text.includes(lit)) kinds.push("字面密钥")
  return kinds
}
export function scanDir(dir: string, extraLiterals: string[] = [process.env.DEEPSEEK_API_KEY ?? ""]): Hit[] {
  const hits: Hit[] = []
  if (statSync(dir).isFile()) { for (const k of scanText(readFileSync(dir).toString("latin1"), extraLiterals)) hits.push({ file: dir, kind: k }); return hits }
  const walk = (d: string) => {
    for (const n of readdirSync(d)) {
      // 符号链接不跟随：模型可能在输出目录里建指向已删除数据目录的链接，悬空链接不能让整个批次崩溃，链接指向的内容也不属于这次结果。
      const p = path.join(d, n); const st = lstatSync(p)
      if (st.isSymbolicLink()) continue
      if (st.isDirectory()) { walk(p); continue }
      if (st.size > 50_000_000) continue
      const buf = readFileSync(p); const text = buf.toString("latin1")
      for (const k of scanText(text, extraLiterals)) hits.push({ file: p, kind: k })
    }
  }
  walk(dir)
  return hits
}
if (import.meta.main) {
  const dirs = process.argv.slice(2); let bad = 0
  for (const d of dirs) for (const h of scanDir(d)) { console.log(`命中 ${h.kind}：${h.file}`); bad++ }
  console.log(bad ? `${bad} 处命中` : "未发现密钥")
  process.exit(bad ? 1 : 0)
}
