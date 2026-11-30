import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import ts from "typescript"

test("真实提交handler保留首尾空格/换行/长Unicode回答，空白校验仍独立", async () => {
  const text = readFileSync(path.resolve(import.meta.dir, "../src/components/Interaction.tsx"), "utf8"), source = ts.createSourceFile("Interaction.tsx", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let handler: ts.Expression | undefined
  const visit = (node: ts.Node) => { if (ts.isVariableDeclaration(node) && node.name.getText(source) === "submit") handler = node.initializer; ts.forEachChild(node, visit) }; visit(source)
  expect(handler).toBeDefined()
  const raw = " \t首行\n" + "长原文😀".repeat(1000) + "\r\n  ", sent: unknown[] = [], busy: boolean[] = []
  const body = ts.transpileModule("return " + handler!.getText(source), { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText
  const submit = new Function("ready", "busy", "setBusy", "answer", "i", "values", body)(true, false, (value: boolean) => busy.push(value), async (...args: unknown[]) => { sent.push(args) }, { id: "interaction", questions: [{ id: "q" }] }, { q: raw })
  await submit()
  expect(sent).toEqual([["interaction", { kind: "answers", answers: { q: [raw] } }]]); expect(busy).toEqual([true, false]); expect(text).toContain("values[q.id]?.trim()")
})
