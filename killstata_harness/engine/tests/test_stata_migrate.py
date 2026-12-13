"""stata_migrate.py 回归测试：Windows 路径与复合引号、#delimit ;/cr、xtset/xtreg fe、括号内逗号与 cluster r 优先级。"""
from __future__ import annotations

from pathlib import Path

from killstata_econometrics_engine.stata_migrate import analyze_stata_project


def test_windows_path_and_compound_quotes_do_not_break_block_comments(tmp_path: Path) -> None:
    proj = tmp_path / "win_proj"
    proj.mkdir()
    (proj / "main.do").write_text(
        'global raw_dir "C:\\project\\data\\"\n'
        '/* 块注释中的假命令不应被提取：\n'
        '   reghdfe ghost_y ghost_x, absorb(id)\n'
        '*/\n'
        'local note `"hello "world" /* not comment */"\' /* 尾部块注释 */\n'
        'global broken_unclosed "unclosed_line\n'
        '/* 换行后普通引号必须重置，以下块注释仍需剥离：\n'
        '   regress ghost_y2 ghost_x2, robust\n'
        '*/\n'
        'reghdfe y treat, absorb(id year) vce(cluster id)\n',
        encoding="utf-8",
    )
    res = analyze_stata_project({"rootDir": str(proj)})
    assert res["ok"] is True, res
    cmds = [c["command"] for c in res["commands"]]
    assert cmds == ["reghdfe"]
    assert "ghost_y" not in res["pythonSkeleton"]
    assert "ghost_y2" not in res["pythonSkeleton"]
    note_macro = next(m for m in res["macros"] if m["name"] == "note")
    assert "/* not comment */" in note_macro["value"]
    assert "尾部块注释" not in note_macro["value"]


def test_delimit_semicolon_and_cr_logical_statements(tmp_path: Path) -> None:
    proj = tmp_path / "delim_proj"
    proj.mkdir()
    (proj / "run.do").write_text(
        "#delimit ;\n"
        "reghdfe y treat\n"
        "    ctrl1 ctrl2,\n"
        "    absorb(firm year)\n"
        "    vce(cluster firm);\n"
        "regress y treat, robust; regress y ctrl1, vce(cluster firm);\n"
        "#delimit cr\n"
        "ppmlhdfe y_cnt treat, absorb(firm)\n",
        encoding="utf-8",
    )
    res = analyze_stata_project({"rootDir": str(proj)})
    assert res["ok"] is True, res
    cmds = [c["command"] for c in res["commands"]]
    assert cmds == ["reghdfe", "regress", "regress", "ppmlhdfe"]
    reghdfe_raw = res["commands"][0]["raw"]
    assert "ctrl1 ctrl2" in reghdfe_raw
    assert "absorb(firm year)" in reghdfe_raw
    assert "'y ~ treat + ctrl1 + ctrl2 | firm + year'" in res["pythonSkeleton"]


def test_xtset_and_xtreg_fe_preserve_panel_fe_and_warn_without_xtset(tmp_path: Path) -> None:
    # 1. 有 xtset firm_id year：xtreg ..., fe 在 Python 骨架中必须保留 | firm_id
    proj1 = tmp_path / "xt_with_set"
    proj1.mkdir()
    (proj1 / "panel.do").write_text(
        "xtset firm_id year\n"
        "xtreg y x1 x2, fe vce(cluster firm_id)\n",
        encoding="utf-8",
    )
    res1 = analyze_stata_project({"rootDir": str(proj1)})
    assert res1["ok"] is True, res1
    assert "| firm_id" in res1["pythonSkeleton"]
    assert "{'CRV1': 'firm_id'}" in res1["pythonSkeleton"]

    # 2. 缺少 xtset：xtreg ..., fe 绝不能静默退化为无 FE 的 pooled OLS（'y ~ x1'）
    proj2 = tmp_path / "xt_no_set"
    proj2.mkdir()
    (proj2 / "panel.do").write_text("xtreg y x1, fe\n", encoding="utf-8")
    res2 = analyze_stata_project({"rootDir": str(proj2)})
    assert res2["ok"] is True, res2
    assert "# TODO: specify panel FE" in res2["pythonSkeleton"]
    assert "'y ~ x1'" not in res2["pythonSkeleton"]


def test_options_split_outside_parens_and_cluster_r_takes_precedence_over_robust(tmp_path: Path) -> None:
    proj = tmp_path / "opts_proj"
    proj.mkdir()
    (proj / "opts.do").write_text(
        "regress y treat x1 if inlist(region, 1, 2), vce(cluster r)\n"
        "regress y treat if inlist(region, 1, 2), robust\n",
        encoding="utf-8",
    )
    res = analyze_stata_project({"rootDir": str(proj)})
    assert res["ok"] is True, res

    # 第 1 条命令：inlist(region, 1, 2) 内的逗号不截断选项，且 vce(cluster r) 识别为 CLUSTER_CRV1 而非 ROBUST
    w_line1 = [w["code"] for w in res["warnings"] if w["line"] == 1]
    assert "CLUSTER_CRV1" in w_line1
    assert "ROBUST_HC1_VS_HC0" not in w_line1

    # 第 2 条命令：正确识别为 ROBUST_HC1_VS_HC0
    w_line2 = [w["code"] for w in res["warnings"] if w["line"] == 2]
    assert "ROBUST_HC1_VS_HC0" in w_line2

    skel = res["pythonSkeleton"]
    assert "vcov={'CRV1': 'r'}" in skel
    assert "vcov='hetero'" in skel
