// 单文件离线审稿人核验页（review.html）：零外部 CDN、严格 CSP、全量 HTML/JSON 转义防 XSS，支持点击系数溯源。
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import type { DataEditorAuditStatus, Delivery } from "../../../packages/contract/src"
import { buildDataEditorAudit, findDeliveryOrThrow, loadDeliveryMainResult } from "./data-editor-audit"
import { snapshotFile } from "./delivery"
import { evaluateIdentificationCaveats } from "./identification-audit"
import type { WorkspacePaths } from "./workspaces"

export const REVIEW_HTML_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src 'none'; connect-src 'none'; font-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"

const MAX_CODE_SNIPPET_BYTES = 12 * 1024
const MAX_CODE_SNIPPET_LINES = 140

/** 严格 HTML 实体转义，杜绝属性或文本节点注入。 */
export function escapeHtml(raw: unknown): string {
  return String(raw ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;")
}

/** 严格转义内嵌 JSON（阻断 </script>、HTML 注释与 JS 行分隔符逃逸）。 */
export function escapeInlineJson(value: unknown): string {
  return JSON.stringify(value)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029")
}

function fmtNum(v: number | null | undefined, digits = 4): string {
  if (typeof v !== "number" || !Number.isFinite(v)) return "—"
  return v.toFixed(digits)
}

function statusBadge(status: DataEditorAuditStatus): string {
  if (status === "pass") return '<span class="badge pass">通过</span>'
  if (status === "warn") return '<span class="badge warn">提醒</span>'
  return '<span class="badge fail">未通过</span>'
}

function readEntrypointSnippet(w: WorkspacePaths, delivery: Delivery): { path: string; sha256: string; lines: string[]; truncated: boolean } | null {
  const codePath = delivery.entrypoint ?? delivery.files.find((f) => f.role === "code")?.path
  if (!codePath) return null
  try {
    const full = snapshotFile(w, delivery, codePath)
    const buf = readFileSync(full)
    const sha256 = createHash("sha256").update(buf).digest("hex")
    const truncatedByBytes = buf.byteLength > MAX_CODE_SNIPPET_BYTES
    const text = buf.subarray(0, MAX_CODE_SNIPPET_BYTES).toString("utf8")
    const allLines = text.split(/\r?\n/)
    const truncated = truncatedByBytes || allLines.length > MAX_CODE_SNIPPET_LINES
    return {
      path: codePath,
      sha256,
      lines: allLines.slice(0, MAX_CODE_SNIPPET_LINES),
      truncated,
    }
  } catch {
    return null
  }
}

export function buildVerifiableReviewHtml(w: WorkspacePaths, deliveryId: string): string {
  const delivery = findDeliveryOrThrow(w, deliveryId)
  const audit = buildDataEditorAudit(w, deliveryId)
  const main = loadDeliveryMainResult(w, delivery)
  const code = readEntrypointSnippet(w, delivery)
  const flow = delivery.ledger?.sampleFlow ?? null
  const caveats = delivery.ledger?.identificationCaveats?.length
    ? delivery.ledger.identificationCaveats
    : evaluateIdentificationCaveats(w, delivery.ledger?.method?.diagnostics ?? [], { delivery })
  const envEntries = Object.entries(delivery.environment ?? {}).slice(0, 40)

  const payload = {
    deliveryId: delivery.id,
    title: delivery.title,
    createdAt: delivery.createdAt,
    provenance: delivery.provenance ?? null,
    credibilityTier: delivery.credibilityTier ?? null,
    credibilityLabel: delivery.credibilityLabel ?? null,
    verificationSummary: delivery.verificationSummary ?? null,
    mainResultPath: main?.path ?? null,
    mainResultSha256: main?.sha256 ?? null,
    entrypoint: code ? { path: code.path, sha256: code.sha256, truncated: code.truncated } : null,
    terms: (main?.terms ?? []).map((t, idx) => ({
      index: idx,
      name: t.name,
      estimate: t.estimate,
      stdError: t.stdError,
      t: t.t,
      p: t.p,
      ciLow: t.ciLow,
      ciHigh: t.ciHigh,
    })),
    sampleFlow: flow,
    identificationCaveats: caveats,
  }

  const coeffRows = (main?.terms ?? [])
    .map(
      (t, idx) => `
      <tr class="coef-row" data-idx="${idx}" tabindex="0">
        <td>${escapeHtml(t.name)}</td>
        <td class="num">${escapeHtml(fmtNum(t.estimate))}</td>
        <td class="num">${escapeHtml(fmtNum(t.stdError))}</td>
        <td class="num">${escapeHtml(fmtNum(t.t, 3))}</td>
        <td class="num">${escapeHtml(fmtNum(t.p, 4))}</td>
        <td class="num">${t.ciLow !== null && t.ciHigh !== null ? `[${escapeHtml(fmtNum(t.ciLow, 3))}, ${escapeHtml(fmtNum(t.ciHigh, 3))}]` : "—"}</td>
      </tr>`,
    )
    .join("")

  const auditRows = audit.checks
    .map(
      (c) => `
      <tr>
        <td>${escapeHtml(c.title)}</td>
        <td>${statusBadge(c.status)}</td>
        <td>${escapeHtml(c.detail)}</td>
      </tr>`,
    )
    .join("")

  const flowRows = (flow?.steps ?? [])
    .map(
      (s, i) => `
      <tr>
        <td class="num">${i + 1}</td>
        <td>${escapeHtml(s.kind)}</td>
        <td>${escapeHtml(s.reason)}</td>
        <td class="num">${escapeHtml(s.before)}</td>
        <td class="num">${escapeHtml(s.dropped)}</td>
        <td class="num">${escapeHtml(s.after)}</td>
      </tr>`,
    )
    .join("")

  const inputRows = delivery.inputs
    .map(
      (inp) => `
      <tr>
        <td>${escapeHtml(inp.path)}</td>
        <td class="num">${escapeHtml(inp.size)}</td>
        <td class="mono">${escapeHtml(inp.sha256)}</td>
      </tr>`,
    )
    .join("")

  const envRows = envEntries
    .map(
      ([k, v]) => `
      <tr>
        <td class="mono">${escapeHtml(k)}</td>
        <td class="mono">${escapeHtml(v)}</td>
      </tr>`,
    )
    .join("")

  const caveatSectionHtml = caveats.length > 0
    ? `<section class="caveat-box" aria-label="识别假设警报">
      <h2>识别假设警报（可复现 ≠ 因果成立）</h2>
      <ul class="caveat-list">${caveats
        .map(
          (c) =>
            `<li><span class="badge ${c.severity === "high" ? "fail" : "warn"}">${c.severity === "high" ? "高风险" : "提醒"}</span> <strong>${escapeHtml(c.diagnostic)}</strong>：${escapeHtml(c.message)}${c.file ? ` <span class="mono">(${escapeHtml(c.file)})</span>` : ""}</li>`,
        )
        .join("")}</ul>
    </section>`
    : ""

  const codeHtml = code
    ? code.lines
        .map((line, i) => `<div class="code-line"><span class="ln">${i + 1}</span><span>${escapeHtml(line)}</span></div>`)
        .join("")
    : '<p class="muted">当前交付未附可展示的入口脚本源码。</p>'

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta http-equiv="Content-Security-Policy" content="${escapeHtml(REVIEW_HTML_CSP)}" />
  <title>审稿人核验页 · ${escapeHtml(delivery.title)}</title>
  <style>
    :root { --bg: #fafaf9; --card: #ffffff; --fg: #1c1917; --muted: #57534e; --border: #e7e5e4; --accent: #1d4ed8; --pass: #15803d; --warn: #b45309; --fail: #b91c1c; }
    * { box-sizing: border-box; }
    body { margin: 0; padding: 28px 20px 56px; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", sans-serif; background: var(--bg); color: var(--fg); line-height: 1.55; }
    main { max-width: 1020px; margin: 0 auto; display: grid; gap: 20px; }
    header, section { background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 20px 24px; }
    h1 { margin: 0 0 8px; font-size: 20px; font-weight: 600; }
    h2 { margin: 0 0 12px; font-size: 15px; font-weight: 600; }
    .meta { display: flex; flex-wrap: wrap; gap: 10px 18px; font-size: 13px; color: var(--muted); }
    .mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; word-break: break-all; }
    .muted { color: var(--muted); font-size: 13px; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; font-variant-numeric: tabular-nums; }
    th, td { padding: 8px 10px; text-align: left; border-bottom: 1px solid var(--border); vertical-align: top; }
    thead th { border-top: 2px solid var(--fg); border-bottom: 1px solid var(--fg); font-weight: 600; }
    tbody tr:last-child td { border-bottom: 2px solid var(--fg); }
    .num { text-align: right; font-variant-numeric: tabular-nums; }
    .coef-row { cursor: pointer; transition: background 0.12s ease; }
    .coef-row:hover, .coef-row:focus { background: #eff6ff; outline: none; }
    .coef-row.active { background: #dbeafe; }
    .badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 12px; font-weight: 500; }
    .badge.pass { background: #dcfce7; color: var(--pass); }
    .badge.warn { background: #fef3c7; color: var(--warn); }
    .badge.fail { background: #fee2e2; color: var(--fail); }
    .caveat-box { border-color: #f59e0b; background: #fffbeb; }
    .caveat-list { margin: 0; padding-left: 18px; display: grid; gap: 6px; font-size: 13px; }
    .inspector { margin-top: 14px; padding: 12px 14px; border-radius: 8px; background: #f8fafc; border: 1px solid var(--border); font-size: 13px; }
    .code-box { max-height: 300px; overflow: auto; background: #f5f5f4; border: 1px solid var(--border); border-radius: 6px; padding: 10px 12px; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; }
    .code-line { display: flex; gap: 12px; white-space: pre; }
    .ln { color: var(--muted); min-width: 28px; text-align: right; user-select: none; }
  </style>
</head>
<body>
  <main>
    <header>
      <h1>${escapeHtml(delivery.title)}</h1>
      <div class="meta">
        <span>交付 ID：<span class="mono">${escapeHtml(delivery.id)}</span></span>
        <span>来源：${escapeHtml(delivery.provenance ?? "未标注")}</span>
        <span>可信度：${escapeHtml(delivery.credibilityTier ?? "未定级")} ${escapeHtml(delivery.credibilityLabel ?? "")}</span>
        <span>数据编辑预审：通过 ${audit.passedCount}/${audit.totalCount} 项</span>
      </div>
      ${delivery.summary ? `<p class="muted">${escapeHtml(delivery.summary)}</p>` : ""}
    </header>

    ${caveatSectionHtml}

    <section>
      <h2>回归结果三线表（点击任意系数行查看代码与样本溯源）</h2>
      ${
        main && main.terms.length > 0
          ? `<div class="meta" style="margin-bottom:10px">
              <span>因变量：${escapeHtml(main.dependent ?? "—")}</span>
              <span>样本量 N：${escapeHtml(main.nobs ?? "—")}</span>
              <span>R²：${escapeHtml(fmtNum(main.r2, 4))}</span>
              <span>标准误口径：${escapeHtml(
                (() => {
                  const clusters = Object.entries(main.clusterCounts).map(([k, v]) => `${k} ${v} 组`).join("、")
                  if (main.vcovType && clusters) return `${main.vcovType}（聚类：${clusters}）`
                  if (main.vcovType) return main.vcovType
                  if (clusters) return `聚类稳健（${clusters}）`
                  return "—"
                })(),
              )}</span>
            </div>
            <table>
              <thead><tr><th>变量</th><th class="num">估计值</th><th class="num">标准误</th><th class="num">t 值</th><th class="num">p 值</th><th class="num">95% 置信区间</th></tr></thead>
              <tbody>${coeffRows}</tbody>
            </table>
            <div id="provenance-inspector" class="inspector">点击上方任意系数行以查看对应源码哈希、样本流转与核验状态。</div>`
          : '<p class="muted">当前交付未包含标准系数表。</p>'
      }
    </section>

    <section>
      <h2>顶刊数据编辑预审清单（${audit.passedCount}/${audit.totalCount} 通过）</h2>
      <table>
        <thead><tr><th>核验项</th><th>状态</th><th>说明</th></tr></thead>
        <tbody>${auditRows}</tbody>
      </table>
    </section>

    <section>
      <h2>冻结入口脚本与源码片段</h2>
      ${
        code
          ? `<div class="meta" style="margin-bottom:8px"><span>文件：<span class="mono">${escapeHtml(code.path)}</span></span><span>SHA-256：<span class="mono">${escapeHtml(code.sha256)}</span></span></div>`
          : ""
      }
      <div class="code-box">${codeHtml}</div>
    </section>

    ${
      flow
        ? `<section>
            <h2>样本流转守恒（${escapeHtml(flow.startRows)} → ${escapeHtml(flow.finalRows)} 行）</h2>
            <table>
              <thead><tr><th class="num">#</th><th>类型</th><th>原因</th><th class="num">处理前</th><th class="num">删减</th><th class="num">处理后</th></tr></thead>
              <tbody>${flowRows}</tbody>
            </table>
          </section>`
        : ""
    }

    <section>
      <h2>原始输入与运行环境锁定</h2>
      ${
        delivery.inputs.length > 0
          ? `<table><thead><tr><th>只读输入</th><th class="num">字节</th><th>SHA-256</th></tr></thead><tbody>${inputRows}</tbody></table>`
          : '<p class="muted">无登记输入文件。</p>'
      }
      ${
        envEntries.length > 0
          ? `<table style="margin-top:14px"><thead><tr><th>环境项</th><th>锁定值</th></tr></thead><tbody>${envRows}</tbody></table>`
          : ""
      }
    </section>
  </main>

  <script id="kausal-review-data" type="application/json">${escapeInlineJson(payload)}</script>
  <script>
    (function () {
      var dataEl = document.getElementById("kausal-review-data");
      var inspector = document.getElementById("provenance-inspector");
      if (!dataEl || !inspector) return;
      var data = JSON.parse(dataEl.textContent || "{}");
      var rows = document.querySelectorAll(".coef-row");
      function selectRow(row) {
        for (var i = 0; i < rows.length; i++) rows[i].classList.remove("active");
        row.classList.add("active");
        var idx = Number(row.getAttribute("data-idx"));
        var term = (data.terms || [])[idx];
        if (!term) return;
        var parts = [];
        parts.push("系数项：" + term.name + " = " + (term.estimate !== null ? Number(term.estimate).toFixed(4) : "—"));
        if (data.mainResultPath) parts.push("结果文件：" + data.mainResultPath + " (SHA-256: " + String(data.mainResultSha256 || "").slice(0, 16) + "…)");
        if (data.entrypoint) parts.push("入口脚本：" + data.entrypoint.path + " (SHA-256: " + String(data.entrypoint.sha256 || "").slice(0, 16) + "…)");
        if (data.sampleFlow) parts.push("样本流转：" + data.sampleFlow.startRows + " → " + data.sampleFlow.finalRows + " 行（" + (data.sampleFlow.steps || []).length + " 步）");
        parts.push("可信度：" + (data.credibilityTier || "未定级") + (data.verificationSummary ? " · Oracle " + data.verificationSummary.oracleId + " (" + data.verificationSummary.status + ")" : ""));
        inspector.textContent = parts.join(" ｜ ");
      }
      for (var i = 0; i < rows.length; i++) {
        (function (r) {
          r.addEventListener("click", function () { selectRow(r); });
          r.addEventListener("keydown", function (ev) { if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); selectRow(r); } });
        })(rows[i]);
      }
    })();
  </script>
</body>
</html>
`
}
