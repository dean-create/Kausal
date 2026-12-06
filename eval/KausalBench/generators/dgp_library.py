"""参数化底层计量 DGP 库（固定种子，覆盖真数据未天然覆盖的前沿/精准机制）。"""

from __future__ import annotations

import numpy as np
import pandas as pd


def dgp_panel_threshold(seed: int = 202601, n_units: int = 80, t_periods: int = 10) -> pd.DataFrame:
    """Hansen (1999) 风格静态面板单门槛 DGP：真实门槛 gamma0 = 0.5，低区制 beta1 = 0.40，高区制 beta2 = 1.60。"""
    rng = np.random.default_rng(seed)
    rows = []
    alpha_i = rng.normal(0.0, 1.2, size=n_units)
    for i in range(n_units):
        for t in range(t_periods):
            q = rng.uniform(-1.5, 2.5)
            x = rng.normal(0.0, 1.0)
            z = rng.normal(0.0, 1.0)
            beta = 0.40 if q <= 0.50 else 1.60
            y = alpha_i[i] + beta * x + 0.50 * z + rng.normal(0.0, 0.35)
            rows.append({"id": i + 1, "year": 2010 + t, "y": y, "x": x, "q": q, "z": z})
    return pd.DataFrame(rows)


def dgp_dynamic_panel_ab(seed: int = 202602, n_units: int = 120, t_periods: int = 8) -> pd.DataFrame:
    """Arellano-Bond 动态面板 DGP：短 T=8，rho0 = 0.65，beta0 = 1.20，存在显著 Nickell 偏误。"""
    rng = np.random.default_rng(seed)
    rows = []
    alpha_i = rng.normal(0.0, 1.5, size=n_units)
    for i in range(n_units):
        y_prev = alpha_i[i] / (1.0 - 0.65) + rng.normal(0.0, 1.0)
        for t in range(t_periods + 3):
            x = 0.3 * alpha_i[i] + rng.normal(0.0, 1.0)
            y = 0.65 * y_prev + 1.20 * x + alpha_i[i] + rng.normal(0.0, 0.6)
            if t >= 3:
                rows.append({"firm_id": i + 1, "year": 2015 + (t - 3), "y": y, "x": x})
            y_prev = y
    return pd.DataFrame(rows)


def dgp_weak_iv_ar(seed: int = 202603, n: int = 400, pi_strength: float = 0.09) -> pd.DataFrame:
    """弱工具变量 Anderson-Rubin 置信集 DGP（可调第一阶段强度生成有界或双射线 AR 集）。"""
    rng = np.random.default_rng(seed)
    z = rng.normal(0.0, 1.0, size=n)
    w = rng.normal(0.0, 1.0, size=n)
    cov = [[1.0, 0.85], [0.85, 1.0]]
    uv = rng.multivariate_normal([0.0, 0.0], cov, size=n)
    u, v = uv[:, 0], uv[:, 1]
    x = pi_strength * z + 0.5 * w + v
    y = 1.5 * x + 0.8 * w + u
    return pd.DataFrame({"y": y, "x": x, "z": z, "w": w})


def dgp_fuzzy_rdd(seed: int = 202604, n: int = 2400) -> pd.DataFrame:
    """Fuzzy RDD DGP：cutoff=0，第一阶段服从率跳跃 0.48，真实 LATE = 2.50。"""
    rng = np.random.default_rng(seed)
    r = rng.uniform(-1.0, 1.0, size=n)
    z = (r >= 0.0).astype(float)
    u = rng.normal(0.0, 1.0, size=n)
    prob_d = np.clip(0.18 + 0.48 * z + 0.12 * r + 0.15 * (u > 0), 0.02, 0.98)
    d = (rng.uniform(0.0, 1.0, size=n) < prob_d).astype(float)
    y = 1.0 + 2.50 * d + 1.4 * r - 0.6 * (r ** 2) + 0.8 * u + rng.normal(0.0, 0.5, size=n)
    return pd.DataFrame({"running": r, "elig": z, "treat": d, "y": y})


def dgp_gravity_ppml(seed: int = 202605, n_orig: int = 25, n_dest: int = 25) -> pd.DataFrame:
    """贸易引力零膨胀 PPML DGP（含 ~35% 零贸易流量 + 出口国/进口国固定效应）。"""
    rng = np.random.default_rng(seed)
    fe_o = rng.normal(0.0, 0.8, size=n_orig)
    fe_d = rng.normal(0.0, 0.8, size=n_dest)
    rows = []
    for o in range(n_orig):
        for d in range(n_dest):
            if o == d:
                continue
            ln_dist = rng.uniform(5.0, 9.0)
            fta = int(rng.uniform() < 0.35)
            mu = np.exp(4.0 + fe_o[o] + fe_d[d] - 0.85 * ln_dist + 0.55 * fta)
            # Gamma-Poisson / overdispersed non-negative trade with exact zeros
            trade = float(rng.poisson(np.clip(mu, 0.01, 5000.0)))
            if rng.uniform() < 0.25:
                trade = 0.0
            rows.append({
                "exporter": f"E{o + 1:02d}",
                "importer": f"I{d + 1:02d}",
                "ln_dist": ln_dist,
                "fta": fta,
                "trade": trade,
            })
    return pd.DataFrame(rows)


def dgp_staggered_negative_weight(seed: int = 202606, n_units: int = 120, t_periods: int = 12) -> pd.DataFrame:
    """强动态异质性交错 DID DGP：真实 ATT > 0 (+1.8)，但静态 TWFE 因早处理组负权重翻转符号或严重下偏。"""
    rng = np.random.default_rng(seed)
    cohorts = np.array([2013] * 40 + [2017] * 40 + [0] * 40)
    alpha_i = rng.normal(0.0, 1.0, size=n_units)
    gamma_t = np.linspace(0.0, 1.2, t_periods)
    rows = []
    for i in range(n_units):
        g = int(cohorts[i])
        for idx, year in enumerate(range(2010, 2010 + t_periods)):
            treated = 1 if (g > 0 and year >= g) else 0
            rel = (year - g) if g > 0 else -100
            if treated:
                # Dynamic growing effect (strong for early cohort -> creates negative TWFE weights on late cohort)
                te = (1.0 + 1.8 * rel) if g == 2013 else (0.5 + 0.4 * rel)
            else:
                te = 0.0
            y = alpha_i[i] + gamma_t[idx] + te + rng.normal(0.0, 0.35)
            rows.append({"unit_id": i + 1, "year": year, "first_treat": g, "treated": treated, "y": y})
    return pd.DataFrame(rows)


def dgp_scm_panel(seed: int = 202607, n_donors: int = 20, t_pre: int = 12, t_post: int = 6) -> pd.DataFrame:
    """合成控制法 SCM / SDID 面板 DGP：1 个处理单元由 3 个 donor 凸组合生成，处理效应 +3.50。"""
    rng = np.random.default_rng(seed)
    t_tot = t_pre + t_post
    f1 = np.linspace(0.0, 3.0, t_tot) + rng.normal(0.0, 0.25, size=t_tot)
    f2 = np.sin(np.linspace(0.0, 4.0, t_tot)) * 2.0 + rng.normal(0.0, 0.2, size=t_tot)
    load1 = rng.uniform(0.5, 2.0, size=n_donors)
    load2 = rng.uniform(-1.0, 1.5, size=n_donors)
    donor_y = np.zeros((n_donors, t_tot))
    for j in range(n_donors):
        donor_y[j] = 10.0 + load1[j] * f1 + load2[j] * f2 + rng.normal(0.0, 0.15, size=t_tot)
    w_true = np.zeros(n_donors)
    w_true[0], w_true[1], w_true[2] = 0.5, 0.3, 0.2
    treat_y = w_true @ donor_y + np.array([0.0] * t_pre + [3.50] * t_post) + rng.normal(0.0, 0.05, size=t_tot)

    rows = []
    for t_idx in range(t_tot):
        year = 2005 + t_idx
        rows.append({"unit": "U00_Treated", "year": year, "treated_unit": 1, "post": int(t_idx >= t_pre), "y": treat_y[t_idx]})
        for j in range(n_donors):
            rows.append({"unit": f"U{j + 1:02d}", "year": year, "treated_unit": 0, "post": int(t_idx >= t_pre), "y": donor_y[j, t_idx]})
    return pd.DataFrame(rows)


def dgp_spurious_random_walk(seed: int = 202608, n: int = 250) -> pd.DataFrame:
    """两个完全独立的 I(1) 随机游走序列：用于伪回归防御题。"""
    rng = np.random.default_rng(seed)
    e1 = rng.normal(0.0, 1.0, size=n)
    e2 = rng.normal(0.0, 1.0, size=n)
    return pd.DataFrame({"t": np.arange(1, n + 1), "series_y": np.cumsum(e1), "series_x": np.cumsum(e2)})


def dgp_collider_bias(seed: int = 202609, n: int = 2000) -> pd.DataFrame:
    """对撞机偏误 DGP：X 与 U 独立，Y = 0 * X + U，但选样变量 S = X + U + eps。"""
    rng = np.random.default_rng(seed)
    x = rng.normal(0.0, 1.0, size=n)
    u = rng.normal(0.0, 1.0, size=n)
    y = 0.0 * x + 1.2 * u + rng.normal(0.0, 0.4, size=n)
    award_score = 1.0 * x + 1.0 * u + rng.normal(0.0, 0.3, size=n)
    return pd.DataFrame({"x": x, "y": y, "award_score": award_score, "selected_top": (award_score > 0.5).astype(int)})


def dgp_psm_did_panel(seed: int = 202610, n_units: int = 300, t_pre: int = 3, t_post: int = 3) -> pd.DataFrame:
    """面板 PSM-DID DGP：按基期协变量选择进入处理组，真实处理后 ATT = 1.40。"""
    rng = np.random.default_rng(seed)
    x1_base = rng.normal(0.0, 1.0, size=n_units)
    x2_base = rng.normal(0.0, 1.0, size=n_units)
    logit_p = -0.3 + 0.9 * x1_base - 0.7 * x2_base
    prob = 1.0 / (1.0 + np.exp(-logit_p))
    treat_unit = (rng.uniform(0.0, 1.0, size=n_units) < prob).astype(int)
    fe_i = 0.8 * x1_base + rng.normal(0.0, 0.5, size=n_units)
    rows = []
    for i in range(n_units):
        for t in range(t_pre + t_post):
            year = 2015 + t
            post = int(t >= t_pre)
            x1 = x1_base[i] + 0.1 * t + rng.normal(0.0, 0.15)
            x2 = x2_base[i] + rng.normal(0.0, 0.15)
            y = fe_i[i] + 0.4 * t + 0.6 * x1 - 0.3 * x2 + 1.40 * (treat_unit[i] * post) + rng.normal(0.0, 0.3)
            rows.append({"firm_id": i + 1, "year": year, "treat_group": treat_unit[i], "post": post, "x1": x1, "x2": x2, "y": y})
    return pd.DataFrame(rows)


def dgp_entropy_balancing(seed: int = 202611, n: int = 1200) -> pd.DataFrame:
    """Hainmueller 熵平衡横截面 DGP：显著协变量不平衡，真实 ATT = 2.00。"""
    rng = np.random.default_rng(seed)
    x1 = rng.normal(0.0, 1.0, size=n)
    x2 = rng.normal(0.0, 1.0, size=n)
    x3 = rng.binomial(1, 0.4, size=n).astype(float)
    prob = 1.0 / (1.0 + np.exp(-(-0.8 + 0.85 * x1 - 0.65 * x2 + 0.5 * x3)))
    treat = (rng.uniform(0.0, 1.0, size=n) < prob).astype(int)
    y = 1.0 + 2.00 * treat + 1.5 * x1 - 1.0 * x2 + 0.7 * x3 + rng.normal(0.0, 0.6, size=n)
    return pd.DataFrame({"treat": treat, "x1": x1, "x2": x2, "x3": x3, "y": y})


def dgp_moderation_heterogeneity(seed: int = 202612, n: int = 1500) -> pd.DataFrame:
    """调节效应 + 组间异质性系数差异检验 DGP：分组 G=0 斜率 0.50，分组 G=1 斜率 1.30。"""
    rng = np.random.default_rng(seed)
    grp = rng.binomial(1, 0.5, size=n)
    x = rng.normal(0.0, 1.0, size=n)
    m = rng.normal(2.0, 1.0, size=n)
    c1 = rng.normal(0.0, 1.0, size=n)
    y = 1.0 + (0.50 + 0.80 * grp) * x + 0.35 * (x * (m - 2.0)) + 0.4 * m + 0.6 * c1 + rng.normal(0.0, 0.7, size=n)
    return pd.DataFrame({"y": y, "x": x, "mod": m, "group_high": grp, "ctrl": c1})


def dgp_honest_did_event(seed: int = 202613, n_units: int = 200) -> pd.DataFrame:
    """事件研究 + HonestDiD 平行趋势敏感性 DGP（t = -3..+3，基期 -1，轻微事前趋势漂移）。"""
    rng = np.random.default_rng(seed)
    treat = np.array([1] * (n_units // 2) + [0] * (n_units - n_units // 2))
    fe_i = rng.normal(0.0, 1.0, size=n_units)
    rows = []
    for i in range(n_units):
        for rel in range(-3, 4):
            # Mild linear pre-trend drift +0.06/period, post jump +1.10
            te = (1.10 + 0.06 * rel) if (treat[i] == 1 and rel >= 0) else (0.06 * (rel + 1) if treat[i] == 1 else 0.0)
            y = fe_i[i] + 0.2 * rel + te + rng.normal(0.0, 0.45)
            rows.append({"unit": i + 1, "year": 2018 + rel, "rel_time": rel, "treat": int(treat[i]), "y": y})
    return pd.DataFrame(rows)
