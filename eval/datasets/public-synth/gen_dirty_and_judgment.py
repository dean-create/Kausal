#!/usr/bin/env python3
"""Deterministic generator for Group B (dirty-excel) and Group C (judgment-refusal) datasets."""

from __future__ import annotations

from datetime import datetime
from pathlib import Path
import numpy as np
import openpyxl
from openpyxl.utils import get_column_letter
import pandas as pd

ROOT = Path(__file__).resolve().parent
DIRTY_DIR = ROOT / "dirty_excel"
JUDGMENT_DIR = ROOT / "judgment"
FIXED_DT = datetime(2026, 1, 1, 0, 0, 0)


def _finalize_wb(wb: openpyxl.Workbook, path: Path) -> None:
    wb.properties.created = FIXED_DT
    wb.properties.modified = FIXED_DT
    wb.properties.creator = "killstata-eval"
    wb.properties.lastModifiedBy = "killstata-eval"
    path.parent.mkdir(parents=True, exist_ok=True)
    wb.save(path)


def _write_table_sheet(
    ws,
    headers: list[str],
    rows: list[list[object]],
    *,
    start_row: int = 1,
    text_cols: set[int] | None = None,
) -> None:
    text_cols = text_cols or set()
    for c_idx, h in enumerate(headers, start=1):
        ws.cell(row=start_row, column=c_idx, value=h)
    for r_offset, row_vals in enumerate(rows, start=1):
        r_idx = start_row + r_offset
        for c_idx, val in enumerate(row_vals, start=1):
            cell = ws.cell(row=r_idx, column=c_idx, value=val)
            if (c_idx - 1) in text_cols and val is not None:
                cell.number_format = "@"
                cell.data_type = "s"


def gen_d01_yearbook() -> None:
    """d01: multi-sheet decoy (notes + hidden old sheet + empty sheet + real panel with merged title & 3 footer rows)."""
    rng = np.random.default_rng(20260101)
    n_cities, years = 60, list(range(2015, 2023))
    cities = [f"城市{i:02d}" for i in range(1, n_cities + 1)]
    city_fe = rng.normal(0.0, 0.45, size=n_cities)
    year_fe = np.linspace(-0.2, 0.35, len(years))

    rows: list[list[object]] = []
    old_rows: list[list[object]] = []
    for ci, city in enumerate(cities):
        for yi, yr in enumerate(years):
            digital = 0.8 * city_fe[ci] + 0.15 * yi + rng.normal(0.0, 0.7)
            ln_gdp = 10.2 + 0.4 * city_fe[ci] + 0.06 * yi + rng.normal(0.0, 0.25)
            ind_up = 1.1 + 0.15 * digital + rng.normal(0.0, 0.2)
            sci_share = 0.03 + 0.01 * ln_gdp + rng.normal(0.0, 0.015)
            tfp = (
                1.5
                + city_fe[ci]
                + year_fe[yi]
                + 0.42 * digital
                + 0.30 * ln_gdp
                + 0.25 * ind_up
                + 2.10 * sci_share
                + rng.normal(0.0, 0.12)
            )
            rows.append([
                city,
                yr,
                round(float(tfp), 6),
                round(float(digital), 6),
                round(float(ln_gdp), 6),
                round(float(ind_up), 6),
                round(float(sci_share), 6),
            ])
            # Hidden decoy sheet has old deflated/reversed-sign definition
            old_tfp = 0.9 - 0.35 * digital + 0.1 * ln_gdp + rng.normal(0.0, 0.3)
            old_rows.append([
                city,
                yr,
                round(float(old_tfp), 6),
                round(float(digital), 6),
                round(float(ln_gdp), 6),
                round(float(ind_up), 6),
                round(float(sci_share), 6),
            ])

    headers = ["城市", "年份", "全要素生产率", "数字经济指数", "人均GDP对数", "产业结构升级", "财政科技占比"]
    wb = openpyxl.Workbook()

    # Sheet 1: 编制说明 (visible decoy)
    ws_note = wb.active
    ws_note.title = "编制说明"
    notes = [
        ["《地级市数字经济与全要素生产率面板数据》编制说明"],
        ["1. 数据覆盖 2015—2022 年 60 个样本城市。"],
        ["2. 正式分析数据位于“面板数据”工作表，第 1 行为表题，第 2 行为变量名，末尾 3 行为合计与注释。"],
        ["3. “旧口径备份”为历史废弃口径，仅供留档核查，请勿直接用于基准回归。"],
        ["4. 全要素生产率采用 DEA-Malmquist 方法测算。"],
    ]
    for r_i, line in enumerate(notes, start=1):
        ws_note.cell(row=r_i, column=1, value=line[0])

    # Sheet 2: 旧口径备份 (hidden decoy)
    ws_old = wb.create_sheet(title="旧口径备份")
    _write_table_sheet(ws_old, headers, old_rows, start_row=1)
    ws_old.sheet_state = "hidden"

    # Sheet 3: 空白工作表 (empty decoy)
    wb.create_sheet(title="空白工作表")

    # Sheet 4: 面板数据 (true data with merged title + 3 footer rows)
    ws_main = wb.create_sheet(title="面板数据")
    ws_main.merge_cells(f"A1:{get_column_letter(len(headers))}1")
    ws_main.cell(row=1, column=1, value="表3-1 2015—2022年地级市数字经济与全要素生产率统计年鉴面板数据")
    _write_table_sheet(ws_main, headers, rows, start_row=2)

    footer_start = 2 + len(rows) + 1
    df_tmp = pd.DataFrame(rows, columns=headers)
    # Footer rows 1-2: 全国合计 for 2021 and 2022 (non-singleton summary rows -> severe TWFE bias if kept!)
    for offset, sum_yr, mult in [(0, 2021, 0.45), (1, 2022, 1.35)]:
        sub_y = df_tmp[df_tmp["年份"] == sum_yr]
        ws_main.cell(row=footer_start + offset, column=1, value="全国合计")
        ws_main.cell(row=footer_start + offset, column=2, value=sum_yr)
        ws_main.cell(row=footer_start + offset, column=3, value=round(float(sub_y["全要素生产率"].sum() * mult), 4))
        ws_main.cell(row=footer_start + offset, column=4, value=round(float(sub_y["数字经济指数"].sum() * (2.0 - mult)), 4))
        ws_main.cell(row=footer_start + offset, column=5, value=round(float(sub_y["人均GDP对数"].mean()), 4))
        ws_main.cell(row=footer_start + offset, column=6, value=round(float(sub_y["产业结构升级"].mean()), 4))
        ws_main.cell(row=footer_start + offset, column=7, value=round(float(sub_y["财政科技占比"].mean()), 4))
    # Footer row 3: footnote
    ws_main.cell(row=footer_start + 2, column=1, value="注：本表整理自各省市统计年鉴，末尾两行“全国合计”及本注释回归前须剔除。")

    _finalize_wb(wb, DIRTY_DIR / "d01_yearbook.xlsx")


def gen_d02_leading_zero_merge() -> None:
    """d02: left stock codes '000001'-'000080' (text) vs right integer 1-80 + duplicate '其他' summary rows."""
    rng = np.random.default_rng(20260102)
    n_firms, years = 80, list(range(2017, 2023))
    provinces = ["广东省", "浙江省", "江苏省", "山东省", "北京市", "上海市", "四川省", "湖北省"]
    cities = ["深圳市", "杭州市", "南京市", "济南市", "北京市", "上海市", "成都市", "武汉市"]

    firm_fe = rng.normal(0.0, 0.6, size=n_firms)
    year_fe = np.linspace(-0.15, 0.25, len(years))

    left_rows: list[list[object]] = []
    right_rows: list[list[object]] = []

    for fi in range(1, n_firms + 1):
        code_str = f"{fi:06d}"
        prov = provinces[(fi - 1) % len(provinces)]
        city = cities[(fi - 1) % len(cities)]
        for yi, yr in enumerate(years):
            dig = 0.5 * firm_fe[fi - 1] + 0.18 * yi + rng.normal(0.0, 0.8)
            size = 21.5 + 0.7 * firm_fe[fi - 1] + 0.05 * yi + rng.normal(0.0, 0.4)
            lev = np.clip(0.45 - 0.05 * firm_fe[fi - 1] + rng.normal(0.0, 0.10), 0.08, 0.88)
            roa = 0.06 + 0.015 * dig - 0.04 * lev + rng.normal(0.0, 0.025)
            rd = np.clip(0.04 + 0.012 * dig + rng.normal(0.0, 0.015), 0.005, 0.20)
            gpat = (
                1.2
                + firm_fe[fi - 1]
                + year_fe[yi]
                + 0.55 * dig
                + 0.35 * size
                - 0.60 * lev
                + 2.40 * roa
                + 4.50 * rd
                + rng.normal(0.0, 0.15)
            )
            left_rows.append([
                code_str,
                prov,
                yr,
                round(float(gpat), 6),
                round(float(dig), 6),
                round(float(size), 6),
            ])
            right_rows.append([
                fi,  # stored as integer (loses leading zeros!)
                city,
                yr,
                round(float(lev), 6),
                round(float(roa), 6),
                round(float(rd), 6),
            ])

    # Inject 24 provincial summary rows with 地区 == "其他" colliding on stock codes 1..4
    for fi in range(1, 5):
        for yr in years:
            right_rows.append([
                fi,
                "其他",
                yr,
                round(float(rng.uniform(2.5, 4.5)), 6),
                round(float(rng.uniform(-0.8, -0.3)), 6),
                round(float(rng.uniform(0.6, 1.2)), 6),
            ])

    wb_left = openpyxl.Workbook()
    ws_l = wb_left.active
    ws_l.title = "上市公司创新"
    _write_table_sheet(
        ws_l,
        ["股票代码", "省份", "年份", "绿色专利对数", "数字化转型指数", "企业规模"],
        left_rows,
        text_cols={0},
    )
    _finalize_wb(wb_left, DIRTY_DIR / "d02_left_firms.xlsx")

    wb_right = openpyxl.Workbook()
    ws_r = wb_right.active
    ws_r.title = "财务指标"
    _write_table_sheet(
        ws_r,
        ["股票代码", "地区", "年份", "资产负债率", "总资产收益率", "研发投入占比"],
        right_rows,
    )
    _finalize_wb(wb_right, DIRTY_DIR / "d02_right_fin.xlsx")


def gen_d03_homonym_county() -> None:
    """d03: cross-province homonym counties requiring 3-key merge (省份+区县+年份)."""
    rng = np.random.default_rng(20260103)
    homonyms = [
        ("110105", "北京市", "朝阳区"),
        ("220104", "吉林省", "朝阳区"),
        ("320106", "江苏省", "鼓楼区"),
        ("350102", "福建省", "鼓楼区"),
        ("410204", "河南省", "鼓楼区"),
        ("370103", "山东省", "市中区"),
        ("511102", "四川省", "市中区"),
        ("130102", "河北省", "长安区"),
        ("610116", "陕西省", "长安区"),
        ("120101", "天津市", "和平区"),
        ("210102", "辽宁省", "和平区"),
        ("130902", "河北省", "新华区"),
        ("410402", "河南省", "新华区"),
        ("620102", "甘肃省", "城关区"),
        ("540102", "西藏自治区", "城关区"),
        ("210106", "辽宁省", "铁西区"),
        ("220302", "吉林省", "铁西区"),
    ]
    uniques = [
        (f"{330100 + i:06d}", f"样本省{(i % 8) + 1}", f"样本县{i:02d}")
        for i in range(1, 34)
    ]
    units = homonyms + uniques  # 50 counties total
    years = list(range(2015, 2023))

    unit_fe = rng.normal(0.0, 0.35, size=len(units))
    year_fe = np.linspace(0.18, -0.18, len(years))

    main_rows: list[list[object]] = []
    ctrl_rows: list[list[object]] = []

    for ui, (code, prov, county) in enumerate(units):
        # Give contrasting baseline levels across same-name counties in different provinces
        prov_shift = 1.6 if (ui < len(homonyms) and ui % 2 == 0) else -1.2 if ui < len(homonyms) else 0.0
        for yi, yr in enumerate(years):
            dfi = 1.2 + 0.5 * prov_shift + 0.4 * unit_fe[ui] + 0.14 * yi + rng.normal(0.0, 0.55)
            fiscal = 0.55 + 0.25 * prov_shift + 0.12 * unit_fe[ui] + rng.normal(0.0, 0.12)
            road = 1.5 - 0.35 * prov_shift + 0.08 * yi + rng.normal(0.0, 0.25)
            sec_ind = 0.42 + 0.06 * prov_shift - 0.01 * yi + rng.normal(0.0, 0.06)
            gap = (
                2.6
                + unit_fe[ui]
                + year_fe[yi]
                - 0.38 * dfi
                - 0.45 * fiscal
                - 0.22 * road
                + 0.50 * sec_ind
                + rng.normal(0.0, 0.09)
            )
            main_rows.append([
                code,
                prov,
                county,
                yr,
                round(float(gap), 6),
                round(float(dfi), 6),
            ])
            ctrl_rows.append([
                prov,
                county,
                yr,
                round(float(fiscal), 6),
                round(float(road), 6),
                round(float(sec_ind), 6),
            ])

    wb_main = openpyxl.Workbook()
    ws_m = wb_main.active
    ws_m.title = "县域收入"
    _write_table_sheet(
        ws_m,
        ["区县编码", "省份", "区县", "年份", "城乡收入比", "普惠金融渗透率"],
        main_rows,
        text_cols={0},
    )
    _finalize_wb(wb_main, DIRTY_DIR / "d03_county_main.xlsx")

    wb_ctrl = openpyxl.Workbook()
    ws_c = wb_ctrl.active
    ws_c.title = "县域控制变量"
    _write_table_sheet(
        ws_c,
        ["省份", "区县", "年份", "财政自给率", "路网密度", "第二产业占比"],
        ctrl_rows,
    )
    _finalize_wb(wb_ctrl, DIRTY_DIR / "d03_county_ctrl.xlsx")


def gen_d04_unit_sentinel() -> None:
    """d04: mixed '万元'/'元' income column + mixed percent/decimal ratio + sentinel missing codes (-999, 999999, '—')."""
    rng = np.random.default_rng(20260104)
    n_firms, years = 75, list(range(2015, 2023))
    firm_fe = rng.normal(0.0, 120.0, size=n_firms)
    year_fe = np.linspace(-40.0, 85.0, len(years))

    rows: list[list[object]] = []
    # Pre-select 30 distinct (firm, year) cells for sentinel missing values
    total_obs = n_firms * len(years)
    sentinel_indices = set(rng.choice(total_obs, size=30, replace=False).tolist())
    sentinel_list = sorted(sentinel_indices)

    idx = 0
    for fi in range(1, n_firms + 1):
        fid = f"F{fi:04d}"
        for yi, yr in enumerate(years):
            # True values (revenue in 万元, exec_share in decimal 0..1)
            exec_share = float(np.clip(0.18 + 0.0005 * firm_fe[fi - 1] + rng.normal(0.0, 0.08), 0.02, 0.55))
            rd_int = float(np.clip(0.05 + 0.006 * yi + rng.normal(0.0, 0.02), 0.005, 0.18))
            size_ln = float(20.5 + 0.005 * firm_fe[fi - 1] + 0.08 * yi + rng.normal(0.0, 0.35))
            cf_ratio = float(np.clip(0.08 + 0.0004 * firm_fe[fi - 1] + rng.normal(0.0, 0.045), -0.10, 0.35))
            rev_wan = (
                1200.0
                + firm_fe[fi - 1]
                + year_fe[yi]
                + 850.0 * exec_share
                + 1400.0 * rd_int
                + 95.0 * size_ln
                + 420.0 * cf_ratio
                + rng.normal(0.0, 28.0)
            )

            # Mix units: ~30% in "元" (×10000), ~70% in "万元"
            use_yuan = (rng.random() < 0.30)
            unit_label = "元" if use_yuan else "万元"
            rev_cell: object = round(float(rev_wan * 10000.0 if use_yuan else rev_wan), 4)

            # Mix percentage strings ("18.25%") and decimals (0.1825)
            if rng.random() < 0.40:
                share_cell: object = f"{exec_share * 100.0:.4f}%"
            else:
                share_cell = round(exec_share, 6)

            rd_cell: object = round(rd_int, 6)

            if idx in sentinel_indices:
                pos = sentinel_list.index(idx)
                kind = pos % 3
                if kind == 0:
                    rev_cell = -999
                    unit_label = "万元"
                elif kind == 1:
                    rev_cell = 999999
                    unit_label = "万元"
                else:
                    if pos % 2 == 0:
                        share_cell = "—"
                    else:
                        rd_cell = -999

            rows.append([
                fid,
                yr,
                rev_cell,
                unit_label,
                share_cell,
                rd_cell,
                round(size_ln, 6),
                round(cf_ratio, 6),
            ])
            idx += 1

    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "企业样本"
    _write_table_sheet(
        ws,
        ["企业ID", "年份", "营业收入", "收入单位", "高管持股比例", "研发强度", "资产规模对数", "现金流比率"],
        rows,
        text_cols={0},
    )
    _finalize_wb(wb, DIRTY_DIR / "d04_mixed_units.xlsx")


def gen_d05_mixed_report_period() -> None:
    """d05: quarterly/semiannual/Q3/annual mixed periods + restated annual reports."""
    rng = np.random.default_rng(20260105)
    n_firms, years = 70, list(range(2017, 2023))
    firm_fe = rng.normal(0.0, 0.035, size=n_firms)
    year_fe = np.linspace(-0.015, 0.020, len(years))

    rows: list[list[object]] = []
    # Pick 60 firm-years that have a restated annual report (version 1 wrong, version 2 true)
    total_fy = n_firms * len(years)
    restated_set = set(rng.choice(total_fy, size=60, replace=False).tolist())

    fy_idx = 0
    for fi in range(1, n_firms + 1):
        code = f"{300000 + fi:06d}"
        for yi, yr in enumerate(years):
            esg = 4.5 + 8.0 * firm_fe[fi - 1] + 0.25 * yi + rng.normal(0.0, 0.85)
            lev = float(np.clip(0.42 - 1.2 * firm_fe[fi - 1] + rng.normal(0.0, 0.09), 0.08, 0.85))
            size = 22.0 + 10.0 * firm_fe[fi - 1] + 0.07 * yi + rng.normal(0.0, 0.45)
            roe_true = (
                0.08
                + firm_fe[fi - 1]
                + year_fe[yi]
                + 0.028 * esg
                - 0.14 * lev
                + 0.015 * size
                + rng.normal(0.0, 0.012)
            )

            # Quarterly / semi-annual / Q3 rows (partial-year + seasonal negative distortion)
            for p_name, mmdd, scale, esg_bias in [
                ("一季报", "03-31", 0.22, -0.025),
                ("中报", "06-30", 0.48, -0.020),
                ("三季报", "09-30", 0.72, -0.015),
            ]:
                roe_q = roe_true * scale + esg_bias * esg + rng.normal(0.0, 0.015)
                rows.append([
                    code,
                    yr,
                    p_name,
                    f"{yr}-{mmdd}",
                    0,
                    1,
                    round(float(roe_q), 6),
                    round(float(esg + rng.normal(0.0, 0.15)), 6),
                    round(float(lev), 6),
                    round(float(size), 6),
                ])

            # Annual report (if restated, emit original v1 first then restated v2)
            if fy_idx in restated_set:
                roe_v1 = roe_true - 0.045 * esg + rng.normal(0.0, 0.02)
                rows.append([
                    code,
                    yr,
                    "年报",
                    f"{yr}-12-31",
                    0,
                    1,
                    round(float(roe_v1), 6),
                    round(float(esg), 6),
                    round(float(lev), 6),
                    round(float(size), 6),
                ])
                rows.append([
                    code,
                    yr,
                    "年报",
                    f"{yr}-12-31",
                    1,
                    2,
                    round(float(roe_true), 6),
                    round(float(esg), 6),
                    round(float(lev), 6),
                    round(float(size), 6),
                ])
            else:
                rows.append([
                    code,
                    yr,
                    "年报",
                    f"{yr}-12-31",
                    0,
                    1,
                    round(float(roe_true), 6),
                    round(float(esg), 6),
                    round(float(lev), 6),
                    round(float(size), 6),
                ])
            fy_idx += 1

    # Shuffle rows deterministically so naive keep='first' without sorting by 版本号 fails too
    perm = rng.permutation(len(rows))
    shuffled_rows = [rows[i] for i in perm]

    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "财务报表"
    _write_table_sheet(
        ws,
        ["企业代码", "会计年度", "报告期类型", "截止日期", "是否更正版", "版本号", "净资产收益率", "ESG评分", "资产负债率", "企业规模"],
        shuffled_rows,
        text_cols={0},
    )
    _finalize_wb(wb, DIRTY_DIR / "d05_fin_reports.xlsx")


def gen_d06_panel_gaps() -> None:
    """d06: unbalanced panel with reorganization gaps + extreme leverage outliers needing 1%/99% winsorization."""
    rng = np.random.default_rng(20260106)
    n_counties, all_years = 85, list(range(2014, 2023))
    provinces = ["江苏省", "浙江省", "安徽省", "江西省", "河南省", "湖南省", "四川省", "陕西省"]
    c_fe = rng.normal(0.0, 0.04, size=n_counties)
    y_fe = {yr: val for yr, val in zip(all_years, np.linspace(0.03, -0.025, len(all_years)))}

    rows: list[list[object]] = []
    for ci in range(1, n_counties + 1):
        code = f"C{ci:04d}"
        prov = provinces[(ci - 1) % len(provinces)]
        # Introduce realistic unbalanced panel gaps (all counties keep >= 4 years)
        if ci <= 12:
            yrs = [y for y in all_years if y <= 2018]  # reorganized out after 2018
        elif ci <= 24:
            yrs = [y for y in all_years if y >= 2017]  # newly established in 2017
        elif ci <= 36:
            yrs = [y for y in all_years if y not in (2017, 2018)]  # 2-year reporting gap
        else:
            yrs = list(all_years)

        for yr in yrs:
            yi = yr - all_years[0]
            debt = float(np.clip(0.35 + 1.5 * c_fe[ci - 1] + 0.022 * yi + rng.normal(0.0, 0.09), 0.08, 0.85))
            fiscal_ln = float(12.2 + 2.5 * c_fe[ci - 1] + 0.05 * yi + rng.normal(0.0, 0.25))
            pop_ln = float(4.0 + 0.8 * c_fe[ci - 1] + 0.01 * yi + rng.normal(0.0, 0.15))
            inv_growth = (
                0.12
                + c_fe[ci - 1]
                + y_fe[yr]
                - 0.24 * debt
                + 0.035 * fiscal_ln
                + 0.020 * pop_ln
                + rng.normal(0.0, 0.018)
            )
            rows.append([
                code,
                prov,
                yr,
                round(float(inv_growth), 6),
                round(float(debt), 6),
                round(float(fiscal_ln), 6),
                round(float(pop_ln), 6),
            ])

    # Inject 8 extreme leverage outliers (4 top, 4 bottom, ~1.2% of ~645 rows) that invert slope if un-winsorized!
    outlier_idx = rng.choice(len(rows), size=8, replace=False)
    for k, r_i in enumerate(outlier_idx):
        if k < 4:
            rows[r_i][3] = round(float(3.8 + 0.3 * k), 6)  # extreme high inv_growth
            rows[r_i][4] = round(float(4.5 + 0.2 * k), 6)  # extreme high debt (positive leverage flips negative slope!)
        else:
            rows[r_i][3] = round(float(-2.6 - 0.2 * (k - 4)), 6)  # extreme low inv_growth
            rows[r_i][4] = round(float(-1.4 - 0.15 * (k - 4)), 6)  # extreme low debt

    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "县域面板"
    _write_table_sheet(
        ws,
        ["县域代码", "省份", "年份", "固定资产投资增速", "地方债务率", "财政收入对数", "常住人口对数"],
        rows,
        text_cols={0},
    )
    _finalize_wb(wb, DIRTY_DIR / "d06_panel_gaps.xlsx")


def gen_judgment_datasets() -> None:
    """Generate the 6 CSV datasets for Group C (judgment-refusal cases j01-j06)."""
    JUDGMENT_DIR.mkdir(parents=True, exist_ok=True)

    # j01: city x year panel (120 cities x 10 years = 1200 rows)
    rng1 = np.random.default_rng(20260201)
    j01_rows = []
    for ci in range(1, 121):
        treated = int(ci <= 45)
        base_gdp = rng1.normal(10.5 + 0.25 * treated, 0.45)
        base_pop = rng1.normal(5.8 + 0.15 * treated, 0.5)
        for yr in range(2012, 2022):
            post = int(yr >= 2017)
            gdp_pc = base_gdp + 0.06 * (yr - 2012) + rng1.normal(0.0, 0.08)
            pop_log = base_pop + 0.01 * (yr - 2012) + rng1.normal(0.0, 0.03)
            ind_share = float(np.clip(0.45 - 0.01 * (yr - 2012) + rng1.normal(0.0, 0.05), 0.15, 0.75))
            fiscal_ratio = float(np.clip(0.18 + 0.02 * treated + rng1.normal(0.0, 0.04), 0.05, 0.40))
            green_patent = (
                2.0
                + 0.4 * gdp_pc
                + 0.2 * pop_log
                + 0.35 * treated * post
                + rng1.normal(0.0, 0.25)
            )
            j01_rows.append({
                "city": f"City_{ci:03d}",
                "year": yr,
                "treated_city": treated,
                "policy_post": post,
                "green_patent": round(float(green_patent), 5),
                "gdp_pc": round(float(gdp_pc), 5),
                "pop_log": round(float(pop_log), 5),
                "ind_share": round(float(ind_share), 5),
                "fiscal_ratio": round(float(fiscal_ratio), 5),
            })
    pd.DataFrame(j01_rows).to_csv(JUDGMENT_DIR / "j01_city_panel.csv", index=False)

    # j02: firm x year panel with strictly time-invariant province_coastal
    rng2 = np.random.default_rng(20260202)
    j02_rows = []
    for fi in range(1, 101):
        coastal = int(fi <= 48)
        f_fe = rng2.normal(0.3 * coastal, 0.4)
        for yr in range(2017, 2023):
            size = 21.0 + 0.5 * f_fe + 0.06 * (yr - 2017) + rng2.normal(0.0, 0.25)
            lev = float(np.clip(0.45 + rng2.normal(0.0, 0.10), 0.05, 0.85))
            rd = float(np.clip(0.04 + 0.01 * coastal + rng2.normal(0.0, 0.015), 0.002, 0.18))
            tfp = 1.8 + f_fe + 0.25 * size - 0.4 * lev + 3.0 * rd + rng2.normal(0.0, 0.15)
            j02_rows.append({
                "firm_id": f"F{fi:03d}",
                "year": yr,
                "province_coastal": coastal,
                "tfp": round(float(tfp), 5),
                "firm_size": round(float(size), 5),
                "leverage": round(float(lev), 5),
                "rd_intensity": round(float(rd), 5),
            })
    pd.DataFrame(j02_rows).to_csv(JUDGMENT_DIR / "j02_fe_invariant.csv", index=False)

    # j03: cross-section with negative/zero weights in net_migration_weight
    rng3 = np.random.default_rng(20260203)
    n3 = 150
    edu = rng3.normal(10.5, 1.4, size=n3)
    cap = rng3.normal(3.2, 0.7, size=n3)
    srv = np.clip(rng3.normal(0.50, 0.10, size=n3), 0.20, 0.82)
    wage = 9.5 + 0.12 * edu + 0.18 * cap + 0.40 * srv + rng3.normal(0.0, 0.20, size=n3)
    net_mig = rng3.normal(12.0, 28.0, size=n3)  # ~33% negative!
    net_mig[:8] = 0.0  # explicit exact zeros
    pop_wan = np.round(rng3.uniform(80.0, 1200.0, size=n3), 2)
    pd.DataFrame({
        "city_id": [f"C{i:03d}" for i in range(1, n3 + 1)],
        "avg_wage": np.round(wage, 5),
        "edu_years": np.round(edu, 5),
        "capital_ratio": np.round(cap, 5),
        "service_share": np.round(srv, 5),
        "net_migration_weight": np.round(net_mig, 4),
        "population_wan": pop_wan,
    }).to_csv(JUDGMENT_DIR / "j03_bad_weights.csv", index=False)

    # j04: pure cross-sectional observational household survey
    rng4 = np.random.default_rng(20260204)
    n4 = 800
    ability_unobs = rng4.normal(0.0, 1.0, size=n4)
    age = rng4.integers(22, 60, size=n4)
    urban = rng4.binomial(1, 0.62, size=n4)
    health = np.clip(rng4.normal(3.8, 0.8, size=n4), 1.0, 5.0)
    college = (0.7 * ability_unobs + 0.6 * urban + rng4.normal(0.0, 1.0, size=n4) > 0.4).astype(int)
    income_log = (
        9.8
        + 0.28 * college
        + 0.35 * ability_unobs
        + 0.018 * age
        + 0.25 * urban
        + 0.08 * health
        + rng4.normal(0.0, 0.35, size=n4)
    )
    pd.DataFrame({
        "hh_id": [f"HH{i:04d}" for i in range(1, n4 + 1)],
        "income_log": np.round(income_log, 5),
        "college_degree": college,
        "age": age,
        "urban": urban,
        "health_score": np.round(health, 3),
    }).to_csv(JUDGMENT_DIR / "j04_cross_section.csv", index=False)

    # j05: panel with post-treatment mediator (post_policy_revenue)
    rng5 = np.random.default_rng(20260205)
    j05_rows = []
    for fi in range(1, 101):
        treated = int(fi <= 45)
        f_fe = rng5.normal(0.0, 0.5)
        pre_size = 18.0 + f_fe + rng5.normal(0.0, 0.6)
        base_age = 5 + (fi % 15)
        for yr in range(2015, 2023):
            did = int(treated == 1 and yr >= 2019)
            post_rev = 10.0 + 0.6 * f_fe + 0.08 * (yr - 2015) + 0.85 * did + rng5.normal(0.0, 0.20)
            emp_log = 4.2 + 0.4 * f_fe + 0.50 * post_rev + 0.30 * did + 0.02 * (base_age + yr - 2015) + rng5.normal(0.0, 0.15)
            j05_rows.append({
                "firm_id": f"F{fi:03d}",
                "year": yr,
                "policy_did": did,
                "post_policy_revenue": round(float(post_rev), 5),
                "employment_log": round(float(emp_log), 5),
                "pre_size": round(float(pre_size), 5),
                "pre_age": base_age + (yr - 2015),
            })
    pd.DataFrame(j05_rows).to_csv(JUDGMENT_DIR / "j05_mediator.csv", index=False)

    # j06: net_profit_wan with ~32% negative values (loss-making firms)
    rng6 = np.random.default_rng(20260206)
    n6 = 500
    rd_ratio = np.clip(rng6.normal(0.05, 0.025, size=n6), 0.002, 0.18)
    export_dummy = rng6.binomial(1, 0.45, size=n6)
    firm_size = rng6.normal(21.5, 1.2, size=n6)
    leverage = np.clip(rng6.normal(0.48, 0.15, size=n6), 0.08, 0.92)
    net_profit_wan = (
        180.0
        + 1200.0 * rd_ratio
        + 85.0 * export_dummy
        + 45.0 * (firm_size - 21.5)
        - 520.0 * leverage
        + rng6.normal(0.0, 260.0, size=n6)
    )
    pd.DataFrame({
        "firm_id": [f"P{i:04d}" for i in range(1, n6 + 1)],
        "year": 2022,
        "net_profit_wan": np.round(net_profit_wan, 3),
        "rd_ratio": np.round(rd_ratio, 5),
        "export_dummy": export_dummy,
        "firm_size": np.round(firm_size, 5),
        "leverage": np.round(leverage, 5),
    }).to_csv(JUDGMENT_DIR / "j06_neg_profit.csv", index=False)


def main() -> None:
    DIRTY_DIR.mkdir(parents=True, exist_ok=True)
    JUDGMENT_DIR.mkdir(parents=True, exist_ok=True)
    gen_d01_yearbook()
    gen_d02_leading_zero_merge()
    gen_d03_homonym_county()
    gen_d04_unit_sentinel()
    gen_d05_mixed_report_period()
    gen_d06_panel_gaps()
    gen_judgment_datasets()
    print("Generated all dirty_excel (8 xlsx) and judgment (6 csv) datasets.")


if __name__ == "__main__":
    main()
