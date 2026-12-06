import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import ts from "typescript"

test("真实提交handler保留首尾空格/换行/长Unicode回答，空白校验仍独立", async () => {
  const text = readFileSync(path.resolve(import.meta.dir, "../src/components/Interaction.tsx"), "utf8"), source = ts.createSourceFile("Interaction.tsx", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let handler: ts.Expression | undefined
  const visit = (node: ts.Node) => { if (ts.isVariableDeclaration(node) && node.name.getText(source) === "submit") handler = node.initializer; ts.forEachChild(node, visit) }; visit(source)
  expect(handler).toBeDefined()
  const raw = " \t首行\n" + "长原文😀".repeat(1000) + "\r\n  ", sent: unknown[] = [], busy: boolean[] = [], errs: Array<string | null> = []
  const body = ts.transpileModule("return " + handler!.getText(source), { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText
  const submit = new Function("ready", "busy", "setBusy", "setSubmitError", "answer", "i", "values", body)(true, false, (value: boolean) => busy.push(value), (value: string | null) => errs.push(value), async (...args: unknown[]) => { sent.push(args); return { ok: true } }, { id: "interaction", questions: [{ id: "q" }] }, { q: raw })
  await submit()
  expect(sent).toEqual([["interaction", { kind: "answers", answers: { q: [raw] } }]]); expect(busy).toEqual([true, false]); expect(errs).toEqual([null]); expect(text).toContain("values[q.id]?.trim()")

  const errsFail: Array<string | null> = []
  const submitFail = new Function("ready", "busy", "setBusy", "setSubmitError", "answer", "i", "values", body)(true, false, () => {}, (value: string | null) => errsFail.push(value), async () => ({ ok: false, error: "回答或回答来源无效。" }), { id: "interaction", questions: [{ id: "q" }] }, { q: "ok" })
  await submitFail()
  expect(errsFail).toEqual([null, "回答或回答来源无效。"])
})
