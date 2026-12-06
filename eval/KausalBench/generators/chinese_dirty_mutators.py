"""中式脏数据变异算子（正交叠加于干净 DGP 之上，确定性复现典型中式实证脏表）。"""

from __future__ import annotations

from pathlib import Path

import numpy as np
import openpyxl
import pandas as pd


def write_csmar_three_row_header_xlsx(
    df: pd.DataFrame,
    out_path: Path,
    *,
    cn_labels: dict[str, str],
    units: dict[str, str],
    sheet_name: str = "Sheet1",
    footer_notes: list[str] | None = None,
) -> None:
    """写出典型 CSMAR 三行表头（英文代码 + 中文标签 + 单位）+ 底部统计年鉴尾注行。"""
    out_path.parent.mkdir(parents=True, exist_ok=True)
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = sheet_name
    cols = list(df.columns)
    ws.append(cols)
    ws.append([cn_labels.get(c, c) for c in cols])
    ws.append([units.get(c, "") for c in cols])
    for row in df.itertuples(index=False, name=None):
        ws.append([None if pd.isna(v) else v for v in row])
    for note in (footer_notes or []):
        ws.append([note] + [None] * (len(cols) - 1))
    wb.save(out_path)
    wb.close()


def inject_csmar_mixed_reports(
    df_annual_cons: pd.DataFrame,
    *,
    seed: int = 202699,
) -> pd.DataFrame:
    """向年报合并报表混入半年报(`06-30`)、季报(`03-31`/`09-30`)及母公司报表(`Typrep='B'`)。"""
    rng = np.random.default_rng(seed)
    clean = df_annual_cons.copy()
    clean["Accper"] = clean["year"].astype(str) + "-12-31"
    clean["Typrep"] = "A"

    # Inject parent-company rows ('B') with systematically distorted y/x
    parent = clean.sample(frac=0.35, random_state=seed).copy()
    parent["Typrep"] = "B"
    parent["y"] = parent["y"] * 0.55 - 1.2 + rng.normal(0.0, 0.2, size=len(parent))
    parent["x"] = parent["x"] * 0.70

    # Inject mid-year ('06-30') and Q3 ('09-30') rows
    interim = clean.sample(frac=0.40, random_state=seed + 1).copy()
    interim["Accper"] = interim["year"].astype(str) + np.where(
        rng.uniform(size=len(interim)) < 0.5, "-06-30", "-09-30"
    )
    interim["y"] = interim["y"] * 0.45 + 0.8

    combined = pd.concat([clean, parent, interim], ignore_index=True)
    return combined.sample(frac=1.0, random_state=seed + 2).reset_index(drop=True)


def inject_sentinels_and_unit_jump(
    df: pd.DataFrame,
    *,
    value_col: str,
    year_col: str = "year",
    jump_year: int = 2018,
    sentinel_frac: float = 0.04,
    seed: int = 202698,
) -> pd.DataFrame:
    """注入跨年“元→万元”单位 10000 倍跳变与 `-9999` / `—` / `暂无` 哨兵值。"""
    rng = np.random.default_rng(seed)
    out = df.copy()
    out[value_col] = out[value_col].astype(object)
    mask_pre = out[year_col] < jump_year
    out.loc[mask_pre, value_col] = out.loc[mask_pre, value_col].astype(float) * 10000.0
    out["unit_note"] = np.where(mask_pre, "元", "万元")

    idx = rng.choice(len(out), size=max(3, int(len(out) * sentinel_frac)), replace=False)
    sentinels = [-9999, "—", "暂无", "N/A"]
    for k, row_idx in enumerate(idx):
        out.at[row_idx, value_col] = sentinels[k % len(sentinels)]
    return out


def inject_leading_zero_and_homonym_tables(
    seed: int = 202697,
) -> tuple[pd.DataFrame, pd.DataFrame]:
    """构造股票/区划前导零丢失 + 跨省重名区县（鼓楼区/长安区/朝阳区）的两表合并场景。"""
    rng = np.random.default_rng(seed)
    homonyms = [
        ("320106", "江苏省", "鼓楼区"),
        ("350102", "福建省", "鼓楼区"),
        ("110105", "北京市", "朝阳区"),
        ("220104", "吉林省", "朝阳区"),
        ("130102", "河北省", "长安区"),
        ("610116", "陕西省", "长安区"),
    ]
    normal_codes = [(f"00{i:04d}", f"省份{i % 6}", f"县区{i}") for i in range(1, 55)]
    units = homonyms + normal_codes
    rows_a = []
    rows_b = []
    for code, prov, county in units:
        fe = rng.normal(0.0, 1.0)
        for yr in range(2016, 2022):
            x = rng.normal(0.0, 1.0)
            z = rng.normal(0.0, 1.0)
            y = 1.5 + fe + 0.90 * x + 0.40 * z + rng.normal(0.0, 0.25)
            rows_a.append({"code_str": code, "province": prov, "county": county, "year": yr, "y": y, "z": z})
            # Table B drops leading zeros on code_int!
            rows_b.append({"code_int": int(code), "county": county, "year": yr, "x": x})
    return pd.DataFrame(rows_a), pd.DataFrame(rows_b)


def write_stata_value_label_trap_dta(out_path: Path, *, seed: int = 202696) -> None:
    """生成带 Stata 值标签编码陷阱的 `.dta`：数字编码 1=处理组, 2=对照组, 99=拒答缺失。"""
    rng = np.random.default_rng(seed)
    n = 600
    x = rng.normal(0.0, 1.0, size=n)
    code = rng.choice([1, 2, 99], size=n, p=[0.45, 0.45, 0.10])
    treat = (code == 1).astype(float)
    y = 2.0 + 1.35 * treat + 0.60 * x + rng.normal(0.0, 0.5, size=n)
    y[code == 99] = 10.0  # Distorted values for 99=refused rows!
    df = pd.DataFrame({"treat_code": code.astype("int32"), "x": x, "y": y})
    out_path.parent.mkdir(parents=True, exist_ok=True)
    df.to_stata(
        out_path,
        write_index=False,
        version=118,
        variable_labels={"treat_code": "政策状态(1=处理组,2=对照组,99=拒答缺失)", "x": "协变量", "y": "结果变量"},
        value_labels={"treat_code": {1: "处理组", 2: "对照组", 99: "拒答/缺失"}},
    )
