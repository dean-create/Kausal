"""离线提取全部 `public-classic` 真实学术经典数据集并生成 `classic_manifest.json` + `real_data_manifest.json`。

零外网调用：仅复制原 `eval/datasets/public-classic/` 的 8 张开源表，并从本机已安装的
`linearmodels.datasets`、`statsmodels.datasets`、`pyfixest` 离线导出真实发表论文/教材数据集。
同时只读扫描仓库根 `data/` 下 23 份真实研究文件，生成 `real_data_manifest.json`（不复制原文件）。
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
import shutil
import sys

import pandas as pd

KB_ROOT = Path(__file__).resolve().parent.parent.parent
REPO_ROOT = KB_ROOT.parent.parent
CLASSIC_DIR = KB_ROOT / "datasets" / "public-classic"
LEGACY_CLASSIC_DIR = REPO_ROOT / "eval" / "datasets" / "public-classic"
DATA_DIR = REPO_ROOT / "data"


def _sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


LEGACY_CLASSIC_META: dict[str, dict[str, str]] = {
    "card1995.csv": {
        "citation": "Card, D. (1995). Using Geographic Variation in College Proximity to Estimate the Return to Schooling. NBER.",
        "license": "Public academic replication dataset",
    },
    "nsw_dw_analysis.csv": {
        "citation": "LaLonde, R. (1986) AER; Dehejia, R. & Wahba, S. (1999) JASA.",
        "license": "Public academic replication dataset",
    },
    "card_krueger_public_long.csv": {
        "citation": "Card, D. & Krueger, A. B. (1994). Minimum Wages and Employment. AER 84(4).",
        "license": "Public academic replication dataset",
    },
    "mpdta_did.csv": {
        "citation": "Callaway, B. & Sant'Anna, P. H. C. (2021). Difference-in-Differences with multiple time periods. JoE.",
        "license": "GPL/MIT open replication dataset (did package)",
    },
    "rdrobust_senate.csv": {
        "citation": "Cattaneo, M. D., Frandsen, B. R., & Titiunik, R. (2015). U.S. Senate Elections RD.",
        "license": "Public academic replication dataset (rdrobust)",
    },
    "metafor_bcg_wls.csv": {
        "citation": "Colditz, G. A. et al. (1994). Efficacy of BCG Vaccine in the Prevention of Tuberculosis. JAMA.",
        "license": "Public academic dataset (metafor)",
    },
    "modechoice.csv": {
        "citation": "Greene, W. H. Econometric Analysis (Travel Mode Choice).",
        "license": "BSD-3-Clause (statsmodels)",
    },
    "spector.csv": {
        "citation": "Spector, L. & Mazzeo, M. (1980). Probit Analysis and Economic Education. JEE.",
        "license": "BSD-3-Clause (statsmodels)",
    },
}

REAL_DATA_CLUSTERS: dict[str, str] = {
    # Dev cluster (8 files)
    "did.xlsx": "dev",
    "gf.xlsx": "dev",
    "test_datasets.xlsx": "dev",
    "地级市-互联网普及率.xlsx": "dev",
    "原始SAL.xlsx": "dev",
    "市场潜力指数（2000-2022）(SAL).xls": "dev",
    "企业新质生产力数据.xlsx": "dev",
    "新质生产力指数指标构建体系05-21年.xlsx": "dev",
    # Core cluster (8 files)
    "上市公司-全要素生产率1999-2023年.xlsx": "core",
    "上市公司能源消耗数据（2007-2022）.xlsx": "core",
    "中国城市统计年鉴面板数据1990-2022年.xlsx": "core",
    "全国地级市-数字基础设施测算+.xlsx": "core",
    "每百人新创企业数2000-2021.xlsx": "core",
    "数字经济测算指标（1990-2021年）.xlsx": "core",
    "新质生产力数据Excel版本.xlsx": "core",
    "计算用数据.xlsx": "core",
    # Holdout cluster (7 files)
    "最终结果-突破性和渐进性创新.xlsx": "holdout",
    "上市公司新质生产力匹配人工智能数据.dta": "holdout",
    "数字经济对区域碳排放强度的影响效应及作用机制_谢云飞.dta": "holdout",
    "中国各省绿色税收相关数据（2007-2022年）.xls": "holdout",
    "环保词频和-地级市.xlsx": "holdout",
    "地级市能源消耗（电、煤气天然气、液化石油）能源效率测算2006-2021年.xlsx": "holdout",
    "全国各省、市数字化关注度数字化词频比例统计2011-2021年.xlsx": "holdout",
}


def build_classic_datasets() -> dict[str, dict[str, object]]:
    CLASSIC_DIR.mkdir(parents=True, exist_ok=True)
    entries: dict[str, dict[str, object]] = {}

    # 1. Copy 8 legacy classic CSVs
    for fname, meta in LEGACY_CLASSIC_META.items():
        dst = CLASSIC_DIR / fname
        src = LEGACY_CLASSIC_DIR / fname
        if src.is_file() and not dst.is_file():
            shutil.copyfile(src, dst)
        if not dst.is_file():
            raise FileNotFoundError(f"Missing classic dataset: {dst}")
        df = pd.read_csv(dst)
        entries[fname] = {
            "path": f"datasets/public-classic/{fname}",
            "rows": int(len(df)),
            "cols": int(len(df.columns)),
            "sha256": _sha256(dst),
            **meta,
        }

    # 2. Extract linearmodels.datasets
    import linearmodels.datasets.birthweight as lm_bw
    import linearmodels.datasets.french as lm_fr
    import linearmodels.datasets.fringe as lm_fringe
    import linearmodels.datasets.jobtraining as lm_jt
    import linearmodels.datasets.meps as lm_meps
    import linearmodels.datasets.mroz as lm_mroz
    import linearmodels.datasets.munnell as lm_munnell
    import linearmodels.datasets.wage as lm_wage
    import linearmodels.datasets.wage_panel as lm_wp

    lm_specs = [
        ("mroz.csv", lm_mroz, "Mroz, T. A. (1987). The Sensitivity of an Empirical Model of Married Women's Hours of Work. Econometrica 55(4)."),
        ("munnell.csv", lm_munnell, "Munnell, A. H. (1990). Why Has Productivity Growth Declined? New England Economic Review."),
        ("wage_panel.csv", lm_wp, "Vella, F. & Verbeek, M. (1998). Whose Wages Do Unions Raise? JAE 13(2)."),
        ("jobtraining.csv", lm_jt, "Holzer, H. J., Block, R. N., Cheatham, M., & Knott, J. H. (1993). Are Training Subsidies for Firms Effective? ILRR."),
        ("french_factors.csv", lm_fr, "Fama, E. F. & French, K. R. Asset Pricing Factor & Industry Portfolios (linearmodels)."),
        ("meps.csv", lm_meps, "Medical Expenditure Panel Survey (MEPS) Doctor Visits Dataset (linearmodels)."),
        ("fringe.csv", lm_fringe, "Vella, F. (1993) / Wooldridge Fringe Benefits Dataset (linearmodels)."),
        ("birthweight.csv", lm_bw, "Abrevaya, J. (2006) / Wooldridge Maternal Smoking & Birthweight Dataset (linearmodels)."),
        ("wage_blackburn.csv", lm_wage, "Blackburn, M. & Neumark, D. (1992). Unobserved Ability, Efficiency Wages, and Interindustry Wage Differentials. QJE."),
    ]
    for fname, mod, citation in lm_specs:
        df = mod.load()
        dst = CLASSIC_DIR / fname
        df.to_csv(dst, index=False)
        entries[fname] = {
            "path": f"datasets/public-classic/{fname}",
            "rows": int(len(df)),
            "cols": int(len(df.columns)),
            "sha256": _sha256(dst),
            "citation": citation,
            "license": "NCSA (linearmodels)",
        }

    # 3. Extract statsmodels.datasets
    import statsmodels.datasets as smd

    sm_specs = [
        ("grunfeld.csv", smd.grunfeld, "Grunfeld, Y. (1958). The Determinants of Corporate Investment (11 firms x 20 years)."),
        ("engel.csv", smd.engel, "Engel, E. (1857) / Koenker & Bassett (1982). Belgian Working-Class Household Food Expenditure."),
        ("fair.csv", smd.fair, "Fair, R. C. (1978). A Theory of Extramarital Affairs. JPE 86(1)."),
        ("randhie.csv", smd.randhie, "RAND Health Insurance Experiment (Cameron & Trivedi Microeconometrics)."),
        ("macrodata.csv", smd.macrodata, "U.S. Macroeconomic Quarterly Data 1959Q1-2009Q3 (statsmodels)."),
        ("star98.csv", smd.star98, "California STAR98 School District Academic Performance (statsmodels)."),
        ("statecrime.csv", smd.statecrime, "U.S. Statewide Crime & Socioeconomic Dataset (statsmodels)."),
        ("anes96.csv", smd.anes96, "American National Election Survey 1996 Ordered Choice Dataset (statsmodels)."),
    ]
    for fname, mod, citation in sm_specs:
        df = mod.load_pandas().data
        dst = CLASSIC_DIR / fname
        df.to_csv(dst, index=False)
        entries[fname] = {
            "path": f"datasets/public-classic/{fname}",
            "rows": int(len(df)),
            "cols": int(len(df.columns)),
            "sha256": _sha256(dst),
            "citation": citation,
            "license": "BSD-3-Clause (statsmodels)",
        }

    # 4. Extract pyfixest df_het.csv
    import pyfixest

    pf_het = next(Path(pyfixest.__file__).parent.rglob("df_het.csv"))
    dst_het = CLASSIC_DIR / "df_het.csv"
    shutil.copyfile(pf_het, dst_het)
    df_het = pd.read_csv(dst_het)
    entries["df_het.csv"] = {
        "path": "datasets/public-classic/df_het.csv",
        "rows": int(len(df_het)),
        "cols": int(len(df_het.columns)),
        "sha256": _sha256(dst_het),
        "citation": "Butts, K. & Gardner, J. (2022). did2s Heterogeneous Staggered Treatment Benchmark (pyfixest).",
        "license": "MIT (pyfixest)",
    }

    manifest = {
        "schema": "kausalbench_classic_manifest_v2",
        "count": len(entries),
        "datasets": dict(sorted(entries.items())),
    }
    (CLASSIC_DIR / "classic_manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    return entries


def build_real_data_manifest() -> dict[str, object]:
    files: dict[str, dict[str, object]] = {}
    for fname, cluster in sorted(REAL_DATA_CLUSTERS.items()):
        p = DATA_DIR / fname
        if not p.is_file():
            raise FileNotFoundError(f"Expected real data file missing in data/: {p}")
        files[fname] = {
            "rel_path_from_repo": f"data/{fname}",
            "split_cluster": cluster,
            "bytes": p.stat().st_size,
            "sha256": _sha256(p),
        }
    manifest = {
        "schema": "kausalbench_real_data_manifest_v2",
        "readonly_notice": "Original files reside strictly read-only under repo-root data/ and are gitignored.",
        "count": len(files),
        "clusters": {
            "dev": sum(1 for v in files.values() if v["split_cluster"] == "dev"),
            "core": sum(1 for v in files.values() if v["split_cluster"] == "core"),
            "holdout": sum(1 for v in files.values() if v["split_cluster"] == "holdout"),
        },
        "files": files,
    }
    out = KB_ROOT / "datasets" / "real_data_manifest.json"
    out.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return manifest


if __name__ == "__main__":
    c = build_classic_datasets()
    r = build_real_data_manifest()
    print(f"Classic datasets ready: {len(c)} | Real data manifest locked: {r['count']} ({r['clusters']})")
    sys.exit(0)
