// 导出界面里所有含中文的字符串（JSX 文本与字符串字面量），按文件分组写到 docs/ui-strings.md，供文案审计。
// 用法：bun scripts/ui-strings.ts [--check]    --check：只检查术语规则（apps/web/test/terms.test.ts 也用它），不写文件。
import { readdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"

const root = path.resolve(import.meta.dir, "..")
const src = path.join(root, "apps/web/src")
const CJK = /[一-鿿]/
const SKIP = new Set(["Gallery.tsx"]) // 画廊是开发工具，里面的文字是合成的样例

function walk(dir: string): string[] { return readdirSync(dir, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(path.join(dir, e.name)) : /\.(tsx?|css)$/.test(e.name) && !SKIP.has(e.name) ? [path.join(dir, e.name)] : []) }

/** 提取一个文件里的界面文字：引号字符串（含模板字符串里的文字段）和 JSX 标签之间的文本；注释不算。 */
export function extract(code: string): string[] {
  const noComments = code.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1")
  const out = new Set<string>()
  for (const m of noComments.matchAll(/"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'|`((?:[^`\\]|\\.)*)`/g)) { const s = (m[1] ?? m[2] ?? m[3] ?? "").replace(/\$\{[^}]*\}/g, "…").trim(); if (CJK.test(s)) out.add(s) }
  for (const m of noComments.matchAll(/>([^<>{}\n]*[一-鿿][^<>{}\n]*)</g)) out.add(m[1]!.trim())
  return [...out].sort()
}
export function collect(): Record<string, string[]> {
  const res: Record<string, string[]> = {}
  for (const f of walk(src)) { const s = extract(readFileSync(f, "utf8")); if (s.length) res[path.relative(src, f)] = s }
  return res
}

if (import.meta.main) {
  const all = collect(); let n = 0
  const md = ["# 界面字符串清单", "", "由 `bun scripts/ui-strings.ts` 生成，用于文案审计（术语、动词、语气统一）。术语规则在 `apps/web/test/terms.test.ts`。", ""]
  for (const [f, list] of Object.entries(all)) { md.push(`## ${f}（${list.length}）`, "", ...list.map((s) => `- ${s.replaceAll("\n", "⏎")}`), ""); n += list.length }
  if (!process.argv.includes("--check")) { writeFileSync(path.join(root, "docs/ui-strings.md"), md.join("\n")); console.log(`已写入 docs/ui-strings.md：${Object.keys(all).length} 个文件，${n} 条`) } else console.log(`${n} 条`)
}
