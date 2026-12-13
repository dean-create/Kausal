import { Download, Upload, X } from "lucide-react"
import { useEffect, useId, useRef, useState } from "react"
import { useModalFocus } from "../focus"

export const MAX_RECIPE_BYTES = 128 * 1024

export type RecipeSlotMapping = {
  y: string
  d: string
  x: string
  id: string
  time: string
}

export type RecipeCapsuleData = {
  schema: "kausal_recipe_capsule"
  version: 1
  title: string
  createdAt?: string
  methodKind?: string
  library?: string
  journalPreset?: string
  steps: string[]
  diagnostics?: string[]
  robustnessChecks?: string[]
  slots?: Partial<RecipeSlotMapping>
}

export type RecipeCapsuleModalProps = {
  open: boolean
  mode: "export" | "import"
  deliveryId?: string
  defaultTitle?: string
  availableColumns?: string[]
  initialRecipe?: RecipeCapsuleData | null
  onExport?: (title: string) => Promise<void>
  onApply: (recipe: RecipeCapsuleData, mapping: RecipeSlotMapping) => Promise<string>
  onFillPrompt: (prompt: string) => void
  onClose: () => void
}

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"])

const SLOT_FIELDS: Array<{ key: keyof RecipeSlotMapping; label: string; required?: boolean; placeholder: string }> = [
  { key: "y", label: "因变量 Y", required: true, placeholder: "例如 ln_gdp" },
  { key: "d", label: "核心解释变量 D", required: true, placeholder: "例如 treat_post" },
  { key: "x", label: "控制变量 X", placeholder: "可选，多列用逗号分隔" },
  { key: "id", label: "个体变量 id", placeholder: "可选，例如 firm_id" },
  { key: "time", label: "时间变量 time", placeholder: "可选，例如 year" },
]

const EMPTY_MAPPING: RecipeSlotMapping = { y: "", d: "", x: "", id: "", time: "" }

function hasUnsafeKey(value: unknown, depth = 0): boolean {
  if (depth > 16) return true
  if (value === null || typeof value !== "object") return false
  if (Array.isArray(value)) return value.some((item) => hasUnsafeKey(item, depth + 1))
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_KEYS.has(key)) return true
    if (hasUnsafeKey((value as Record<string, unknown>)[key], depth + 1)) return true
  }
  return false
}

function readStringList(value: unknown, limit = 50): string[] | null {
  if (!Array.isArray(value) || value.length > limit) return null
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== "string") return null
    const trimmed = item.trim()
    if (trimmed) out.push(trimmed.slice(0, 300))
  }
  return out
}

function readOptionalText(value: unknown, maxLen = 120): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed ? trimmed.slice(0, maxLen) : undefined
}

/** 校验上传的 .kausal-recipe.json 文本（上限 128 KiB、schema/version 与原型污染拦截）。 */
export function parseRecipeFileText(
  raw: string,
  byteLength?: number,
): { ok: true; recipe: RecipeCapsuleData } | { ok: false; message: string } {
  const actualBytes = byteLength ?? new TextEncoder().encode(raw).byteLength
  if (actualBytes > MAX_RECIPE_BYTES) {
    return { ok: false, message: "配方文件超过 128 KiB 上限，无法导入。" }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { ok: false, message: "配方文件不是有效的 JSON 格式。" }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || hasUnsafeKey(parsed)) {
    return { ok: false, message: "配方文件结构无效。" }
  }
  const rec = parsed as Record<string, unknown>
  if (rec.schema !== "kausal_recipe_capsule" || rec.version !== 1) {
    return { ok: false, message: "不支持的配方格式或版本。" }
  }
  const title = readOptionalText(rec.title, 160)
  if (!title) return { ok: false, message: "配方缺少标题。" }
  const steps = readStringList(rec.steps, 24)
  if (!steps) return { ok: false, message: "配方步骤格式无效。" }

  const diagnostics = rec.diagnostics === undefined ? [] : readStringList(rec.diagnostics, 24)
  if (!diagnostics) return { ok: false, message: "配方检验项格式无效。" }
  const robustnessChecks = rec.robustnessChecks === undefined ? [] : readStringList(rec.robustnessChecks, 24)
  if (!robustnessChecks) return { ok: false, message: "配方稳健性项格式无效。" }

  const rawSlots = rec.slots && typeof rec.slots === "object" && !Array.isArray(rec.slots)
    ? (rec.slots as Record<string, unknown>)
    : {}
  const slots: RecipeSlotMapping = {
    y: readOptionalText(rawSlots.y, 160) ?? "",
    d: readOptionalText(rawSlots.d, 160) ?? "",
    x: readOptionalText(rawSlots.x, 300) ?? "",
    id: readOptionalText(rawSlots.id, 160) ?? "",
    time: readOptionalText(rawSlots.time, 160) ?? "",
  }

  return {
    ok: true,
    recipe: {
      schema: "kausal_recipe_capsule",
      version: 1,
      title,
      createdAt: readOptionalText(rec.createdAt, 64) ?? "",
      methodKind: readOptionalText(rec.methodKind, 80) ?? "",
      library: readOptionalText(rec.library, 80) ?? "",
      journalPreset: readOptionalText(rec.journalPreset, 64) ?? "",
      steps,
      diagnostics,
      robustnessChecks,
      slots,
    },
  }
}

function RecipeCapsuleDialog({
  mode,
  defaultTitle,
  availableColumns,
  initialRecipe = null,
  onExport,
  onApply,
  onFillPrompt,
  onClose,
}: Omit<RecipeCapsuleModalProps, "open">) {
  const [title, setTitle] = useState(initialRecipe?.title ?? defaultTitle ?? "")
  const [recipe, setRecipe] = useState<RecipeCapsuleData | null>(initialRecipe)
  const [mapping, setMapping] = useState<RecipeSlotMapping>(EMPTY_MAPPING)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const box = useRef<HTMLDivElement>(null)
  const titleInput = useRef<HTMLInputElement>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const datalistId = useId()
  const titleId = useId()
  const heading = mode === "export" ? "导出研究配方" : "导入研究配方"

  useModalFocus(box, onClose)

  useEffect(() => {
    if (mode === "export") titleInput.current?.focus()
  }, [mode])

  const handleFileChange = async (file: File | undefined) => {
    if (!file) return
    setError(null)
    if (file.size > MAX_RECIPE_BYTES) {
      setRecipe(null)
      setError("配方文件超过 128 KiB 上限，无法导入。")
      return
    }
    try {
      const text = await file.text()
      const res = parseRecipeFileText(text, Math.max(file.size, new TextEncoder().encode(text).byteLength))
      if (!res.ok) {
        setRecipe(null)
        setError(res.message)
        return
      }
      setRecipe(res.recipe)
      setMapping(EMPTY_MAPPING)
    } catch {
      setRecipe(null)
      setError("读取配方文件失败。")
    }
  }

  const handleExport = async () => {
    const trimmed = title.trim()
    if (!trimmed || !onExport) return
    setBusy(true)
    setError(null)
    try {
      await onExport(trimmed)
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const handleApply = async () => {
    if (!recipe) return
    const trimmed: RecipeSlotMapping = {
      y: mapping.y.trim(),
      d: mapping.d.trim(),
      x: mapping.x.trim(),
      id: mapping.id.trim(),
      time: mapping.time.trim(),
    }
    if (!trimmed.y || !trimmed.d) {
      setError("请填写因变量 Y 与核心解释变量 D。")
      return
    }
    setBusy(true)
    setError(null)
    try {
      const prompt = await onApply(recipe, trimmed)
      onFillPrompt(prompt)
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const hasColumns = (availableColumns?.length ?? 0) > 0

  return (
    <div className="fixed inset-0 z-50 grid place-items-center p-4" role="dialog" aria-modal="true" aria-label={heading}>
      <button type="button" aria-label="关闭对话框" tabIndex={-1} className="absolute inset-0 bg-black/40" onClick={onClose} />
      <div
        ref={box}
        className="rise thin-scroll relative max-h-[90vh] w-full max-w-md overflow-y-auto rounded-2xl border border-line bg-bg p-5 shadow-pop"
      >
        <header className="flex items-center justify-between gap-2">
          <h2 className="text-base font-semibold text-ink">{heading}</h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭配方弹窗"
            className="rounded-lg p-1 text-mute hover:bg-hover hover:text-ink"
          >
            <X className="size-4" aria-hidden="true" />
          </button>
        </header>

        {mode === "export" ? (
          <form
            onSubmit={(e) => {
              e.preventDefault()
              void handleExport()
            }}
            className="mt-3 space-y-3"
          >
            <p className="text-xs text-mute">导出的研究配方不含原始数据与本机路径。</p>
            <label htmlFor={titleId} className="block text-[13px] font-medium text-soft">
              配方标题
              <input
                id={titleId}
                ref={titleInput}
                type="text"
                value={title}
                onChange={(e) => {
                  setTitle(e.target.value)
                  setError(null)
                }}
                placeholder="例如 双向固定效应 DID 基准流程"
                maxLength={160}
                className="mt-1.5 w-full rounded-xl border border-line bg-card px-3 py-2 text-sm text-ink focus:border-accent"
              />
            </label>
            {error ? <p role="alert" className="text-xs text-danger">{error}</p> : null}
            <div className="flex justify-end gap-2 pt-1">
              <button type="button" onClick={onClose} className="rounded-xl border border-line bg-card px-3.5 py-1.5 text-sm text-soft hover:bg-hover hover:text-ink">
                取消
              </button>
              <button
                type="submit"
                disabled={busy || !title.trim() || !onExport}
                className="inline-flex items-center gap-1.5 rounded-xl bg-accent px-3.5 py-1.5 text-sm font-medium text-accent-ink hover:opacity-95 disabled:opacity-50"
              >
                <Download className="size-3.5" aria-hidden="true" />
                {busy ? "导出中…" : "下载配方文件"}
              </button>
            </div>
          </form>
        ) : (
          <form
            onSubmit={(e) => {
              e.preventDefault()
              void handleApply()
            }}
            className="mt-3 space-y-3"
          >
            <div>
              <input
                ref={fileInput}
                type="file"
                aria-label="上传配方文件"
                accept=".kausal-recipe.json,.json,application/json"
                onChange={(e) => {
                  void handleFileChange(e.target.files?.[0])
                  e.target.value = ""
                }}
                className="sr-only"
              />
              <button
                type="button"
                onClick={() => fileInput.current?.click()}
                className="inline-flex w-full items-center justify-center gap-2 rounded-xl border border-dashed border-line-strong bg-sunk px-3 py-2.5 text-[13px] font-medium text-ink hover:bg-hover"
              >
                <Upload className="size-4 text-soft" aria-hidden="true" />
                {recipe ? "重新选择 .kausal-recipe.json" : "选择 .kausal-recipe.json"}
              </button>
            </div>

            {recipe ? (
              <div className="space-y-3">
                <div className="space-y-1.5 rounded-xl border border-line bg-sunk p-3 text-xs">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-semibold text-ink">{recipe.title}</span>
                    {recipe.methodKind ? <span className="rounded bg-accent-soft px-1.5 py-0.5 text-[11px] text-accent">{recipe.methodKind}</span> : null}
                    {recipe.library ? <span className="rounded bg-card px-1.5 py-0.5 font-mono text-[11px] text-soft">{recipe.library}</span> : null}
                  </div>
                  {recipe.steps.length > 0 ? (
                    <ol className="list-decimal space-y-0.5 pl-4 text-soft">
                      {recipe.steps.map((step, idx) => (
                        <li key={idx} className="[overflow-wrap:anywhere]">{step}</li>
                      ))}
                    </ol>
                  ) : null}
                  {recipe.diagnostics?.length ? (
                    <div className="flex flex-wrap gap-1 pt-1">
                      {recipe.diagnostics.map((diag, idx) => (
                        <span key={idx} className="rounded-full border border-line bg-card px-2 py-0.5 text-[11px] text-soft">
                          {diag}
                        </span>
                      ))}
                    </div>
                  ) : null}
                </div>

                <div className="space-y-2">
                  {SLOT_FIELDS.map((field) => {
                    const hint = recipe.slots?.[field.key]
                    return (
                      <label key={field.key} className="block text-xs font-medium text-soft">
                        <span>
                          {field.label}
                          {field.required ? <span className="ml-0.5 text-danger">*</span> : null}
                        </span>
                        <input
                          type="text"
                          value={mapping[field.key]}
                          list={hasColumns ? datalistId : undefined}
                          placeholder={hint || field.placeholder}
                          maxLength={200}
                          onChange={(e) => {
                            const val = e.target.value
                            setMapping((prev) => ({ ...prev, [field.key]: val }))
                            setError(null)
                          }}
                          className="mt-1 w-full rounded-xl border border-line bg-card px-3 py-1.5 font-mono text-[13px] text-ink placeholder:font-sans placeholder:text-mute focus:border-accent"
                        />
                      </label>
                    )
                  })}
                  {hasColumns ? (
                    <datalist id={datalistId}>
                      {availableColumns!.map((col) => (
                        <option key={col} value={col} />
                      ))}
                    </datalist>
                  ) : null}
                </div>
              </div>
            ) : null}

            {error ? <p role="alert" className="text-xs text-danger">{error}</p> : null}

            <div className="flex justify-end gap-2 pt-1">
              <button type="button" onClick={onClose} className="rounded-xl border border-line bg-card px-3.5 py-1.5 text-sm text-soft hover:bg-hover hover:text-ink">
                取消
              </button>
              <button
                type="submit"
                disabled={busy || !recipe || !mapping.y.trim() || !mapping.d.trim()}
                className="rounded-xl bg-accent px-3.5 py-1.5 text-sm font-medium text-accent-ink hover:opacity-95 disabled:opacity-50"
              >
                {busy ? "生成中…" : "填入研究草稿"}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  )
}

/** 零私有数据研究配方的导出与导入映射弹窗。 */
export function RecipeCapsuleModal(props: RecipeCapsuleModalProps) {
  if (!props.open) return null
  return <RecipeCapsuleDialog {...props} />
}
