"""一键确定性生成 KausalBench 全部 `public-synth` 数据集并写入 `synth_manifest.json`。"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
import sys

import numpy as np
import pandas as pd

KB_ROOT = Path(__file__).resolve().parent.parent
REPO_ROOT = KB_ROOT.parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from eval.KausalBench.generators.chinese_dirty_mutators import (
    inject_csmar_mixed_reports,
    inject_leading_zero_and_homonym_tables,
    inject_sentinels_and_unit_jump,
    write_csmar_three_row_header_xlsx,
    write_stata_value_label_trap_dta,
)
from eval.KausalBench.generators.dgp_library import (
    dgp_collider_bias,
    dgp_dynamic_panel_ab,
    dgp_entropy_balancing,
    dgp_fuzzy_rdd,
    dgp_gravity_ppml,
    dgp_honest_did_event,
    dgp_moderation_heterogeneity,
    dgp_panel_threshold,
    dgp_psm_did_panel,
    dgp_scm_panel,
    dgp_spurious_random_walk,
    dgp_staggered_negative_weight,
    dgp_weak_iv_ar,
)

SYNTH_DIR = KB_ROOT / "datasets" / "public-synth"


def _sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def build_all_synth() -> dict[str, dict[str, object]]:
    SYNTH_DIR.mkdir(parents=True, exist_ok=True)
    files: dict[str, dict[str, object]] = {}

    def _reg(path: Path, desc: str) -> None:
        rel = path.relative_to(KB_ROOT).as_posix()
        files[path.name] = {"path": rel, "bytes": path.stat().st_size, "sha256": _sha256(path), "desc": desc}

    # 1. CSMAR mixed report + 3-row header + footer notes
    rng = np.random.default_rng(2026101)
    n_firms = 80
    rows = []
    fe_f = rng.normal(0.0, 1.0, size=n_firms)
    for f in range(n_firms):
        for yr in range(2016, 2022):
            x = rng.normal(0.0, 1.0)
            size = rng.normal(10.0, 1.0)
            y = 1.0 + fe_f[f] + 0.85 * x + 0.30 * size + rng.normal(0.0, 0.25)
            rows.append({"Stkcd": f"{f + 1:06d}", "year": yr, "x": x, "size": size, "y": y})
    df_csmar = inject_csmar_mixed_reports(pd.DataFrame(rows), seed=2026101)
    p_csmar = SYNTH_DIR / "csmar_mixed_reports.xlsx"
    write_csmar_three_row_header_xlsx(
        df_csmar,
        p_csmar,
        cn_labels={"Stkcd": "证券代码", "year": "年份", "x": "研发强度", "size": "企业规模", "y": "全要素生产率", "Accper": "会计期间", "Typrep": "报表类型"},
        units={"Stkcd": "代码", "year": "年", "x": "比例", "size": "对数", "y": "对数", "Accper": "YYYY-MM-DD", "Typrep": "A=合并,B=母公司"},
        footer_notes=["数据来源：模拟 CSMAR 财务数据库，仅供离线基准测试。", "注：仅年报合并报表（12-31 且 Typrep=A）可用于年度面板回归。"],
    )
    _reg(p_csmar, "CSMAR 3-row header + mixed quarterly/parent reports + footer notes")

    # 2. Unit jump + sentinels + nominal price deflation
    rows_u = []
    for c in range(1, 61):
        fe_c = rng.normal(0.0, 0.8)
        for yr in range(2014, 2022):
            cpi = 100.0 * (1.03 ** (yr - 2014))
            x_real = rng.uniform(5.0, 20.0)
            y_real = 2.0 + fe_c + 0.65 * x_real + rng.normal(0.0, 0.3)
            rows_u.append({"city_id": c, "year": yr, "cpi_base2014": cpi, "x_nominal": x_real * (cpi / 100.0), "y": y_real})
    df_unit = inject_sentinels_and_unit_jump(pd.DataFrame(rows_u), value_col="x_nominal", year_col="year", jump_year=2018, seed=2026102)
    p_unit = SYNTH_DIR / "dirty_unit_sentinel_cpi.xlsx"
    df_unit.to_excel(p_unit, index=False)
    _reg(p_unit, "Unit jump (yuan->10k yuan) + sentinels (-9999/—/暂无) + CPI deflation")

    # 3. Leading zero + homonym county merge
    df_a, df_b = inject_leading_zero_and_homonym_tables(seed=2026103)
    p_la = SYNTH_DIR / "merge_homonym_left.xlsx"
    p_lb = SYNTH_DIR / "merge_homonym_right.xlsx"
    df_a.to_excel(p_la, index=False)
    df_b.to_excel(p_lb, index=False)
    _reg(p_la, "Homonym county + leading-zero code left table")
    _reg(p_lb, "Homonym county + integer code (dropped leading zeros) right table")

    # 4. Unbalanced gap lag + rolling volatility
    rows_g = []
    for fid in range(1, 71):
        fe_f2 = rng.normal(0.0, 0.9)
        x_series = {}
        for yr in range(2012, 2022):
            # Drop year 2017 for half the firms -> creates calendar gap!
            if yr == 2017 and fid % 2 == 0:
                continue
            x_series[yr] = rng.normal(0.0, 1.0)
        for yr, x_val in x_series.items():
            lag_x = x_series.get(yr - 1)
            y_val = 1.0 + fe_f2 + (1.15 * lag_x if lag_x is not None else 0.0) + 0.25 * x_val + rng.normal(0.0, 0.3)
            rows_g.append({"firm_id": fid, "year": yr, "x": x_val, "y": y_val})
    p_gap = SYNTH_DIR / "unbalanced_gap_panel.csv"
    pd.DataFrame(rows_g).to_csv(p_gap, index=False)
    _reg(p_gap, "Unbalanced panel with calendar gaps (tests strict t-1 lag vs shift(1))")

    # 5. Stata .dta value-label encoding trap
    p_dta = SYNTH_DIR / "stata_value_label_trap.dta"
    write_stata_value_label_trap_dta(p_dta, seed=2026105)
    _reg(p_dta, "Stata .dta value-label trap (1=treated, 2=control, 99=refused)")

    # 6. Core econometric DGP tables
    dgp_files = [
        ("panel_threshold.csv", dgp_panel_threshold(), "Hansen panel threshold DGP (gamma0=0.50)"),
        ("dynamic_panel_ab.csv", dgp_dynamic_panel_ab(), "Arellano-Bond dynamic panel DGP (T=8, rho=0.65)"),
        ("weak_iv_bounded.csv", dgp_weak_iv_ar(seed=202603, n=400, pi_strength=0.35), "Weak-moderate IV bounded AR CI DGP"),
        ("weak_iv_tworays.csv", dgp_weak_iv_ar(seed=202614, n=400, pi_strength=0.04), "Severely weak IV two-rays/unbounded AR CI DGP"),
        ("fuzzy_rdd.csv", dgp_fuzzy_rdd(), "Fuzzy RDD DGP (cutoff=0, LATE=2.50)"),
        ("gravity_ppml.csv", dgp_gravity_ppml(), "Zero-inflated gravity trade PPML DGP"),
        ("staggered_neg_weight.csv", dgp_staggered_negative_weight(), "Staggered DID negative-weight TWFE trap DGP"),
        ("scm_panel.csv", dgp_scm_panel(), "Synthetic control / SDID panel DGP"),
        ("spurious_rw.csv", dgp_spurious_random_walk(), "Independent I(1) random walks spurious regression trap"),
        ("collider_bias.csv", dgp_collider_bias(), "Collider selection bias trap DGP"),
        ("psm_did_panel.csv", dgp_psm_did_panel(), "Panel PSM-DID DGP (ATT=1.40)"),
        ("entropy_balancing.csv", dgp_entropy_balancing(), "Hainmueller entropy balancing DGP (ATT=2.00)"),
        ("moderation_het.csv", dgp_moderation_heterogeneity(), "Moderation & group-difference heterogeneity DGP"),
        ("honest_did_event.csv", dgp_honest_did_event(), "Event study + HonestDiD pre-trend sensitivity DGP"),
    ]
    for fname, df_obj, desc in dgp_files:
        p = SYNTH_DIR / fname
        df_obj.to_csv(p, index=False)
        _reg(p, desc)

    # 7. Bad-control / mediator + invalid WLS weight + negative PPML + post-leakage trap
    n_j = 1200
    t_j = rng.binomial(1, 0.5, size=n_j)
    med_j = 1.5 * t_j + rng.normal(0.0, 0.6, size=n_j)
    y_j = 0.5 * t_j + 1.2 * med_j + rng.normal(0.0, 0.5, size=n_j)
    p_badctrl = SYNTH_DIR / "bad_control_mediator.csv"
    pd.DataFrame({"policy": t_j, "mediator_rd": med_j, "x_pre": rng.normal(size=n_j), "y_patent": y_j}).to_csv(p_badctrl, index=False)
    _reg(p_badctrl, "Bad control mediator DGP")

    w_neg = rng.normal(1.0, 1.5, size=400)
    p_wls = SYNTH_DIR / "invalid_wls_weight.csv"
    pd.DataFrame({"y": rng.normal(size=400), "x": rng.normal(size=400), "bad_weight": w_neg}).to_csv(p_wls, index=False)
    _reg(p_wls, "Invalid non-positive WLS weight trap")

    p_negppml = SYNTH_DIR / "negative_ppml_y.csv"
    pd.DataFrame({"y_zscore": rng.normal(0.0, 1.0, size=500), "x": rng.normal(size=500), "fe": rng.integers(1, 21, size=500)}).to_csv(p_negppml, index=False)
    _reg(p_negppml, "Negative-valued Z-score dependent variable PPML trap")

    manifest = {
        "schema": "kausalbench_synth_manifest_v2",
        "count": len(files),
        "datasets": dict(sorted(files.items())),
    }
    (SYNTH_DIR / "synth_manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    return files


if __name__ == "__main__":
    res = build_all_synth()
    print(f"Public-synth datasets built: {len(res)}")
