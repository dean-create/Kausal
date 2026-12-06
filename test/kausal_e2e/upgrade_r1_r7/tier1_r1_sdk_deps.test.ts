import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import {
  createPdfFixture,
} from "./_fixtures"
import {
  createThreadAndSpec,
  createWorkspaceAndWaitReady,
  getDeliveries,
  runMockedTurnWithSpec,
  uploadInputFile,
} from "./_gateway_client"
import { runIsolatedPythonJson } from "./_python_runner"
import {
  assertAllRepoDataBaselines,
  createUpgradeSandbox,
  KSH_ROOT,
  PYTHON_BIN,
  REPO_ROOT,
  runCmd,
  startMockLlmServer,
  startOpaqueGateway,
} from "./_sandbox"
import type { DataFileInventoryEntry } from "./_sandbox"

let initialDataInventory: DataFileInventoryEntry[] = []

beforeAll(async () => {
  initialDataInventory = await assertAllRepoDataBaselines()
})

afterAll(async () => {
  const finalInventory = await assertAllRepoDataBaselines(initialDataInventory)
  expect(finalInventory).toEqual(initialDataInventory)
})

function parseLockEntries(lockText: string): Map<string, string> {
  const map = new Map<string, string>()
  for (const rawLine of lockText.split(/\r?\n/)) {
    const clean = rawLine.split("#", 1)[0]!.trim()
    if (!clean) continue
    const match = /^([A-Za-z0-9][A-Za-z0-9._-]*)==([A-Za-z0-9.+_-]+)$/.exec(clean)
    if (match) {
      map.set(match[1]!.replace(/[-_.]+/g, "-").toLowerCase(), match[2]!)
    }
  }
  return map
}

function compareSemverTuple(a: string, b: string): number {
  const pa = a.split(".").map((n) => Number.parseInt(n, 10) || 0)
  const pb = b.split(".").map((n) => Number.parseInt(n, 10) || 0)
  const len = Math.max(pa.length, pb.length)
  for (let i = 0; i < len; i++) {
    const av = pa[i] ?? 0
    const bv = pb[i] ?? 0
    if (av !== bv) return av - bv
  }
  return 0
}

describe("Tier 1 - Area R1: Python SDK Consolidation & Dependency Upgrade (F1-F3)", () => {
  test("U-T1-R1-01: pyfixest is unpinned/upgraded and backward compatible with pyfixest.feols@0.60.0 and pyfixest.feols", async () => {
    const pyprojectText = readFileSync(path.join(KSH_ROOT, "engine/pyproject.toml"), "utf8")
    const lockText = readFileSync(path.join(KSH_ROOT, "engine/requirements.lock"), "utf8")

    expect(pyprojectText).not.toContain("pyfixest==0.60.0")
    expect(lockText).not.toContain("pyfixest==0.60.0")

    const lockEntries = parseLockEntries(lockText)
    const lockedPyfixest = lockEntries.get("pyfixest")
    expect(lockedPyfixest).toBeDefined()
    expect(compareSemverTuple(lockedPyfixest!, "0.70.0")).toBeGreaterThanOrEqual(0)

    const execPlanMod = await import(path.join(KSH_ROOT, "packages/contract/src/execution-plan.ts"))
    expect(execPlanMod.isSupportedFeolsEngine("pyfixest.feols")).toBe(true)
    expect(execPlanMod.isSupportedFeolsEngine("pyfixest.feols@0.60.0")).toBe(true)
    expect(execPlanMod.isSupportedFeolsEngine(`pyfixest.feols@${lockedPyfixest}`)).toBe(true)

    const sandbox = createUpgradeSandbox("u-t1-r1-01-pyfixest")
    try {
      const pyResult = await runIsolatedPythonJson<{
        pyfixestVersion: string
        legacyEstimate: number
        familyEstimate: number
        versionedEstimate: number
        nobs: number
        savedSchemaVersion: number
      }>(
        sandbox,
        `import importlib.metadata as md
import json
import pathlib
import tempfile
import pandas as pd
import pyfixest as pf
from killstata_econometrics_engine.managed_fit import fit_managed_feols
from killstata_econometrics_engine.save_result import save_result, load_result

rows = []
ns = "a" * 64
pos = 1
for firm in range(1, 9):
    for yr in (2020, 2021, 2022, 2023):
        x = firm * 0.7 + (yr - 2020) * 1.1 + ((firm * yr) % 5) * 0.3
        y = 2.5 * x + firm * 1.2 + (yr - 2020) * 0.5 + ((firm + yr) % 3) * 0.02
        rows.append({"firm_id": firm, "year": yr, "x": x, "y": y, "_row_id": f"row:v2:{ns}:{pos}"})
        pos += 1
df = pd.DataFrame(rows)
components = [("_row_id", "panel.csv", ns)]

def build_spec(engine_id: str) -> dict:
    return {
        "dependent": "y",
        "explanatory": ["x"],
        "controls": [],
        "sample": "synthetic panel 32 rows",
        "fixedEffects": ["firm_id", "year"],
        "clusterBy": ["firm_id"],
        "inference": "CRV1 by firm_id",
        "identification": "Two-way FE",
        "execution": {
            "version": 1,
            "reads": [{"name": "panel", "inputName": "panel.csv"}],
            "steps": [],
            "data": "panel",
            "model": {
                "engine": engine_id,
                "intercept": True,
                "weights": None,
                "vcov": "CRV1",
                "ssc": {"k_adj": True, "k_fixef": "full", "G_adj": True, "G_df": "min"},
                "fixef_rm": "singleton",
                "collin_tol": 1e-10,
            },
        },
    }

ver = md.version("pyfixest")
fit_legacy, rec_legacy = fit_managed_feols(df, spec=build_spec("pyfixest.feols@0.60.0"), components=components)
fit_family, rec_family = fit_managed_feols(df, spec=build_spec("pyfixest.feols"), components=components)
fit_ver, rec_ver = fit_managed_feols(df, spec=build_spec(f"pyfixest.feols@{ver}"), components=components)

with tempfile.TemporaryDirectory() as td:
    out_file = pathlib.Path(td) / "res.json"
    fit_direct = pf.feols("y ~ x | firm_id + year", data=df, vcov={"CRV1": "firm_id"})
    save_result(fit_direct, str(out_file), data=df, cluster="firm_id", label="upgraded-pyfixest")
    loaded = load_result(str(out_file))

print(json.dumps({
    "pyfixestVersion": ver,
    "legacyEstimate": float(rec_legacy["extracted"]["coefficients"]["estimate"][0]),
    "familyEstimate": float(rec_family["extracted"]["coefficients"]["estimate"][0]),
    "versionedEstimate": float(rec_ver["extracted"]["coefficients"]["estimate"][0]),
    "nobs": int(rec_family["physical_count"]),
    "savedSchemaVersion": int(loaded["schema_version"]),
}))`,
      )

      expect(compareSemverTuple(pyResult.pyfixestVersion, "0.70.0")).toBeGreaterThanOrEqual(0)
      expect(pyResult.nobs).toBe(32)
      expect(pyResult.savedSchemaVersion).toBe(2)
      expect(Math.abs(pyResult.legacyEstimate - 2.5)).toBeLessThan(0.05)
      expect(Math.abs(pyResult.legacyEstimate - pyResult.familyEstimate)).toBeLessThan(1e-12)
      expect(Math.abs(pyResult.versionedEstimate - pyResult.familyEstimate)).toBeLessThan(1e-12)
    } finally {
      await sandbox.cleanup()
    }
  }, 60_000)

  test("U-T1-R1-02: duckdb, pyreadstat, PDF/Word deps, Launcher runtime probe, research-packages lock, and release-win/docs sync", async () => {
    const lockText = readFileSync(path.join(KSH_ROOT, "engine/requirements.lock"), "utf8")
    const lockEntries = parseLockEntries(lockText)
    for (const required of [
      "duckdb",
      "pyreadstat",
      "pypdf",
      "python-docx",
      "charset-normalizer",
      "pyfixest",
      "pyarrow",
      "rdrobust",
    ]) {
      expect(lockEntries.has(required), `requirements.lock missing ${required}`).toBe(true)
    }

    const sandbox = createUpgradeSandbox("u-t1-r1-02-deps")
    try {
      const probePdfPath = path.join(sandbox.tmpDir, "probe.pdf")
      await createPdfFixture(probePdfPath, [{ heading: "Probe", body: "Kausal PDF check" }])

      const pyImportCheck = await runIsolatedPythonJson<{
        duckdbVal: number
        pyreadstatVersion: string
        pypdfPages: number
        docxParaCount: number
        detectedEncoding: string
        healthPayload: { version: number[]; packages: Record<string, string> }
      }>(
        sandbox,
        `import importlib, importlib.metadata as md, json, re, sys
import duckdb
import pyreadstat
import pypdf
import docx
import charset_normalizer

duck_val = duckdb.sql("SELECT 42 AS v").limit(1).fetchall()[0][0]

reader = pypdf.PdfReader(sys.argv[2])
doc = docx.Document()
doc.add_paragraph("Kausal dependency probe")
cn_best = charset_normalizer.from_bytes("数字经济实证测试".encode("gb18030")).best()

req_json = json.loads(sys.argv[1])
aliases = {"scikit-learn": "sklearn", "python-docx": "docx", "charset-normalizer": "charset_normalizer"}
for name, expected_ver in req_json.items():
    assert md.version(name) == expected_ver, f"{name} version mismatch: {md.version(name)} != {expected_ver}"
    importlib.import_module(aliases.get(name, name.replace("-", "_")))
import killstata_econometrics_engine
packages = {
    re.sub(r"[-_.]+", "-", d.metadata["Name"]).lower(): d.version
    for d in md.distributions()
    if d.metadata["Name"]
}
print(json.dumps({
    "duckdbVal": int(duck_val),
    "pyreadstatVersion": pyreadstat.__version__,
    "pypdfPages": len(reader.pages),
    "docxParaCount": len(doc.paragraphs),
    "detectedEncoding": cn_best.encoding if cn_best else "",
    "healthPayload": {"version": list(sys.version_info[:3]), "packages": packages},
}))`,
        { args: [JSON.stringify(Object.fromEntries(lockEntries)), probePdfPath], timeoutMs: 180_000 },
      )

      expect(pyImportCheck.duckdbVal).toBe(42)
      expect(pyImportCheck.pyreadstatVersion.length).toBeGreaterThan(0)
      expect(pyImportCheck.pypdfPages).toBe(1)
      expect(pyImportCheck.docxParaCount).toBe(1)
      expect(pyImportCheck.detectedEncoding.length).toBeGreaterThan(0)
      expect(pyImportCheck.healthPayload.packages.duckdb).toBe(lockEntries.get("duckdb")!)
      expect(pyImportCheck.healthPayload.packages.pyreadstat).toBe(lockEntries.get("pyreadstat")!)
      expect(pyImportCheck.healthPayload.packages.pypdf).toBe(lockEntries.get("pypdf")!)
      expect(pyImportCheck.healthPayload.packages["python-docx"]).toBe(lockEntries.get("python-docx")!)
      expect(pyImportCheck.healthPayload.packages["charset-normalizer"]).toBe(
        lockEntries.get("charset-normalizer")!,
      )

      // Verify Launcher runtime.ts probe script contains aliases & health prefix
      const runtimeSrc = readFileSync(path.join(KSH_ROOT, "packages/launcher/src/runtime.ts"), "utf8")
      expect(runtimeSrc).toContain("KILLSTATA_RUNTIME_HEALTH=")
      expect(runtimeSrc).toContain("python-docx")
      expect(runtimeSrc).toContain("charset-normalizer")

      // Verify research-packages corePackages matches requirements.lock
      const rpMod = await import(path.join(KSH_ROOT, "apps/gateway/src/research-packages.ts"))
      const handler = rpMod.createResearchPackagesHandler({
        pythonBin: PYTHON_BIN,
        harnessRoot: KSH_ROOT,
        engineDir: path.join(KSH_ROOT, "engine"),
        workspace: { root: sandbox.dataDir, pydeps: path.join(sandbox.dataDir, "pydeps") },
      })
      const listed = handler.list("ws-probe")
      for (const [pkg, ver] of lockEntries.entries()) {
        expect(listed.corePackages[pkg]).toBe(ver)
      }

      // Verify release-win.ts and docs/install.md sync with requirements.lock count
      const releaseWinSrc = readFileSync(path.join(KSH_ROOT, "scripts/release-win.ts"), "utf8")
      expect(releaseWinSrc).toContain("requirements.lock")
      expect(releaseWinSrc).toContain("win_amd64")
      const installDoc = readFileSync(path.join(KSH_ROOT, "docs/install.md"), "utf8")
      expect(installDoc).toContain(`${lockEntries.size} `)
    } finally {
      await sandbox.cleanup()
    }
  }, 210_000)

  test("U-T1-R1-03: SDK feature operators (lag/lead/diff/demean/standardize/winsor/fe_encode/interact) and SampleFlow preserve row order, index, and group isolation", async () => {
    const sandbox = createUpgradeSandbox("u-t1-r1-03-sdk-features")
    try {
      const out = await runIsolatedPythonJson<{
        mutatedOriginal: boolean
        indexPreserved: boolean
        lagA2020IsNull: boolean
        lagA2021: number
        lagB2020IsNull: boolean
        leadA2022IsNull: boolean
        leadA2021: number
        diffA2021: number
        diffB2020IsNull: boolean
        demeanGroupAMeanAbs: number
        demeanGroupBMeanAbs: number
        stdMeanAbs: number
        stdStdDiff: number
        winsorOutlierClipped: boolean
        winsorInteriorUnchanged: boolean
        feCodesDistinct: number
        interactMatches: boolean
        flowStart: number
        flowFinal: number
        flowStepsCount: number
        flowFileValid: boolean
      }>(
        sandbox,
        `import json, math, pathlib, tempfile
import numpy as np
import pandas as pd
from killstata_econometrics_engine import research
from killstata_econometrics_engine.ledger import SampleFlow as LedgerSampleFlow
from killstata_econometrics_engine.research import (
    lag,
    lead,
    diff,
    within_demean,
    standardize,
    winsorize,
    industry_year_fe,
    interact,
)
SampleFlow = getattr(research, "SampleFlow", LedgerSampleFlow)

# Unsorted rows & custom non-contiguous index to verify Copy-on-Write + group isolation + index preservation
df = pd.DataFrame(
    {
        "entity": ["B", "A", "B", "A", "A", "B"],
        "year": [2021, 2022, 2020, 2020, 2021, 2022],
        "x": [20.0, 30.0, 100.0, 10.0, 15.0, 25.0],
        "z": [2.0, 3.0, 4.0, 1.5, 2.5, 5.0],
        "outlier_col": [1.0, 2.0, 3.0, 4.0, 5.0, 1000.0],
    },
    index=[101, 102, 103, 104, 105, 106],
)
orig_copy = df.copy(deep=True)

df_lag = lag(df, "x", 1, by="entity", time="year")
df_lead = lead(df, "x", 1, by="entity", time="year")
df_diff = diff(df, "x", 1, by="entity", time="year")
df_dm = within_demean(df, "x", by="entity")
df_std = standardize(df, "x")
df_win = winsorize(df, "outlier_col", lower=0.1, upper=0.15)
df_fe = industry_year_fe(df, "entity", "year", encode_int=True)
df_int = interact(df, "x", "z")

mutated = not df.equals(orig_copy)
index_ok = (
    list(df_lag.index) == list(df.index)
    and list(df_dm.index) == list(df.index)
    and list(df_win.index) == list(df.index)
)

# Locate lag/lead/diff columns (either in-place new column or returned Series/DataFrame)
def extract_new_col(res, prefix: str, base: str):
    if isinstance(res, pd.Series):
        return res
    new_cols = [c for c in res.columns if c not in df.columns]
    if len(new_cols) == 1:
        return res[new_cols[0]]
    for cand in (f"{prefix}_{base}", f"{base}_{prefix}", base):
        if cand in res.columns and (cand != base or not res[cand].equals(df[base])):
            return res[cand]
    raise KeyError(f"Cannot locate {prefix} output column in {list(res.columns)}")

s_lag = extract_new_col(df_lag, "lag", "x")
s_lead = extract_new_col(df_lead, "lead", "x")
s_diff = extract_new_col(df_diff, "diff", "x")
s_dm = extract_new_col(df_dm, "demean", "x")
s_std = extract_new_col(df_std, "std", "x")
s_win = extract_new_col(df_win, "winsor", "outlier_col")
s_fe = extract_new_col(df_fe, "fe", "entity")
s_int = extract_new_col(df_int, "interact", "x")

# Row 104 is A-2020, Row 105 is A-2021, Row 102 is A-2022
# Row 103 is B-2020, Row 101 is B-2021, Row 106 is B-2022
a_mask = df["entity"] == "A"
b_mask = df["entity"] == "B"

with tempfile.TemporaryDirectory() as td:
    flow_path = pathlib.Path(td) / "sample_flow.json"
    flow = SampleFlow(df, "synthetic_panel.csv", root=td)
    clean = flow.keep(df, df["x"] < 50.0, "Drop extreme x >= 50")
    flow.save(flow_path)
    saved_flow = json.loads(flow_path.read_text(encoding="utf-8"))

print(json.dumps({
    "mutatedOriginal": bool(mutated),
    "indexPreserved": bool(index_ok),
    "lagA2020IsNull": bool(pd.isna(s_lag.loc[104])),
    "lagA2021": float(s_lag.loc[105]),
    "lagB2020IsNull": bool(pd.isna(s_lag.loc[103])),
    "leadA2022IsNull": bool(pd.isna(s_lead.loc[102])),
    "leadA2021": float(s_lead.loc[105]),
    "diffA2021": float(s_diff.loc[105]),
    "diffB2020IsNull": bool(pd.isna(s_diff.loc[103])),
    "demeanGroupAMeanAbs": float(abs(s_dm.loc[a_mask].mean())),
    "demeanGroupBMeanAbs": float(abs(s_dm.loc[b_mask].mean())),
    "stdMeanAbs": float(abs(s_std.mean())),
    "stdStdDiff": float(abs(s_std.std(ddof=1) - 1.0)),
    "winsorOutlierClipped": bool(float(s_win.loc[106]) < 1000.0),
    "winsorInteriorUnchanged": bool(math.isclose(float(s_win.loc[104]), 4.0, abs_tol=1e-9)),
    "feCodesDistinct": int(s_fe.nunique()),
    "interactMatches": bool(np.allclose(s_int.to_numpy(dtype=float), (df["x"] * df["z"]).to_numpy(dtype=float))),
    "flowStart": int(saved_flow["startRows"]),
    "flowFinal": int(saved_flow["finalRows"]),
    "flowStepsCount": len(saved_flow["steps"]),
    "flowFileValid": saved_flow["schema"] == "sample_flow" and len(clean) == saved_flow["finalRows"],
}))`,
      )

      expect(out.mutatedOriginal).toBe(false)
      expect(out.indexPreserved).toBe(true)
      expect(out.lagA2020IsNull).toBe(true)
      expect(out.lagA2021).toBe(10.0)
      expect(out.lagB2020IsNull).toBe(true)
      expect(out.leadA2022IsNull).toBe(true)
      expect(out.leadA2021).toBe(30.0)
      expect(out.diffA2021).toBe(5.0)
      expect(out.diffB2020IsNull).toBe(true)
      expect(out.demeanGroupAMeanAbs).toBeLessThan(1e-12)
      expect(out.demeanGroupBMeanAbs).toBeLessThan(1e-12)
      expect(out.stdMeanAbs).toBeLessThan(1e-12)
      expect(out.stdStdDiff).toBeLessThan(1e-12)
      expect(out.winsorOutlierClipped).toBe(true)
      expect(out.winsorInteriorUnchanged).toBe(true)
      expect(out.feCodesDistinct).toBe(6)
      expect(out.interactMatches).toBe(true)
      expect(out.flowStart).toBe(6)
      expect(out.flowFinal).toBe(5)
      expect(out.flowStepsCount).toBe(1)
      expect(out.flowFileValid).toBe(true)
    } finally {
      await sandbox.cleanup()
    }
  }, 60_000)

  test("U-T1-R1-04: SDK econometric operators (OLS/FE, IV, RDD, Staggered DID, PSM-AIPW, Discrete, Panel) pass <1e-6 dual verification and e.md registration", async () => {
    const eMdText = readFileSync(path.join(REPO_ROOT, "e.md"), "utf8")
    expect(eMdText).toContain("sdk_features")
    expect(eMdText).toContain("sdk_econometrics")

    const sandbox = createUpgradeSandbox("u-t1-r1-04-sdk-econ")
    try {
      const res = await runIsolatedPythonJson<{
        familiesChecked: string[]
        oracleBackedCount: number
        maxDualDiff: number
        allVerified: boolean
        reSanityPassed: boolean
        reVerified: boolean
      }>(
        sandbox,
        `import json
import numpy as np
import pandas as pd
from killstata_econometrics_engine import research

# Verify core SDK econometric operators & dual_verify exist on research / sdk_econometrics
from killstata_econometrics_engine import sdk_econometrics

rng = np.random.default_rng(20261201)

# 1. Panel / FE / OLS dataset
n_firms, n_years = 20, 6
rows = []
for f in range(1, n_firms + 1):
    fe_f = f * 0.4
    cohort = 2021 if f <= 7 else (2022 if f <= 14 else 0)
    for t in range(2019, 2019 + n_years):
        treat = 1 if (cohort > 0 and t >= cohort) else 0
        z = rng.normal(0.0, 1.0)
        x = 0.7 * z + rng.normal(0.0, 0.5)
        u = rng.normal(0.0, 0.3)
        y = 1.5 * treat + 2.0 * x + fe_f + (t - 2019) * 0.2 + u
        y_bin = 1 if (0.5 * x - 0.3 + rng.normal(0.0, 0.6)) > 0 else 0
        rows.append({
            "firm": f, "year": t, "cohort": cohort, "treat": treat,
            "rel_time": float(t - cohort) if cohort > 0 else float("-inf"),
            "x": x, "z": z, "w": rng.normal(0.0, 1.0), "y": y, "y_bin": y_bin,
        })
panel_df = pd.DataFrame(rows)

# 2. Sharp RDD dataset
n_rd = 300
rv = rng.uniform(-10.0, 10.0, size=n_rd)
rd_treat = (rv >= 0).astype(int)
rd_y = 2.0 + 3.2 * rd_treat + 0.4 * rv + rng.normal(0.0, 0.5, size=n_rd)
rd_df = pd.DataFrame({"rv": rv, "y": rd_y})

# 3. PSM / AIPW cross-section dataset
n_psm = 240
c1 = rng.normal(0.0, 1.0, size=n_psm)
c2 = rng.uniform(-1.0, 1.0, size=n_psm)
p_treat = 1.0 / (1.0 + np.exp(-(0.6 * c1 - 0.4 * c2)))
t_psm = rng.binomial(1, p_treat)
y_psm = 1.0 + 2.2 * t_psm + 0.9 * c1 + 0.5 * c2 + rng.normal(0.0, 0.4, size=n_psm)
psm_df = pd.DataFrame({"unit_id": np.arange(n_psm), "t": t_psm, "y": y_psm, "c1": c1, "c2": c2})

checked = []

ols_res = sdk_econometrics.fit_ols(panel_df, "y", ["x"], controls=["w"])
ols_chk = sdk_econometrics.dual_verify(ols_res, panel_df)
checked.append("ols")

fe_res = sdk_econometrics.fit_fe(panel_df, "y", ["x"], controls=["w"], fe=["firm", "year"], cluster="firm")
fe_chk = sdk_econometrics.dual_verify(fe_res, panel_df)
checked.append("fe")

iv_res = sdk_econometrics.fit_iv_2sls(panel_df, "y", ["x"], ["z"], controls=["w"])
iv_chk = sdk_econometrics.dual_verify(iv_res, panel_df)
checked.append("iv")

rdd_res = sdk_econometrics.fit_rdd(rd_df, "y", "rv", cutoff=0.0)
rdd_chk = sdk_econometrics.dual_verify(rdd_res, rd_df)
checked.append("rdd")

did_res = sdk_econometrics.fit_staggered_did(panel_df, "y", "firm", "year", estimator="did2s", treatment="treat", rel_time="rel_time", cluster="firm")
did_chk = sdk_econometrics.dual_verify(did_res, panel_df)
checked.append("staggered_did")

aipw_res = sdk_econometrics.fit_psm_aipw(psm_df, "y", "t", ["c1", "c2"], estimator="aipw", unit="unit_id")
aipw_chk = sdk_econometrics.dual_verify(aipw_res, psm_df)
checked.append("psm_aipw")

logit_res = sdk_econometrics.fit_discrete_count(panel_df, "y_bin", ["x", "w"], model_type="logit")
logit_chk = sdk_econometrics.dual_verify(logit_res, panel_df)
checked.append("discrete")

fd_res = sdk_econometrics.fit_panel(panel_df, "y", ["x", "w"], entity="firm", time="year", model_type="fd")
fd_chk = sdk_econometrics.dual_verify(fd_res, panel_df)
checked.append("panel_fd")

re_res = sdk_econometrics.fit_panel(panel_df, "y", ["x", "w"], entity="firm", time="year", model_type="re")
re_chk = sdk_econometrics.dual_verify(re_res, panel_df)
checked.append("panel_re")

oracle_checks = [
    ("ols", ols_chk),
    ("fe", fe_chk),
    ("iv", iv_chk),
    ("rdd", rdd_chk),
    ("did2s", did_chk),
    ("aipw", aipw_chk),
    ("logit", logit_chk),
    ("fd", fd_chk),
]
oracle_diffs = []
for name, chk in oracle_checks:
    assert chk.get("verified") or chk.get("matched"), f"{name} not verified: {chk}"
    diff_val = chk.get("max_abs_diff")
    assert diff_val is not None, f"{name} returned max_abs_diff=None (missing Oracle): {chk}"
    diff_f = float(diff_val)
    assert diff_f < 1e-6, f"{name} max_abs_diff={diff_f} >= 1e-6"
    oracle_diffs.append(diff_f)

re_sanity_ok = bool(re_chk.get("sanity", {}).get("passed") is True)
re_verified_ok = bool(re_chk.get("verified") is True)
assert re_sanity_ok, f"panel_re sanity check failed: {re_chk}"
assert re_verified_ok, f"panel_re verified check failed: {re_chk}"
assert hasattr(research, "sun_abraham_es")

print(json.dumps({
    "familiesChecked": checked,
    "oracleBackedCount": len(oracle_diffs),
    "maxDualDiff": max(oracle_diffs),
    "allVerified": True,
    "reSanityPassed": re_sanity_ok,
    "reVerified": re_verified_ok,
}))`,
        { timeoutMs: 180_000 },
      )

      expect(res.familiesChecked).toEqual([
        "ols",
        "fe",
        "iv",
        "rdd",
        "staggered_did",
        "psm_aipw",
        "discrete",
        "panel_fd",
        "panel_re",
      ])
      expect(res.oracleBackedCount).toBeGreaterThanOrEqual(8)
      expect(res.allVerified).toBe(true)
      expect(res.reSanityPassed).toBe(true)
      expect(res.reVerified).toBe(true)
      expect(res.maxDualDiff).toBeLessThan(1e-6)
    } finally {
      await sandbox.cleanup()
    }
  }, 210_000)

  test("U-T1-R1-05: Managed E2E run completes cleanly on upgraded pyfixest with verified provenance and SampleFlow", async () => {
    const mock = startMockLlmServer({
      models: [{ id: "deepseek-flash", name: "DeepSeek-V4.1-Flash", context_window: 1048576 }],
    })
    const sandbox = createUpgradeSandbox("u-t1-r1-05-managed-e2e", {
      extraEnv: {
        UPSTREAM_BASE_URL: mock.baseUrlV1,
        DEEPSEEK_API_KEY: "sk-u-t1-r1-05-synthetic-key",
      },
    })
    const gw = await startOpaqueGateway(sandbox)
    let wsHandle: Awaited<ReturnType<typeof createWorkspaceAndWaitReady>> | null = null
    try {
      wsHandle = await createWorkspaceAndWaitReady(gw, "U-T1-R1-05 Managed PyFixest")
      const wsId = wsHandle.workspace.id

      const csvLines = ["firm_id,year,x,y"]
      for (let f = 1; f <= 8; f++) {
        for (const yr of [2020, 2021, 2022, 2023]) {
          const x = f * 0.6 + (yr - 2020) * 0.9 + ((f * yr) % 4) * 0.25
          const y = 3.0 * x + f * 1.5 + (yr - 2020) * 0.4 + ((f + yr) % 3) * 0.05
          csvLines.push(`${f},${yr},${x.toFixed(6)},${y.toFixed(6)}`)
        }
      }
      await uploadInputFile(gw, wsId, "panel.csv", csvLines.join("\n") + "\n")

      const { threadId } = await createThreadAndSpec(gw, wsId, { profile: "managed" })

      let step = 0
      let confirmedSpecId = ""
      let runOutput: any = null

      mock.enqueue(
        () => {
          step++
          return {
            type: "tool_call",
            name: "research_inspect",
            arguments: { action: "files" },
          }
        },
        () => {
          step++
          return {
            type: "tool_call",
            name: "research_spec",
            arguments: {
              dependent: "y",
              explanatory: ["x"],
              controls: [],
              sample: "panel.csv 全量 32 行企业年度面板",
              fixedEffects: ["firm_id", "year"],
              clusterBy: ["firm_id"],
              inference: "按 firm_id 聚类稳健标准误 CRV1",
              identification: "双向固定效应估计",
              execution: {
                version: 1,
                reads: [{ name: "panel", inputName: "panel.csv" }],
                steps: [],
                data: "panel",
                model: {
                  engine: "pyfixest.feols",
                  intercept: true,
                  weights: null,
                  vcov: "CRV1",
                  ssc: { k_adj: true, k_fixef: "full", G_adj: true, G_df: "min" },
                  fixef_rm: "singleton",
                  collin_tol: 1e-10,
                },
              },
            },
          }
        },
        (record) => {
          const msgs = Array.isArray((record.body as any)?.messages)
            ? ((record.body as any).messages as Array<{ role?: string; content?: string }>)
            : []
          const lastTool = [...msgs].reverse().find((m) => m.role === "tool")?.content ?? ""
          const parsed = JSON.parse(lastTool) as { confirmed?: boolean; specId?: string }
          expect(parsed.confirmed).toBe(true)
          confirmedSpecId = parsed.specId!
          step++
          return {
            type: "tool_call",
            name: "research_run",
            arguments: { specId: confirmedSpecId },
          }
        },
        (record) => {
          const msgs = Array.isArray((record.body as any)?.messages)
            ? ((record.body as any).messages as Array<{ role?: string; content?: string }>)
            : []
          const lastTool = [...msgs].reverse().find((m) => m.role === "tool")?.content ?? ""
          try {
            runOutput = JSON.parse(lastTool)
          } catch {
            throw new Error(`research_run returned non-JSON tool output: ${lastTool}`)
          }
          if (runOutput.status !== "completed") {
            throw new Error(`research_run did not complete: ${lastTool}`)
          }
          step++
          const artifactPaths = Array.isArray(runOutput.artifacts)
            ? runOutput.artifacts.map((a: any) => a.path)
            : [runOutput.result.path]
          return {
            type: "tool_call",
            name: "research_deliver",
            arguments: {
              title: "升级版 pyfixest 受管 FE 交付",
              summary: "双向固定效应估计及独立复算验证",
              runId: runOutput.runId,
              mainResult: runOutput.result.path,
              files: artifactPaths,
              method: { kind: "panel_fe", implementation: "library", library: "pyfixest.feols" },
            },
          }
        },
        (record) => {
          const msgs = Array.isArray((record.body as any)?.messages)
            ? ((record.body as any).messages as Array<{ role?: string; content?: string }>)
            : []
          const lastTool = [...msgs].reverse().find((m) => m.role === "tool")?.content ?? ""
          const deliverReply = JSON.parse(lastTool)
          expect(deliverReply.reproduction?.status).toBe("reproduced")
          step++
          return {
            type: "text",
            text: "已完成升级版 pyfixest 受管估计与正式交付。",
          }
        },
      )

      const turnRes = await runMockedTurnWithSpec(
        gw,
        wsHandle.sse,
        wsId,
        threadId,
        "请在严格受管模式下对 panel.csv 进行双向固定效应估计并交付。",
        {
          timeoutMs: 120_000,
          onInteraction: () => ({
            kind: "answers",
            answers: { spec: ["确认，按此规格执行"] },
          }),
        },
      )

      expect(turnRes.status).toBe("completed")
      expect(step).toBe(5)

      const deliveries = await getDeliveries(gw, wsId)
      expect(deliveries.length).toBe(1)
      const delivery = deliveries[0]
      expect(delivery.provenance).toBe("managed")
      expect(delivery.verification).toBe("verified")
      expect(delivery.reproduction?.status).toBe("reproduced")
      const filePaths = (delivery.files as Array<{ path: string }>).map((f) => f.path)
      expect(filePaths.some((p) => p.endsWith("model.result.json"))).toBe(true)
      expect(filePaths.some((p) => p.endsWith("run.observed.json"))).toBe(true)
      const sfEvidence = Array.isArray(delivery.ledger?.evidence)
        ? delivery.ledger.evidence.find((e: any) => e?.name === "sample_flow")
        : undefined
      expect(sfEvidence?.status).toBe("present")

      const coefEst = Number(runOutput.resultSummary?.coefficients?.[0]?.estimate)
      expect(Math.abs(coefEst - 3.0)).toBeLessThan(0.05)

      // Check launcher CLI sanity doesn't regress
      expect(existsSync(path.join(KSH_ROOT, "packages/launcher/src/cli.ts"))).toBe(true)
      void runCmd
    } finally {
      if (wsHandle) await wsHandle.close()
      await gw.stop()
      await sandbox.cleanup()
      mock.stop()
    }
  }, 150_000)
})
