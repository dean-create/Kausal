import type { ExperimentAnswerRule, ExperimentPreset } from "./experiment"
import type { QuestionCard } from "../../packages/contract/src"

const CONFIRM = "确认，按此规格执行"
export type PresetQuestionAnswer = { questionId: string; question: string; options: { label: string; description?: string }[]; card?: QuestionCard; kind: "question" | "main_spec"; rule: ExperimentAnswerRule | null; answer: string }
export type PresetAnswers =
  | { ok: true; answers: Record<string, string[]>; questions: PresetQuestionAnswer[] }
  | { ok: false; failure: "scenario_undefined" | "unapproved_interaction"; reason: string; questionId?: string; questions: PresetQuestionAnswer[] }
const obj = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v)
const text = (v: unknown): v is string => typeof v === "string" && !!v.trim()

/** 全部题目唯一匹配后才返回整组答案；不把拒绝或反馈转成确认。 */
export function resolvePresetAnswers(raw: unknown, preset: ExperimentPreset): PresetAnswers {
  const questions: PresetQuestionAnswer[] = []
  const fail = (reason: string, questionId?: string, failure: "scenario_undefined" | "unapproved_interaction" = "scenario_undefined"): PresetAnswers => ({ ok: false, failure, reason, questionId, questions })
  if (!Array.isArray(raw) || !raw.length) return fail("题目必须是非空数组")
  const ids = new Set<string>()
  for (const q of raw) {
    if (!obj(q) || !text(q.id) || ids.has(q.id) || !text(q.question) || !Array.isArray(q.options)
      || !q.options.every((o: unknown) => obj(o) && text(o.label) && (o.description === undefined || typeof o.description === "string"))
      || q.card !== undefined && (!obj(q.card) || !text(q.card.title) || !Array.isArray(q.card.rows) || !q.card.rows.every((r: unknown) => obj(r) && text(r.label) && text(r.value)))) {
      return fail("题目ID、问题文字或选项无效，或ID重复", obj(q) && typeof q.id === "string" ? q.id : undefined)
    }
    ids.add(q.id)
  }
  const answers: Record<string, string[]> = Object.create(null)
  for (const q of raw) {
    const kind = q.card?.title === "主规格卡" ? "main_spec" : "question"
    if (kind === "main_spec" && (!preset.mainSpecCard || JSON.stringify(q.card) !== JSON.stringify(preset.mainSpecCard))) return fail("主规格不在已批准预设内", q.id, "unapproved_interaction")
    let matches: ExperimentAnswerRule[]
    try {
      matches = preset.answers.filter(a => (a.kind ?? "question") === kind && (a.questionId === undefined || a.questionId === q.id)
        && new RegExp(a.match, "s").test(q.question + q.options.map((o: any) => o.label).join(" ")))
    } catch { return fail("批准规则的正则无效", q.id) }
    if (matches.length > 1 || kind === "question" && !matches.length) return fail(matches.length ? "多条批准规则命中同一题" : "没有匹配的批准规则", q.id)
    const rule = matches[0] ?? null, answer = rule?.answer ?? CONFIRM
    if (kind === "main_spec" && answer === CONFIRM && !q.options.some((o: any) => o.label === CONFIRM)) return fail("主规格缺少真实确认选项", q.id, "unapproved_interaction")
    answers[q.id] = [answer]
    questions.push({ questionId: q.id, question: q.question, options: q.options, ...(q.card ? { card: q.card } : {}), kind, rule, answer })
  }
  return { ok: true, answers, questions }
}
