import { mkdirSync } from "node:fs"
import path from "node:path"
import type { Delivery } from "../../../../packages/contract/src"
import type { ExecutionStep } from "../../../../packages/contract/src/execution-plan"
import type { MethodDraftPreview, MethodDraftRequest, MethodDraftScaffoldResult, MethodPackageDraft, MethodParameter, MethodScaffoldRequest } from "../../../../packages/contract/src/method-package"
import { safeRmSync } from "../lib/file-safety"
import { readCompletedManagedRun } from "../managed-run"
import type { WorkspacePaths } from "../workspaces"
import { boundDraftBytes, cleanColumnNames, directories, exactPath, extractDependencies, json, optional, pyDict, pyLiteral, recheck, stable, stableDelivery, truncate, utf8, workspace, write } from "./fs-helpers"
import { FILE_BYTES, MAX_ITEMS, MethodPackageError, type Workspace, canonical, document, fieldsWithOptional, guard, need, object, uuid } from "./shared"
import { privateLiteral, sanitizeDraftText } from "./win-path-redact"

export function scaffoldMethodDraftWith(deps: { parseMethodDraft: (raw: Buffer) => MethodPackageDraft; previewMethodDraft: (w: Workspace, request: MethodDraftRequest) => MethodDraftPreview }, w: WorkspacePaths, request: MethodScaffoldRequest): MethodDraftScaffoldResult {
  const { parseMethodDraft, previewMethodDraft } = deps
  return guard(() => {
    fieldsWithOptional(request, ["deliveryId"], ["includeCleaning", "includeMultiColumnSpecs"]); need(uuid(request.deliveryId))
    if (request.includeCleaning !== undefined) need(typeof request.includeCleaning === "boolean")
    if (request.includeMultiColumnSpecs !== undefined) need(typeof request.includeMultiColumnSpecs === "boolean")
    const includeCleaning = Boolean(request.includeCleaning)
    const includeMultiColumnSpecs = Boolean(request.includeMultiColumnSpecs)
    need(w.deliveries === path.join(w.root, "deliveries") && w.repro === path.join(w.root, "repro"))
    const scope = workspace(w), deliveryFile = path.join(w.deliveries, request.deliveryId + ".json"), manifestFile = path.join(w.deliveries, request.deliveryId, "manifest.json")
    need(optional(deliveryFile), "method_missing")
    const deliveryRaw = stableDelivery(deliveryFile, manifestFile, 4 * 1024 * 1024)
    const delivery = json(deliveryRaw.raw) as Delivery
    need(object(delivery) && delivery.id === request.deliveryId && uuid(delivery.threadId))
    need(delivery.ledger?.estimation === true, "method_not_applicable")

    const redactIds = [scope.id, delivery.threadId, delivery.id]
    const cleanTitle = truncate(sanitizeDraftText(delivery.title || "研究方法草稿", redactIds).trim(), 120).trim() || "研究方法草稿"
    const cleanSummary = truncate(sanitizeDraftText(delivery.summary || "由已交付估计研究自动生成的方法包草稿。", redactIds).trim(), 2000).trim() || "由已交付估计研究自动生成的方法包草稿。"
    const limitations = [
      "由已交付研究自动生成草稿；包内自检未运行，尚未独立核验。",
      "启用不授予执行权限，复用前须人工审查输入契约、代码与适用范围。",
    ]

    let name = `${cleanTitle}（草稿）`
    let description = cleanSummary
    let tags: string[] = ["scaffold"]
    let inputDescription = "面板或截面实证数据表（DataFrame），须包含契约所列必需列。"
    let requiredColumns: string[] = []
    let uniqueKeys: string[][] = []
    let parameters: Record<string, MethodParameter> = {}
    let resultAdapter: MethodPackageDraft["resultAdapter"] = { kind: "killstata_result_v2", path: null }
    let validatorRef: MethodPackageDraft["validatorRef"] = null
    let dependencies: Record<string, string> = {}
    let applicability = "由历史交付规格推导；仅作结构化复用起点，使用前须人工确认识别假设与样本口径。"
    const assetTexts: Record<string, string> = {}
    let managedExecSteps: ExecutionStep[] = []

    if (delivery.ledger?.managed?.runId) {
      const runId = delivery.ledger.managed.runId
      need(uuid(runId), "method_not_applicable")
      redactIds.push(runId)
      let receipt: ReturnType<typeof readCompletedManagedRun>
      try { receipt = readCompletedManagedRun(w, runId) } catch { receipt = null }
      need(receipt && receipt.spec.execution, "method_not_applicable")
      const spec = receipt.spec, execPlan = spec.execution!
      managedExecSteps = Array.isArray(execPlan.steps) ? execPlan.steps : []
      const model = execPlan.model
      const stepCols: string[] = []
      const mergeKeyCandidates: string[][] = []
      for (const step of execPlan.steps ?? []) {
        if (step.kind === "merge") {
          stepCols.push(...step.leftOn, ...step.rightOn)
          if (step.leftOn.length) mergeKeyCandidates.push(step.leftOn)
        } else if (step.kind === "filter") {
          for (const pred of step.predicates) stepCols.push(pred.column)
        } else if (step.kind === "winsor") {
          stepCols.push(...step.columns, ...step.by)
        } else if (step.kind === "unit") {
          stepCols.push(step.column)
        }
      }
      if (model.engine !== "killstata.ar_f@1" && model.weights?.column) stepCols.push(model.weights.column)
      requiredColumns = cleanColumnNames([
        spec.dependent,
        ...spec.explanatory,
        ...spec.controls,
        ...spec.fixedEffects,
        ...spec.clusterBy,
        ...(model.engine === "killstata.ar_f@1" ? [model.instrument] : []),
        ...stepCols,
      ])
      if (!requiredColumns.length) requiredColumns = ["y", "x"]
      const colSet = new Set(requiredColumns), seenKeys = new Set<string>()
      for (const tuple of mergeKeyCandidates) {
        const cleaned = cleanColumnNames(tuple)
        if (cleaned.length && cleaned.every(c => colSet.has(c))) {
          const sig = canonical(cleaned)
          if (!seenKeys.has(sig)) { seenKeys.add(sig); uniqueKeys.push(cleaned) }
        }
      }

      if (model.engine === "killstata.ar_f@1") {
        tags = ["managed", "ar-f", "iv"]
        resultAdapter = { kind: "json", path: null }
        validatorRef = { id: "ar-f-synthetic", version: "1" }
        const arFControl = cleanColumnNames(spec.controls)[0] ?? null
        parameters = {
          alpha: { type: "number", required: false, default: 0.05, enum: [0.05], minimum: 0.001, maximum: 0.5 },
          control: { type: "column", required: arFControl !== null, default: arFControl, enum: null, minimum: null, maximum: null },
          dependent: { type: "column", required: true, default: cleanColumnNames([spec.dependent])[0] ?? null, enum: null, minimum: null, maximum: null },
          endogenous: { type: "column", required: true, default: cleanColumnNames(spec.explanatory)[0] ?? null, enum: null, minimum: null, maximum: null },
          homoskedastic: { type: "boolean", required: false, default: true, enum: [true], minimum: null, maximum: null },
          instrument: { type: "column", required: true, default: cleanColumnNames([model.instrument])[0] ?? null, enum: null, minimum: null, maximum: null },
          intercept: { type: "boolean", required: false, default: true, enum: [true], minimum: null, maximum: null },
          missing: { type: "string", required: false, default: "error", enum: ["error"], minimum: null, maximum: null },
        }
        dependencies = extractDependencies(receipt.observations?.environment ?? delivery.environment)
        applicability = sanitizeDraftText(`受管弱工具变量 AR-F 置信集估计；识别口径：${spec.identification || "工具变量"}。`, redactIds)
        assetTexts["method.py"] = [
          '"""Scaffolded AR-F estimator stub (candidate only; not independently verified)."""',
          "import numpy as np",
          "",
          "def run(frame, parameters):",
          '    """Placeholder AR-F entry point matching killstata.ar_f@1 parameter contract."""',
          "    cols = [parameters['dependent'], parameters['endogenous'], parameters['instrument']]",
          "    if parameters.get('control'):",
          "        cols.append(parameters['control'])",
          "    sub = frame[cols].dropna()",
          "    return {",
          "        'schema': 'killstata_ar_f_result',",
          "        'version': 1,",
          "        'nobs': int(len(sub)),",
          "        'alpha': float(parameters.get('alpha', 0.05)),",
          "        'dfn': 1,",
          "        'dfd': max(int(len(sub)) - 3, 1),",
          "        'confidenceSet': {'intervals': []},",
          "    }",
          "",
        ].join("\n")
        const depCol = (parameters.dependent!.default as string | null) ?? "y"
        const endogCol = (parameters.endogenous!.default as string | null) ?? "x"
        const instCol = (parameters.instrument!.default as string | null) ?? "z"
        const controlCol = parameters.control!.default as string | null
        const exampleCols: string[] = [`${JSON.stringify(depCol)}: y`, `${JSON.stringify(endogCol)}: x`, `${JSON.stringify(instCol)}: z`]
        if (controlCol && ![depCol, endogCol, instCol].includes(controlCol)) exampleCols.push(`${JSON.stringify(controlCol)}: c`)
        assetTexts["example.py"] = [
          '"""Synthetic example for scaffolded AR-F draft (no private data)."""',
          "import numpy as np",
          "import pandas as pd",
          "from method import run",
          "",
          "rng = np.random.default_rng(0)",
          "n = 60",
          "z = rng.normal(size=n)",
          "c = rng.normal(size=n)",
          "x = 0.8 * z + 0.3 * c + rng.normal(size=n)",
          "y = 1.5 * x + 0.4 * c + rng.normal(size=n)",
          "df = pd.DataFrame({",
          ...exampleCols.map(line => `    ${line},`),
          "})",
          "params = {",
          `    'dependent': ${pyLiteral(depCol)},`,
          `    'endogenous': ${pyLiteral(endogCol)},`,
          `    'instrument': ${pyLiteral(instCol)},`,
          `    'control': ${pyLiteral(controlCol)},`,
          "    'alpha': 0.05, 'intercept': True, 'homoskedastic': True, 'missing': 'error',",
          "}",
          "print(run(df, params))",
          "",
        ].join("\n")
      } else {
        const kindTag = truncate(sanitizeDraftText((delivery.ledger.method?.kind ?? "").trim() || "panel_fe", redactIds).trim(), 32).trim() || "panel_fe"
        tags = [...new Set(["managed", "feols", kindTag])]
        const defaultDep = cleanColumnNames([spec.dependent])[0] ?? requiredColumns[0]!
        const defaultTreat = cleanColumnNames(spec.explanatory)[0] ?? requiredColumns[1] ?? defaultDep
        const defaultVcov = sanitizeDraftText(model.vcov || "iid", redactIds)
        parameters = {
          dependent: { type: "column", required: true, default: defaultDep, enum: null, minimum: null, maximum: null },
          treatment: { type: "column", required: true, default: defaultTreat, enum: null, minimum: null, maximum: null },
          vcov: { type: "string", required: false, default: defaultVcov, enum: null, minimum: null, maximum: null },
        }
        dependencies = extractDependencies({ ...(object(receipt.resultRecord?.environment) ? receipt.resultRecord.environment : {}), ...(object(delivery.environment) ? delivery.environment : {}) })
        applicability = sanitizeDraftText(`受管固定效应估计（${spec.identification || "主规格"}）；推断口径：${spec.inference || "按主规格"}。`, redactIds)
        assetTexts["method.py"] = [
          '"""Scaffolded Feols estimator stub (candidate only; review before use)."""',
          "import numpy as np",
          "",
          "def run(frame, parameters):",
          '    """Minimal OLS/FE placeholder using confirmed contract columns."""',
          "    dep = parameters['dependent']",
          "    treat = parameters['treatment']",
          "    sub = frame[[dep, treat]].dropna()",
          "    x = np.column_stack([np.ones(len(sub)), sub[treat].to_numpy(dtype=float)])",
          "    y = sub[dep].to_numpy(dtype=float)",
          "    beta, *_ = np.linalg.lstsq(x, y, rcond=None)",
          "    return {'dependent': dep, 'treatment': treat, 'nobs': int(len(sub)), 'estimate': float(beta[1])}",
          "",
        ].join("\n")
        assetTexts["example.py"] = [
          '"""Synthetic example for scaffolded managed draft (no private data)."""',
          "import numpy as np",
          "import pandas as pd",
          "from method import run",
          "",
          "rng = np.random.default_rng(0)",
          "n = 50",
          "x = rng.normal(size=n)",
          "y = 2.0 * x + rng.normal(size=n)",
          `df = pd.DataFrame({${JSON.stringify(defaultDep)}: y, ${JSON.stringify(defaultTreat)}: x})`,
          `print(run(df, {'dependent': ${JSON.stringify(defaultDep)}, 'treatment': ${JSON.stringify(defaultTreat)}, 'vcov': ${JSON.stringify(defaultVcov)}}))`,
          "",
        ].join("\n")
      }
      assetTexts["check.py"] = [
        '"""Self-check on deterministic synthetic data (does not run automatically on save)."""',
        "import numpy as np",
        "import pandas as pd",
        "from method import run",
        "",
        "def main():",
        "    rng = np.random.default_rng(42)",
        "    n = 40",
        `    df = pd.DataFrame({${requiredColumns.map((c, idx) => `${JSON.stringify(c)}: rng.normal(size=n) + ${idx}`).join(", ")}})`,
        `    params = ${pyDict(Object.fromEntries(Object.entries(parameters).map(([k, v]) => [k, v.default])))}`,
        "    out = run(df, params)",
        "    assert isinstance(out, dict) and out.get('nobs', 0) > 0",
        "",
        "if __name__ == '__main__':",
        "    main()",
        "",
      ].join("\n")
      assetTexts["README.md"] = sanitizeDraftText([
        `# ${name}`,
        "",
        "由已交付受管运行自动生成的方法包草稿（候选状态，未运行自检，未独立核验，启用不授予执行权限）。",
        "",
        `- 必需列：${requiredColumns.join("、")}`,
        `- 唯一键：${uniqueKeys.length ? uniqueKeys.map(k => k.join(" + ")).join("；") : "未声明"}`,
        `- 执行步骤数：${execPlan.steps?.length ?? 0}`,
        `- 依赖声明：${Object.entries(dependencies).map(([k, v]) => `${k}==${v}`).join("、") || "无"}`,
        "",
      ].join("\n"), redactIds)
    } else {
      // Free Python delivery: require entrypoint inside frozen delivery files
      const entryRel = delivery.entrypoint
      need(typeof entryRel === "string" && entryRel.length > 0, "method_not_applicable")
      const filesRoot = path.join(w.deliveries, delivery.id, "files")
      directories(filesRoot)
      const entryFile = exactPath(filesRoot, entryRel)
      const entryBytes = stable(entryFile, FILE_BYTES)
      const sanitizedSource = boundDraftBytes(
        sanitizeDraftText(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(entryBytes.raw), redactIds),
        FILE_BYTES,
      )
      privateLiteral(sanitizedSource)

      let mainResultDoc: Record<string, any> | null = null
      if (delivery.ledger?.mainResult) {
        try {
          const resFile = exactPath(filesRoot, delivery.ledger.mainResult)
          mainResultDoc = json(stable(resFile, FILE_BYTES).raw)
        } catch { mainResultDoc = null }
      }
      const coefNames = Array.isArray(mainResultDoc?.coefficients?.names)
        ? mainResultDoc!.coefficients.names.filter((n: unknown) => n !== "Intercept" && n !== "const")
        : []
      const feCols = Array.isArray(mainResultDoc?.fixed_effects) ? mainResultDoc!.fixed_effects : []
      const clCols = Array.isArray(mainResultDoc?.clusters?.variables) ? mainResultDoc!.clusters.variables : []
      requiredColumns = cleanColumnNames([
        ...(typeof mainResultDoc?.dependent === "string" ? [mainResultDoc.dependent] : []),
        ...coefNames,
        ...feCols,
        ...clCols,
      ])
      if (!requiredColumns.length) requiredColumns = ["y", "x"]
      const colSet = new Set(requiredColumns), seenKeys = new Set<string>()
      for (const m of delivery.ledger?.dataChecks?.merges ?? []) {
        const cleaned = cleanColumnNames(m.on ?? [])
        if (cleaned.length && cleaned.every(c => colSet.has(c))) {
          const sig = canonical(cleaned)
          if (!seenKeys.has(sig)) { seenKeys.add(sig); uniqueKeys.push(cleaned) }
        }
      }
      dependencies = extractDependencies(delivery.environment)
      const methodKind = truncate(sanitizeDraftText((delivery.ledger?.method?.kind ?? "").trim() || "custom_python", redactIds).trim(), 32).trim() || "custom_python"
      tags = [...new Set(["scaffold", "python", methodKind])]
      const defaultDep = requiredColumns[0]!
      const defaultTreat = requiredColumns.find(c => c !== defaultDep) ?? null
      parameters = {
        dependent: { type: "column", required: true, default: defaultDep, enum: null, minimum: null, maximum: null },
        treatment: { type: "column", required: defaultTreat !== null, default: defaultTreat, enum: null, minimum: null, maximum: null },
      }
      applicability = sanitizeDraftText(`由自由 Python 交付（${path.posix.basename(entryRel)}）自动提取；原脚本另存为 reference_analysis.py 供人工核对。`, redactIds)
      assetTexts["reference_analysis.py"] = sanitizedSource
      assetTexts["method.py"] = [
        '"""Scaffolded adapter stub extracted from a free Python delivery (review before use)."""',
        "import numpy as np",
        "",
        "def run(frame, parameters):",
        '    """Minimal DataFrame entry point; see reference_analysis.py for full original logic."""',
        "    dep = parameters['dependent']",
        "    treat = parameters.get('treatment')",
        "    if treat and treat != dep:",
        "        sub = frame[[dep, treat]].dropna()",
        "        x = np.column_stack([np.ones(len(sub)), sub[treat].to_numpy(dtype=float)])",
        "        y = sub[dep].to_numpy(dtype=float)",
        "        beta, *_ = np.linalg.lstsq(x, y, rcond=None)",
        "        return {'dependent': dep, 'treatment': treat, 'nobs': int(len(sub)), 'estimate': float(beta[1])}",
        "    sub = frame[[dep]].dropna()",
        "    y = sub[dep].to_numpy(dtype=float)",
        "    est = float(np.mean(y)) if len(y) else 0.0",
        "    return {'dependent': dep, 'treatment': None, 'nobs': int(len(sub)), 'estimate': est}",
        "",
      ].join("\n")
      assetTexts["example.py"] = [
        '"""Synthetic example for scaffolded free-Python draft (no private data)."""',
        "import numpy as np",
        "import pandas as pd",
        "from method import run",
        "",
        "rng = np.random.default_rng(0)",
        "n = 50",
        ...(defaultTreat !== null
          ? [
              "x = rng.normal(size=n)",
              "y = 1.2 * x + rng.normal(size=n)",
              `df = pd.DataFrame({${JSON.stringify(defaultDep)}: y, ${JSON.stringify(defaultTreat)}: x})`,
              `print(run(df, {'dependent': ${JSON.stringify(defaultDep)}, 'treatment': ${JSON.stringify(defaultTreat)}}))`,
            ]
          : [
              "y = rng.normal(size=n)",
              `df = pd.DataFrame({${JSON.stringify(defaultDep)}: y})`,
              `print(run(df, {'dependent': ${JSON.stringify(defaultDep)}, 'treatment': None}))`,
            ]),
        "",
      ].join("\n")
      assetTexts["check.py"] = [
        '"""Self-check on deterministic synthetic data (does not run automatically on save)."""',
        "import numpy as np",
        "import pandas as pd",
        "from method import run",
        "",
        "def main():",
        "    rng = np.random.default_rng(42)",
        "    n = 40",
        `    df = pd.DataFrame({${requiredColumns.map((c, idx) => `${JSON.stringify(c)}: rng.normal(size=n) + ${idx}`).join(", ")}})`,
        `    params = {'dependent': ${JSON.stringify(defaultDep)}, 'treatment': ${pyLiteral(defaultTreat)}}`,
        "    out = run(df, params)",
        "    assert isinstance(out, dict) and out.get('nobs', 0) > 0",
        "",
        "if __name__ == '__main__':",
        "    main()",
        "",
      ].join("\n")
      const flowNote = delivery.ledger?.sampleFlow
        ? `${delivery.ledger.sampleFlow.startRows} -> ${delivery.ledger.sampleFlow.finalRows}（${delivery.ledger.sampleFlow.steps.length} 步）`
        : "未提供"
      assetTexts["README.md"] = sanitizeDraftText([
        `# ${name}`,
        "",
        "由自由 Python 交付自动生成的方法包草稿（候选状态，未运行自检，未独立核验，启用不授予执行权限）。",
        "",
        `- 原入口脚本：${path.posix.basename(entryRel)}（已脱敏保存为 reference_analysis.py）`,
        `- 样本流转：${flowNote}`,
        `- 必需列：${requiredColumns.join("、")}`,
        `- 唯一键：${uniqueKeys.length ? uniqueKeys.map(k => k.join(" + ")).join("；") : "未声明"}`,
        `- 依赖声明：${Object.entries(dependencies).map(([k, v]) => `${k}==${v}`).join("、") || "无"}`,
        "",
      ].join("\n"), redactIds)
    }

    let cleaningWorkflow: MethodDraftScaffoldResult["cleaningWorkflow"]
    let multiColumnSpecs: MethodDraftScaffoldResult["multiColumnSpecs"]
    const filesRootForExtras = path.join(w.deliveries, delivery.id, "files")
    if (includeCleaning) {
      const summarizeExecutionStep = (step: ExecutionStep): { kind: string; details?: string } => {
        const kind = truncate(sanitizeDraftText(String(step.kind), redactIds).trim(), 64) || "step"
        let rawDetails = ""
        if (step.kind === "merge") {
          rawDetails = `${step.left} ${step.how} ${step.right} on [${step.leftOn.join(", ")}] (${step.relationship})`
        } else if (step.kind === "filter") {
          rawDetails = `${step.input} -> ${step.output} (${step.predicates.length} predicates, match=${step.match})`
        } else if (step.kind === "winsor") {
          rawDetails = `${step.columns.join(", ")} [${step.lower}, ${step.upper}]`
        } else if (step.kind === "unit") {
          rawDetails = `${step.column}: ${step.from} -> ${step.to} (*${step.factor})`
        } else if (step.kind === "coerce_numeric") {
          rawDetails = `${step.columns.join(", ")} (on_error=${step.on_error})`
        } else if (step.kind === "pad_code") {
          rawDetails = `${step.columns.join(", ")} (width=${step.width}, side=${step.side})`
        } else if (step.kind === "deduplicate") {
          rawDetails = `${step.subset.join(", ")} (keep=${step.keep})`
        } else if (step.kind === "dropna") {
          rawDetails = `${step.subset.join(", ")} (how=${step.how})`
        }
        const details = truncate(sanitizeDraftText(rawDetails, redactIds).trim(), 240)
        return details ? { kind, details } : { kind }
      }
      const sampleFlowSteps = Array.isArray(delivery.ledger?.sampleFlow?.steps)
        ? delivery.ledger!.sampleFlow!.steps.map((s: any) => {
            const kind = truncate(sanitizeDraftText(String(s?.kind ?? "step"), redactIds).trim(), 64) || "step"
            const reason = typeof s?.reason === "string" && s.reason.trim()
              ? truncate(sanitizeDraftText(s.reason, redactIds).trim(), 240)
              : ""
            const details = typeof s?.details === "string" && s.details.trim()
              ? truncate(sanitizeDraftText(s.details, redactIds).trim(), 240)
              : typeof s?.before === "number" && typeof s?.after === "number"
                ? `${s.before} -> ${s.after}${typeof s?.dropped === "number" ? ` (dropped ${s.dropped})` : ""}`
                : ""
            return {
              kind,
              ...(reason ? { reason } : {}),
              ...(details ? { details } : {}),
            }
          })
        : []
      const execSteps = managedExecSteps.map(summarizeExecutionStep)
      const flowSteps = [...sampleFlowSteps, ...execSteps].slice(0, 30)
      const ledgerMerges = Array.isArray(delivery.ledger?.dataChecks?.merges)
        ? delivery.ledger!.dataChecks!.merges.slice(0, 12).map((m: any) => ({
            left: truncate(sanitizeDraftText(String(m?.left ?? "left"), redactIds).trim(), 64) || "left",
            right: truncate(sanitizeDraftText(String(m?.right ?? "right"), redactIds).trim(), 64) || "right",
            on: cleanColumnNames(Array.isArray(m?.on) ? m.on : []),
            relationship: truncate(sanitizeDraftText(String(m?.relationship ?? "many_to_one"), redactIds).trim(), 32) || "many_to_one",
            how: truncate(sanitizeDraftText(String(m?.how ?? "inner"), redactIds).trim(), 32) || "inner",
          }))
        : []
      const managedMerges = !ledgerMerges.length
        ? managedExecSteps
            .filter((s): s is Extract<ExecutionStep, { kind: "merge" }> => s.kind === "merge")
            .slice(0, 12)
            .map((m) => ({
              left: truncate(sanitizeDraftText(String(m.left || "left"), redactIds).trim(), 64) || "left",
              right: truncate(sanitizeDraftText(String(m.right || "right"), redactIds).trim(), 64) || "right",
              on: cleanColumnNames(Array.isArray(m.leftOn) ? m.leftOn : []),
              relationship: truncate(sanitizeDraftText(String(m.relationship || "many_to_one"), redactIds).trim(), 32) || "many_to_one",
              how: truncate(sanitizeDraftText(String(m.how || "inner"), redactIds).trim(), 32) || "inner",
            }))
        : []
      const merges = ledgerMerges.length ? ledgerMerges : managedMerges
      const sourceOperations = [...new Set(flowSteps.map((s) => s.kind))]
      cleaningWorkflow = { steps: flowSteps, merges, sourceOperations }
      const cleaningText = sanitizeDraftText(JSON.stringify({ schema: "killstata_cleaning_workflow_recipe", version: 1, grantsExecution: false, ...cleaningWorkflow }, null, 2) + "\n", redactIds)
      privateLiteral(cleaningText)
      assetTexts["cleaning_workflow.json"] = cleaningText
      if (!tags.includes("recipe")) tags.push("recipe")
    }
    if (includeMultiColumnSpecs) {
      const resultPaths = new Set<string>()
      if (typeof delivery.ledger?.mainResult === "string" && delivery.ledger.mainResult) resultPaths.add(delivery.ledger.mainResult)
      for (const f of delivery.files ?? []) {
        if (f.role === "result" && typeof f.path === "string" && f.path.toLowerCase().endsWith(".json")) {
          resultPaths.add(f.path)
        }
        if (resultPaths.size >= 12) break
      }
      const columns: NonNullable<MethodDraftScaffoldResult["multiColumnSpecs"]>["columns"] = []
      if (optional(filesRootForExtras)) {
        directories(filesRootForExtras)
        for (const rel of [...resultPaths].sort()) {
          try {
            const rf = exactPath(filesRootForExtras, rel)
            const rdoc = json(stable(rf, FILE_BYTES).raw)
            if (!object(rdoc) || !Array.isArray(rdoc.coefficients?.names)) continue
            columns.push({
              path: rel,
              label: typeof rdoc.label === "string" && rdoc.label.trim() ? truncate(sanitizeDraftText(rdoc.label, redactIds).trim(), 80) : null,
              dependent: typeof rdoc.dependent === "string" && rdoc.dependent.trim() ? cleanColumnNames([rdoc.dependent])[0] ?? null : null,
              terms: cleanColumnNames(rdoc.coefficients.names.filter((n: unknown) => n !== "Intercept" && n !== "const")),
              fixedEffects: cleanColumnNames(Array.isArray(rdoc.fixed_effects) ? rdoc.fixed_effects : []),
              clusterBy: cleanColumnNames(Array.isArray(rdoc.clusters?.variables) ? rdoc.clusters.variables : []),
            })
          } catch {
            // 非结果 JSON（如诊断文件）跳过
          }
        }
      }
      multiColumnSpecs = { columns }
      const specsText = sanitizeDraftText(JSON.stringify({ schema: "killstata_multi_column_specs_recipe", version: 1, grantsExecution: false, ...multiColumnSpecs }, null, 2) + "\n", redactIds)
      privateLiteral(specsText)
      assetTexts["multi_column_specs.json"] = specsText
      if (!tags.includes("recipe")) tags.push("recipe")
    }

    for (const relPath of Object.keys(assetTexts).sort()) {
      utf8(Buffer.from(assetTexts[relPath]!, "utf8"))
    }

    const parentDir = path.join(w.outputs, "method-drafts")
    directories(parentDir, true)
    const baseSlug = `delivery-${delivery.id.slice(0, 8)}`
    let slug = baseSlug, destDir = path.join(parentDir, slug)
    for (let i = 1; i <= MAX_ITEMS; i++) {
      const candidateSlug = i === 1 ? baseSlug : `${baseSlug}-${i}`
      const candidateDir = path.join(parentDir, candidateSlug)
      if (!optional(candidateDir)) {
        try {
          mkdirSync(candidateDir, { mode: 0o700 })
          slug = candidateSlug; destDir = candidateDir
          break
        } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e }
      }
      if (i === MAX_ITEMS) throw new MethodPackageError("method_limit")
    }

    try {
      const fileEntries: MethodPackageDraft["files"] = []
      for (const relPath of Object.keys(assetTexts).sort()) {
        const raw = Buffer.from(assetTexts[relPath]!, "utf8")
        utf8(raw)
        const destFile = path.join(destDir, relPath)
        const written = write(destFile, raw, 0o600)
        fileEntries.push({ path: relPath, sha256: written.sha256, bytes: written.bytes })
      }

      const draftObj: MethodPackageDraft = {
        schema: "killstata_method_draft",
        version: 1,
        name,
        description,
        tags,
        inputContract: { description: inputDescription, requiredColumns, uniqueKeys },
        parameters,
        entrypoint: "method.py",
        resultAdapter,
        dependencies,
        syntheticExample: "example.py",
        selfCheck: "check.py",
        validatorRef,
        applicability,
        limitations,
        files: fileEntries,
      }
      const draftRaw = document(draftObj)
      const parsedDraft = parseMethodDraft(draftRaw)
      const writtenDraft = write(path.join(destDir, "draft.json"), draftRaw, 0o600)
      const draftPath = path.posix.join("method-drafts", slug, "draft.json")
      previewMethodDraft(w, { draftPath, expectedDraftSHA256: writtenDraft.sha256 })
      recheck(scope.pins)
      return {
        schema: "killstata_method_draft_scaffold",
        version: 1,
        workspaceId: scope.id,
        deliveryId: delivery.id,
        draftPath,
        sha256: writtenDraft.sha256,
        bytes: writtenDraft.bytes,
        draft: parsedDraft,
        grantsExecution: false,
        ...(cleaningWorkflow ? { cleaningWorkflow } : {}),
        ...(multiColumnSpecs ? { multiColumnSpecs } : {}),
      }
    } catch (error) {
      try { safeRmSync(destDir, { recursive: true, force: true }) } catch {}
      throw error
    }
  })
}