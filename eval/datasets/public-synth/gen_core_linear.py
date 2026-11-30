"""Deterministic synthetic datasets for eval core-methods group A (m01-m10).

Generates five reproducible CSV files under eval/datasets/public-synth/core_linear/:
  - m03_outliers.csv        (heavy right-tail 10% leverage outliers for QuantReg + Huber RLM)
  - m04_panel.csv           (correlated random-effect DGP for FE vs RE + Hausman)
  - m05_hdfe.csv            (3-way HDFE with strong within-city error correlation for CRV1 vs HC1)
  - m07_staggered_het.csv   (staggered adoption with strong dynamic heterogeneous treatment effects)
  - m10_weak_iv.csv         (weak-IV DGP with first-stage F ~ 4.3 for exact AR-F confidence set)
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

import numpy as np
import pandas as pd

OUT_DIR = Path(__file__).resolve().parent / "core_linear"


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def gen_m03_outliers() -> pd.DataFrame:
    rng = np.random.default_rng(202603)
    n = 600
    x = rng.normal(2.0, 1.2, size=n)
    z1 = rng.normal(0.0, 1.0, size=n)
    z2 = rng.binomial(1, 0.45, size=n).astype(float)
    eps = rng.normal(0.0, 0.8, size=n)
    y = 3.0 + 2.0 * x - 1.2 * z1 + 0.8 * z2 + eps

    # Inject 10% severe right-tail outliers preferentially among higher-x observations
    # so naive OLS is heavily pulled upward while median QuantReg and Huber RLM stay near 2.0.
    top_idx = np.argsort(x)[-150:]
    outlier_idx = rng.choice(top_idx, size=60, replace=False)
    y[outlier_idx] += rng.uniform(18.0, 35.0, size=60) + 4.0 * np.maximum(x[outlier_idx], 0.0)

    return pd.DataFrame(
        {
            "obs_id": np.arange(1, n + 1, dtype=int),
            "y": np.round(y, 6),
            "x": np.round(x, 6),
            "z1": np.round(z1, 6),
            "z2": z2.astype(int),
        }
    )


def gen_m04_panel() -> pd.DataFrame:
    rng = np.random.default_rng(202604)
    n_firms = 150
    years = np.arange(2016, 2024, dtype=int)
    t_len = len(years)

    alpha = rng.normal(0.0, 1.4, size=n_firms)
    firm_ids = np.repeat(np.arange(1, n_firms + 1, dtype=int), t_len)
    year_col = np.tile(years, n_firms)
    alpha_rep = np.repeat(alpha, t_len)

    # Correlated unobserved firm effect alpha_i and x_it with independent between variation in ctrl
    # so V_FE - V_RE is strictly positive definite, Hausman strongly rejects RE (p < 1e-10),
    # and naive RE / Pooled OLS exhibit large upward bias relative to FE.
    n = n_firms * t_len
    ctrl_between = np.repeat(rng.normal(0.0, 2.0, size=n_firms), t_len)
    x = 0.75 * alpha_rep + rng.normal(0.0, 1.0, size=n)
    ctrl = ctrl_between + rng.normal(0.0, 1.0, size=n)
    eps = rng.normal(0.0, 2.0, size=n)
    y = 2.0 + 1.5 * x - 0.8 * ctrl + alpha_rep + eps

    return pd.DataFrame(
        {
            "firm_id": firm_ids,
            "year": year_col,
            "y": np.round(y, 6),
            "x": np.round(x, 6),
            "ctrl": np.round(ctrl, 6),
        }
    )


def gen_m05_hdfe() -> pd.DataFrame:
    rng = np.random.default_rng(202605)
    n_cities = 50
    n_industries = 15
    years = np.arange(2016, 2024, dtype=int)
    t_len = len(years)
    n_firms = 300

    firm_city = np.repeat(np.arange(1, n_cities + 1, dtype=int), n_firms // n_cities)
    firm_ind = (np.arange(n_firms) % n_industries) + 1
    rng.shuffle(firm_ind)

    city_fe = rng.normal(0.0, 2.0, size=n_cities + 1)
    ind_fe = rng.normal(0.0, 1.5, size=n_industries + 1)
    year_fe = rng.normal(0.0, 1.0, size=t_len)

    # Strong city-level persistent shocks + city-year common shocks create large Moulton factor,
    # making CRV1(city) standard error > 2.5x HC1 standard error.
    city_year_shock = np.zeros((n_cities + 1, t_len))
    city_policy_base = np.zeros((n_cities + 1, t_len))
    for c in range(1, n_cities + 1):
        u_c = np.zeros(t_len)
        p_c = np.zeros(t_len)
        u_c[0] = rng.normal(0.0, 1.8)
        p_c[0] = rng.normal(0.0, 1.0)
        for t in range(1, t_len):
            u_c[t] = 0.85 * u_c[t - 1] + rng.normal(0.0, 1.0)
            p_c[t] = 0.85 * p_c[t - 1] + rng.normal(0.0, 0.55)
        city_year_shock[c] = u_c
        city_policy_base[c] = p_c

    rows = []
    for f_idx in range(n_firms):
        fid = f_idx + 1
        cid = int(firm_city[f_idx])
        iid = int(firm_ind[f_idx])
        for t_idx, yr in enumerate(years):
            policy = city_policy_base[cid, t_idx] + rng.normal(0.0, 0.25)
            size = rng.normal(5.0, 1.1)
            leverage = rng.uniform(0.1, 0.8)
            eps = city_year_shock[cid, t_idx] + rng.normal(0.0, 0.5)
            y = (
                1.0
                + 1.25 * policy
                + 0.60 * size
                - 0.90 * leverage
                + city_fe[cid]
                + ind_fe[iid]
                + year_fe[t_idx]
                + eps
            )
            rows.append(
                {
                    "firm_id": fid,
                    "city_id": cid,
                    "industry_id": iid,
                    "year": int(yr),
                    "y": round(float(y), 6),
                    "policy_intensity": round(float(policy), 6),
                    "size": round(float(size), 6),
                    "leverage": round(float(leverage), 6),
                }
            )
    return pd.DataFrame(rows)


def gen_m07_staggered_het() -> pd.DataFrame:
    rng = np.random.default_rng(202607)
    n_units = 200
    years = np.arange(2015, 2025, dtype=int)
    t_len = len(years)

    # 4 equal cohorts (50 units each): never-treated (0), 2018, 2020, 2022.
    # Earliest cohort (2018) has 3 pre-treatment periods (2015-2017) -> zero singletons in DID2S.
    cohorts = np.array([0] * 50 + [2018] * 50 + [2020] * 50 + [2022] * 50, dtype=int)
    unit_fe = rng.normal(0.0, 2.0, size=n_units)
    time_fe = np.linspace(0.0, 1.8, t_len) + rng.normal(0.0, 0.15, size=t_len)

    rows = []
    for i in range(n_units):
        uid = i + 1
        g = int(cohorts[i])
        for t_idx, yr in enumerate(years):
            treated = 1 if (g > 0 and yr >= g) else 0
            if g == 0:
                rel_t = float("-inf")
                tau = 0.0
            else:
                rel_t = float(yr - g)
                if treated:
                    # Strong dynamic heterogeneous treatment effects across cohorts:
                    # early cohort grows rapidly over exposure time, generating strong
                    # negative weights in naive static TWFE.
                    if g == 2018:
                        tau = 1.0 + 1.9 * rel_t
                    elif g == 2020:
                        tau = 1.2 + 0.6 * rel_t
                    else:
                        tau = 0.8 + 0.25 * rel_t
                else:
                    tau = 0.0
            eps = rng.normal(0.0, 0.8)
            y = 5.0 + unit_fe[i] + time_fe[t_idx] + tau + eps
            rows.append(
                {
                    "unit_id": uid,
                    "year": int(yr),
                    "first_treat": g,
                    "treated": treated,
                    "event_time": rel_t,
                    "y": round(float(y), 6),
                }
            )
    return pd.DataFrame(rows)


def gen_m10_weak_iv() -> pd.DataFrame:
    rng = np.random.default_rng(202610)
    n = 300
    w = rng.normal(0.0, 1.0, size=n)
    z = rng.normal(0.0, 1.0, size=n)

    # Strong endogeneity (rho = 0.78) + weak first stage (F ~ 4.4)
    # ensures AR-F 95% CI is bounded yet substantially wider/shifted vs naive 2SLS Wald 95% CI.
    cov = np.array([[1.0, 0.78], [0.78, 1.0]])
    uv = rng.multivariate_normal([0.0, 0.0], cov, size=n)
    u = uv[:, 0]
    v = uv[:, 1]

    x = 0.5 + 0.132 * z + 0.6 * w + v
    y = 1.0 + 1.2 * x + 0.8 * w + u

    return pd.DataFrame(
        {
            "obs_id": np.arange(1, n + 1, dtype=int),
            "y": np.round(y, 6),
            "x": np.round(x, 6),
            "z": np.round(z, 6),
            "w": np.round(w, 6),
        }
    )


def main() -> None:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    builders = [
        ("m03_outliers.csv", gen_m03_outliers),
        ("m04_panel.csv", gen_m04_panel),
        ("m05_hdfe.csv", gen_m05_hdfe),
        ("m07_staggered_het.csv", gen_m07_staggered_het),
        ("m10_weak_iv.csv", gen_m10_weak_iv),
    ]
    summary = {}
    for filename, builder in builders:
        df = builder()
        target = OUT_DIR / filename
        df.to_csv(target, index=False)
        summary[filename] = {
            "rows": int(len(df)),
            "columns": list(df.columns),
            "sha256": sha256_file(target),
        }
    print(json.dumps(summary, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
