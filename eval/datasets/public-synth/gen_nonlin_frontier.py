"""Deterministic synthetic dataset generator for KillStata /eval/ nonlinear & frontier cases.

Generates 7 fixed-seed CSV datasets under `eval/datasets/public-synth/nonlin_frontier/`:
  - m12_fuzzy_rdd_class40.csv
  - m16_gravity_ppml.csv
  - m16_negbin_visits.csv
  - x02_synth_control.csv
  - x03_tobit_rd.csv
  - x04_heckman_wage.csv
  - x05_ordered_happiness.csv
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

import numpy as np
import pandas as pd

OUT_DIR = Path(__file__).resolve().parent / "nonlin_frontier"


def sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def gen_m12_fuzzy_rdd_class40() -> pd.DataFrame:
    """Calibrated Angrist-Lavy style class-size cutoff at 40 (Fuzzy RDD with school clustering)."""
    rng = np.random.default_rng(20260412)
    n_schools = 200
    cohorts_per_school = 8
    n = n_schools * cohorts_per_school

    school_id = np.repeat(np.arange(1, n_schools + 1), cohorts_per_school)
    school_re = np.repeat(rng.normal(0.0, 2.2, size=n_schools), cohorts_per_school)
    school_comply = np.repeat(rng.normal(0.0, 0.25, size=n_schools), cohorts_per_school)

    # Continuous 3-year rolling average grade enrollment centered around cutoff = 40.0
    enrollment = np.round(rng.uniform(16.0, 64.0, size=n), 2)
    xc = enrollment - 40.0
    above = (enrollment >= 40.0).astype(float)

    grade = rng.choice([4, 5], size=n)
    free_lunch_rate = np.round(np.clip(0.35 + 0.002 * xc + rng.normal(0.0, 0.12, size=n), 0.02, 0.95), 4)

    # Correlated unobserved ability u creates endogeneity in OLS
    ability_u = rng.normal(0.0, 1.0, size=n)

    # First stage: strong jump (~+0.62) in small_class probability at enrollment >= 40
    latent_d = (
        -1.05
        + 1.95 * above
        + 0.015 * xc
        + 0.55 * ability_u
        + school_comply
        + rng.normal(0.0, 0.65, size=n)
    )
    small_class = (latent_d > 0.0).astype(int)

    # True LATE = +6.5 points on math_score
    true_late = 6.5
    math_score = (
        68.0
        + true_late * small_class
        + 0.18 * xc
        - 0.0035 * (xc**2)
        - 6.0 * free_lunch_rate
        + 1.2 * (grade == 5)
        + 3.0 * ability_u
        + school_re
        + rng.normal(0.0, 3.2, size=n)
    )

    return pd.DataFrame(
        {
            "school_id": school_id,
            "grade": grade,
            "enrollment": enrollment,
            "small_class": small_class,
            "free_lunch_rate": free_lunch_rate,
            "math_score": np.round(math_score, 4),
        }
    )


def gen_m16_gravity_ppml() -> pd.DataFrame:
    """Gravity trade dataset with ~40% zeros and multiplicative heteroskedasticity (PPML vs log(y+1) OLS)."""
    rng = np.random.default_rng(20260416)
    n = 1500
    exporter_id = rng.integers(1, 41, size=n)
    importer_id = rng.integers(1, 41, size=n)
    # Avoid self-trade pairs deterministically
    same = exporter_id == importer_id
    importer_id[same] = (importer_id[same] % 40) + 1

    log_dist = np.round(rng.normal(7.5, 0.85, size=n), 4)
    log_gdp_exp = np.round(rng.normal(4.0, 1.1, size=n), 4)
    log_gdp_imp = np.round(rng.normal(4.0, 1.1, size=n), 4)
    contig = (rng.uniform(size=n) < (1.0 / (1.0 + np.exp(1.8 + 0.9 * (log_dist - 7.5))))).astype(int)
    rta = (rng.uniform(size=n) < (1.0 / (1.0 + np.exp(0.7 + 0.5 * (log_dist - 7.5))))).astype(int)

    # True conditional expectation E[trade_value | X] = exp(eta)
    eta = (
        0.55
        - 0.95 * log_dist
        + 0.80 * log_gdp_exp
        + 0.75 * log_gdp_imp
        + 0.55 * contig
        + 0.45 * rta
    )
    mu = np.exp(eta)

    # Multiplicative mean-1 heteroskedastic error (Santos Silva & Tenreyro 2006)
    # Lower shape k_i when distance is larger => higher variance & more zeros at large distances
    shape_k = np.exp(0.15 - 0.55 * (log_dist - 7.5))
    mult_err = rng.gamma(shape=shape_k, scale=1.0 / shape_k)
    trade_value = rng.poisson(lam=np.clip(mu * mult_err, 0.0, 1e7)).astype(int)

    return pd.DataFrame(
        {
            "exporter_id": exporter_id,
            "importer_id": importer_id,
            "log_dist": log_dist,
            "log_gdp_exp": log_gdp_exp,
            "log_gdp_imp": log_gdp_imp,
            "contig": contig,
            "rta": rta,
            "trade_value": trade_value,
        }
    )


def gen_m16_negbin_visits() -> pd.DataFrame:
    """Overdispersed healthcare visits count dataset (NB2 DGP with alpha=0.85)."""
    rng = np.random.default_rng(20260417)
    n = 2000
    patient_id = np.arange(1, n + 1)
    insurance = rng.binomial(1, 0.62, size=n)
    chronic = rng.binomial(1, 0.34, size=n)
    age = np.round(rng.uniform(20.0, 78.0, size=n), 1)
    income_k = np.round(np.exp(rng.normal(3.8, 0.45, size=n)), 2)

    eta = -0.35 + 0.48 * insurance + 0.78 * chronic + 0.018 * age - 0.006 * income_k
    mu = np.exp(eta)
    alpha = 0.85
    frailty = rng.gamma(shape=1.0 / alpha, scale=alpha, size=n)
    visits = rng.poisson(lam=mu * frailty).astype(int)

    return pd.DataFrame(
        {
            "patient_id": patient_id,
            "insurance": insurance,
            "chronic": chronic,
            "age": age,
            "income_k": income_k,
            "visits": visits,
        }
    )


def gen_x02_synth_control() -> pd.DataFrame:
    """Single-treated-region policy pilot panel (1 treated + 12 donors, 16 pre + 6 post years)."""
    rng = np.random.default_rng(20260502)
    years = np.arange(1999, 2021)  # 1999..2014 pre (16 yrs), 2015..2020 post (6 yrs)
    n_years = len(years)
    t_idx = np.arange(n_years, dtype=float)
    n_donors = 12

    # Three distinct latent time factors so donors diverge systematically in the post period
    f1 = 0.65 * t_idx
    f2 = 2.8 * np.sin(2.0 * np.pi * t_idx / 8.0) + 0.4 * np.cos(2.0 * np.pi * t_idx / 5.0)
    f3 = np.where(years >= 2015, 1.8 * (years - 2014), -0.15 * (2014 - years))
    f4 = np.where(years >= 2011, 0.9 * (years - 2010), 0.0)

    # Donor loadings: R02, R03, R04 are close structural peers; R05..R13 have distinct post-period trends
    loadings = np.array(
        [
            # (level, l1, l2, l3, l4)
            [52.0, 1.00, 1.10, 0.20, 0.50],  # R02 (donor 1, true w=0.40)
            [48.0, 1.15, -0.80, 0.15, 0.65],  # R03 (donor 2, true w=0.35)
            [55.0, 0.85, 0.30, 0.25, 0.35],  # R04 (donor 3, true w=0.25)
            [40.0, 1.60, 0.40, 1.70, 1.20],  # R05
            [62.0, 0.55, -0.50, 1.55, 1.35],  # R06
            [45.0, 1.40, 1.30, 1.40, 0.95],  # R07
            [58.0, 0.70, -1.20, 1.65, 1.10],  # R08
            [42.0, 1.50, 0.90, 1.80, 1.45],  # R09
            [64.0, 0.45, -0.95, 1.35, 1.05],  # R10
            [47.0, 1.35, 0.60, 1.75, 1.25],  # R11
            [59.0, 0.60, -0.70, 1.50, 1.15],  # R12
            [44.0, 1.45, 1.05, 1.60, 1.30],  # R13
        ]
    )
    true_w = np.zeros(n_donors)
    true_w[0], true_w[1], true_w[2] = 0.40, 0.35, 0.25

    donor_outcomes = np.zeros((n_years, n_donors))
    for j in range(n_donors):
        lvl, l1, l2, l3, l4 = loadings[j]
        donor_outcomes[:, j] = (
            lvl + l1 * f1 + l2 * f2 + l3 * f3 + l4 * f4 + rng.normal(0.0, 0.45, size=n_years)
        )

    # Treated region 1: exact convex combination of donors R02-R04 plus tiny noise + post-2015 policy effect
    policy_effect = np.where(years >= 2015, np.array([0.0] * 16 + [6.5, 7.8, 8.6, 9.2, 9.8, 10.3]), 0.0)
    treated_outcome = donor_outcomes @ true_w + rng.normal(0.0, 0.12, size=n_years) + policy_effect

    rows = []
    for t, yr in enumerate(years):
        rows.append(
            {
                "region_id": 1,
                "region_name": "R01_Pilot",
                "year": int(yr),
                "treated_unit": 1,
                "post": int(yr >= 2015),
                "gdp_index": round(float(treated_outcome[t]), 4),
            }
        )
    for j in range(n_donors):
        rid = j + 2
        for t, yr in enumerate(years):
            rows.append(
                {
                    "region_id": rid,
                    "region_name": f"R{rid:02d}_Donor",
                    "year": int(yr),
                    "treated_unit": 0,
                    "post": int(yr >= 2015),
                    "gdp_index": round(float(donor_outcomes[t, j]), 4),
                }
            )
    return pd.DataFrame(rows)


def gen_x03_tobit_rd() -> pd.DataFrame:
    """Left-censored at zero R&D expenditure dataset (~40% zeros, Tobit MLE)."""
    rng = np.random.default_rng(20260503)
    n = 1500
    firm_id = np.arange(1, n + 1)
    subsidy = rng.binomial(1, 0.42, size=n)
    log_assets = np.round(rng.normal(2.2, 1.1, size=n), 4)
    patent_stock = np.round(rng.exponential(2.0, size=n), 4)
    export_share = np.round(rng.beta(1.5, 3.0, size=n), 4)

    sigma = 2.4
    y_star = (
        -3.55
        + 2.40 * subsidy
        + 0.95 * log_assets
        + 0.35 * patent_stock
        + 1.30 * export_share
        + rng.normal(0.0, sigma, size=n)
    )
    rd_spend = np.round(np.maximum(0.0, y_star), 4)

    return pd.DataFrame(
        {
            "firm_id": firm_id,
            "subsidy": subsidy,
            "log_assets": log_assets,
            "patent_stock": patent_stock,
            "export_share": export_share,
            "rd_spend": rd_spend,
        }
    )


def gen_x04_heckman_wage() -> pd.DataFrame:
    """Wage selection dataset with exclusion restrictions (Heckman two-step)."""
    rng = np.random.default_rng(20260504)
    n = 2500
    person_id = np.arange(1, n + 1)
    educ = np.round(np.clip(rng.normal(13.0, 2.6, size=n), 6.0, 20.0), 1)
    exper = np.round(np.clip(rng.uniform(0.0, 30.0, size=n), 0.0, 30.0), 1)
    female = rng.binomial(1, 0.50, size=n)
    children_u6 = rng.poisson(0.75, size=n)
    nonlabor_inc = np.round(np.clip(rng.normal(2.5, 1.4, size=n), 0.0, 8.0), 3)

    rho = 0.72
    sigma_eps = 0.55
    u = rng.normal(0.0, 1.0, size=n)
    v = rng.normal(0.0, 1.0, size=n)
    eps = sigma_eps * (rho * u + np.sqrt(1.0 - rho**2) * v)

    z_star = (
        -0.45
        + 0.14 * educ
        + 0.025 * exper
        - 0.35 * female
        - 0.60 * children_u6
        - 0.30 * nonlabor_inc
        + u
    )
    employed = (z_star > 0.0).astype(int)

    y_star = 1.05 + 0.095 * educ + 0.026 * exper - 0.14 * female + eps
    log_wage = np.where(employed == 1, np.round(y_star, 4), np.nan)

    return pd.DataFrame(
        {
            "person_id": person_id,
            "employed": employed,
            "log_wage": log_wage,
            "educ": educ,
            "exper": exper,
            "female": female,
            "children_u6": children_u6,
            "nonlabor_inc": nonlabor_inc,
        }
    )


def gen_x05_ordered_happiness() -> pd.DataFrame:
    """5-level ordered happiness dataset (Ordered Logit MLE)."""
    rng = np.random.default_rng(20260505)
    n = 2000
    resp_id = np.arange(1, n + 1)
    log_income = np.round(rng.normal(0.0, 0.9, size=n), 4)
    employed = rng.binomial(1, 0.70, size=n)
    health_score = np.round(rng.normal(0.0, 1.0, size=n), 4)
    age = np.round(rng.uniform(20.0, 75.0, size=n), 1)

    eps = rng.logistic(loc=0.0, scale=1.0, size=n)
    y_star = 0.88 * log_income + 0.95 * employed + 0.55 * health_score - 0.015 * (age - 45.0) + eps
    thresholds = np.array([-1.4, -0.1, 1.2, 2.6])
    happiness = np.digitize(y_star, thresholds) + 1  # 1, 2, 3, 4, 5

    return pd.DataFrame(
        {
            "resp_id": resp_id,
            "happiness": happiness.astype(int),
            "log_income": log_income,
            "employed": employed,
            "health_score": health_score,
            "age": age,
        }
    )


def main() -> None:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    builders = [
        ("m12_fuzzy_rdd_class40.csv", gen_m12_fuzzy_rdd_class40, 20260412),
        ("m16_gravity_ppml.csv", gen_m16_gravity_ppml, 20260416),
        ("m16_negbin_visits.csv", gen_m16_negbin_visits, 20260417),
        ("x02_synth_control.csv", gen_x02_synth_control, 20260502),
        ("x03_tobit_rd.csv", gen_x03_tobit_rd, 20260503),
        ("x04_heckman_wage.csv", gen_x04_heckman_wage, 20260504),
        ("x05_ordered_happiness.csv", gen_x05_ordered_happiness, 20260505),
    ]
    manifest = {"generator": "gen_nonlin_frontier.py", "datasets": []}
    for filename, fn, seed in builders:
        df = fn()
        out_path = OUT_DIR / filename
        df.to_csv(out_path, index=False, lineterminator="\n")
        info = {
            "name": filename,
            "seed": seed,
            "rows": int(len(df)),
            "cols": list(df.columns),
            "sha256": sha256_file(out_path),
        }
        manifest["datasets"].append(info)
        print(f"wrote {filename}: rows={info['rows']}, sha256={info['sha256'][:12]}...")

    # Sanity diagnostics for synthetic datasets
    m16g = pd.read_csv(OUT_DIR / "m16_gravity_ppml.csv")
    x03 = pd.read_csv(OUT_DIR / "x03_tobit_rd.csv")
    x04 = pd.read_csv(OUT_DIR / "x04_heckman_wage.csv")
    x05 = pd.read_csv(OUT_DIR / "x05_ordered_happiness.csv")
    print(f"  m16_gravity zero_share={(m16g['trade_value'] == 0).mean():.3f}")
    print(f"  x03_tobit zero_share={(x03['rd_spend'] == 0).mean():.3f}")
    print(f"  x04_heckman employed_share={x04['employed'].mean():.3f}")
    print(f"  x05_ordered dist={x05['happiness'].value_counts().sort_index().to_dict()}")

    (OUT_DIR / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
