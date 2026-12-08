from __future__ import annotations

import codecs
import hashlib
import json
import os
from pathlib import Path
import tempfile
from typing import Any

from hypothesis import given, settings, strategies as st
import numpy as np
import pandas as pd
import pytest

from killstata_econometrics_engine.errors import EngineError
from killstata_econometrics_engine.fs_safety import (
    is_secure_dir_stat,
    is_secure_file_stat,
    safe_open_read_flags,
)
from killstata_econometrics_engine.ledger import SampleFlow, check_sample_flow
from killstata_econometrics_engine.r_bridge import RBridge, validate_r_path
from killstata_econometrics_engine.result_schema import validate_result_record
from killstata_econometrics_engine.save_result import save_result, save_structured_result
from killstata_econometrics_engine.sdk_econometrics import fit_fe, fit_ols
from killstata_econometrics_engine.stata_bridge import StataBridge, validate_stata_path
from killstata_econometrics_engine.tables import preview_table, read_table


_CI_SETTINGS = settings(derandomize=True, max_examples=150, deadline=None)


# ---------------------------------------------------------------------------
# I1: save_result polymorphism & byte determinism
# ---------------------------------------------------------------------------


_TERM_NAMES = st.lists(
    st.sampled_from(["x1", "x2", "营收增长率", "资产负债率", "处理组", "政策冲击", "z_ctrl"]),
    min_size=1,
    max_size=4,
    unique=True,
)
_POLY_NUM = st.one_of(
    st.floats(min_value=-1e4, max_value=1e4, allow_nan=False, allow_infinity=False),
    st.just(float("nan")),
    st.just(float("inf")),
    st.just(float("-inf")),
    st.booleans(),
)


@_CI_SETTINGS
@given(
    names=_TERM_NAMES,
    estimates=st.lists(_POLY_NUM, min_size=4, max_size=4),
    std_errors=st.lists(
        st.one_of(
            st.floats(min_value=1e-4, max_value=10.0, allow_nan=False, allow_infinity=False),
            st.just(float("nan")),
            st.booleans(),
        ),
        min_size=4,
        max_size=4,
    ),
    nobs=st.one_of(st.integers(min_value=10, max_value=5000), st.booleans()),
    sparse_index=st.booleans(),
)
def test_i1_save_result_polymorphism_and_byte_determinism(
    names: list[str],
    estimates: list[Any],
    std_errors: list[Any],
    nobs: Any,
    sparse_index: bool,
) -> None:
    k = len(names)
    est = estimates[:k]
    se = std_errors[:k]
    has_invalid = (
        isinstance(nobs, bool)
        or any(isinstance(v, bool) or not np.isfinite(float(v)) for v in est)
        or any(isinstance(v, bool) or not np.isfinite(float(v)) for v in se)
    )

    with tempfile.TemporaryDirectory(prefix="ks_i1_") as td:
        p1 = Path(td) / "r1.json"
        p2 = Path(td) / "r2.json"

        if has_invalid:
            with pytest.raises((EngineError, ValueError, TypeError)):
                save_structured_result(
                    path=p1,
                    method="ols",
                    library="statsmodels",
                    nobs=nobs,
                    dependent="收益率",
                    terms=names,
                    estimates=est,
                    std_errors=se,
                    csv_table=False,
                )
            return

        rec1 = save_structured_result(
            path=p1,
            method="ols",
            library="statsmodels",
            nobs=nobs,
            dependent="收益率",
            terms=names,
            estimates=est,
            std_errors=se,
            csv_table=False,
        )
        save_structured_result(
            path=p2,
            method="ols",
            library="statsmodels",
            nobs=nobs,
            dependent="收益率",
            terms=names,
            estimates=est,
            std_errors=se,
            csv_table=False,
        )
        assert validate_result_record(rec1) in (1, 2)
        assert hashlib.sha256(p1.read_bytes()).hexdigest() == hashlib.sha256(p2.read_bytes()).hexdigest()

        # Also exercise save_result on a real OLS EconometricResult with sparse index & Chinese columns
        if sparse_index:
            idx = [10 * i + 7 for i in range(16)]
        else:
            idx = list(range(16))
        rng = np.random.default_rng(42)
        df = pd.DataFrame(
            {
                "收益率": rng.normal(size=16),
                "资产规模": rng.normal(size=16),
            },
            index=idx,
        )
        fit = fit_ols(df, "收益率", ["资产规模"], vcov="HC1")
        o1 = Path(td) / "ols1.json"
        o2 = Path(td) / "ols2.json"
        save_result(fit, o1, data=df, csv_table=False)
        save_result(fit, o2, data=df, csv_table=False)
        doc1 = json.loads(o1.read_text(encoding="utf-8"))
        assert validate_result_record(doc1) in (1, 2)
        assert hashlib.sha256(o1.read_bytes()).hexdigest() == hashlib.sha256(o2.read_bytes()).hexdigest()


# ---------------------------------------------------------------------------
# I2: SampleFlow conservation
# ---------------------------------------------------------------------------


_OP_STRATEGY = st.lists(
    st.one_of(
        st.tuples(st.just("keep"), st.integers(min_value=0, max_value=100)),
        st.tuples(st.just("note"), st.just(0)),
        st.tuples(st.just("rebase"), st.integers(min_value=0, max_value=60)),
    ),
    min_size=1,
    max_size=10,
)


@_CI_SETTINGS
@given(
    initial_rows=st.integers(min_value=0, max_value=80),
    ops=_OP_STRATEGY,
)
def test_i2_sample_flow_conservation(
    initial_rows: int,
    ops: list[tuple[str, int]],
) -> None:
    with tempfile.TemporaryDirectory(prefix="ks_i2_") as td:
        df = pd.DataFrame({"x": list(range(initial_rows))})
        flow = SampleFlow(df, "属性测试样本", root=td)
        total_keep_dropped = 0
        total_rebase_delta = 0

        for idx, (op, param) in enumerate(ops):
            if op == "keep":
                cur_n = len(df)
                keep_n = min(cur_n, param)
                mask = [i < keep_n for i in range(cur_n)]
                df = flow.keep(df, mask, f"筛选步骤{idx}")
                total_keep_dropped += cur_n - keep_n
            elif op == "note":
                df = flow.note(df, f"说明步骤{idx}")
            else:
                prev_n = len(df)
                df = pd.DataFrame({"x": list(range(param))})
                df = flow.rebase(df, f"重基步骤{idx}")
                total_rebase_delta += param - prev_n

        doc = flow.as_dict()
        assert check_sample_flow(doc) == []
        assert doc["startRows"] == initial_rows
        assert doc["finalRows"] == len(df)
        assert doc["finalRows"] == initial_rows - total_keep_dropped + total_rebase_delta


# ---------------------------------------------------------------------------
# I3: Encoding / UTF-16 / CRLF / Leading-Zero round-trip
# ---------------------------------------------------------------------------


_LEAD_ZERO_CODE = st.integers(min_value=1, max_value=99999).map(lambda n: f"0{n:05d}")
_ENC_CHOICE = st.sampled_from(["utf-8", "utf-8-sig", "gb18030", "utf-16-le-bom", "utf-16-be-bom"])
_NEWLINE_CHOICE = st.sampled_from(["\n", "\r\n"])


@_CI_SETTINGS
@given(
    codes=st.lists(_LEAD_ZERO_CODE, min_size=2, max_size=8),
    vals=st.lists(st.integers(min_value=-500, max_value=500), min_size=2, max_size=8),
    enc_mode=_ENC_CHOICE,
    newline=_NEWLINE_CHOICE,
)
def test_i3_encoding_utf16_crlf_leading_zero_roundtrip(
    codes: list[str],
    vals: list[int],
    enc_mode: str,
    newline: str,
) -> None:
    n = min(len(codes), len(vals))
    codes = codes[:n]
    vals = vals[:n]
    lines = ["股票代码,企业名称,指标值"]
    for i in range(n):
        lines.append(f"{codes[i]},测试公司{i},{vals[i]}")
    text = newline.join(lines) + newline

    if enc_mode == "utf-16-le-bom":
        raw = codecs.BOM_UTF16_LE + text.encode("utf-16-le")
    elif enc_mode == "utf-16-be-bom":
        raw = codecs.BOM_UTF16_BE + text.encode("utf-16-be")
    else:
        raw = text.encode(enc_mode)

    with tempfile.TemporaryDirectory(prefix="ks_i3_") as td:
        p = Path(td) / "roundtrip.csv"
        p.write_bytes(raw)
        df = read_table(p, cache=False, verbose=False)
        assert list(df.columns) == ["股票代码", "企业名称", "指标值"]
        assert list(df["股票代码"]) == codes
        assert [int(v) for v in df["指标值"].tolist()] == vals

        prev = preview_table(p, offset=0, limit=10)
        assert prev["columns"] == ["股票代码", "企业名称", "指标值"]
        assert [row["股票代码"] for row in prev["rows"]] == codes


# ---------------------------------------------------------------------------
# I4: Row-permutation invariance for fit_ols & fit_fe
# ---------------------------------------------------------------------------


@_CI_SETTINGS
@given(
    seed=st.integers(min_value=1, max_value=100_000),
    perm_seed=st.integers(min_value=1, max_value=100_000),
    n_entities=st.integers(min_value=5, max_value=10),
    n_periods=st.integers(min_value=3, max_value=5),
)
def test_i4_row_permutation_invariance_ols_and_fe(
    seed: int,
    perm_seed: int,
    n_entities: int,
    n_periods: int,
) -> None:
    rng = np.random.default_rng(seed)
    n = n_entities * n_periods
    entity = np.repeat(np.arange(n_entities), n_periods)
    period = np.tile(np.arange(n_periods), n_entities)
    x1 = rng.normal(loc=0.0, scale=2.0, size=n)
    x2 = rng.normal(loc=1.0, scale=1.5, size=n)
    fe_eff = rng.normal(scale=1.0, size=n_entities)[entity]
    y = 1.5 + 2.25 * x1 - 0.75 * x2 + fe_eff + rng.normal(scale=0.3, size=n)

    df = pd.DataFrame({"entity": entity, "period": period, "x1": x1, "x2": x2, "y": y})
    perm_rng = np.random.default_rng(perm_seed)
    perm_idx = perm_rng.permutation(n)
    df_perm = df.iloc[perm_idx].reset_index(drop=True)

    # OLS
    ols_a = fit_ols(df, "y", ["x1", "x2"], vcov="HC1")
    ols_b = fit_ols(df_perm, "y", ["x1", "x2"], vcov="HC1")
    assert ols_a.nobs == ols_b.nobs
    map_ols_a = dict(zip(ols_a.terms, ols_a.estimates))
    map_ols_b = dict(zip(ols_b.terms, ols_b.estimates))
    assert set(map_ols_a) == set(map_ols_b)
    for term in map_ols_a:
        assert abs(map_ols_a[term] - map_ols_b[term]) < 1e-10

    # FE (one-way entity FE)
    fe_a = fit_fe(df, "y", ["x1", "x2"], fe=["entity"], cluster=["entity"], vcov="CRV1")
    fe_b = fit_fe(df_perm, "y", ["x1", "x2"], fe=["entity"], cluster=["entity"], vcov="CRV1")
    assert fe_a.nobs == fe_b.nobs
    map_fe_a = dict(zip(fe_a.terms, fe_a.estimates))
    map_fe_b = dict(zip(fe_b.terms, fe_b.estimates))
    assert set(map_fe_a) == set(map_fe_b)
    for term in map_fe_a:
        assert abs(map_fe_a[term] - map_fe_b[term]) < 1e-10


# ---------------------------------------------------------------------------
# I5-py: Path safety (traversal, NUL, symlinks rejected 100%)
# ---------------------------------------------------------------------------


_SAFE_SEG = st.text(
    alphabet=st.sampled_from("abcdefghijklmnopqrstuvwxyz0123456789_-"),
    min_size=1,
    max_size=10,
)


@_CI_SETTINGS
@given(
    prefix=_SAFE_SEG,
    suffix=_SAFE_SEG,
    depth=st.integers(min_value=2, max_value=6),
    attack_kind=st.sampled_from(["traversal", "nul", "crlf", "symlink"]),
)
def test_i5_path_safety_rejects_traversal_nul_and_symlinks(
    prefix: str,
    suffix: str,
    depth: int,
    attack_kind: str,
) -> None:
    with tempfile.TemporaryDirectory(prefix="ks_i5_") as td:
        root = Path(td)
        ws_inputs = root / "workspace" / "inputs"
        ws_outputs = root / "workspace" / "outputs"
        outside = root / "outside_secret.txt"
        ws_inputs.mkdir(parents=True)
        ws_outputs.mkdir(parents=True)
        outside.write_text("secret", encoding="utf-8")

        r_bridge = RBridge(workspace_inputs=str(ws_inputs), workspace_outputs=str(ws_outputs))
        s_bridge = StataBridge(workspace_inputs=str(ws_inputs), workspace_outputs=str(ws_outputs))

        if attack_kind == "traversal":
            bad_rel = "/".join([".."] * depth) + f"/{prefix}_{suffix}.csv"
            r_res, r_err = r_bridge._resolve_allowed_file(bad_rel)
            s_res, s_err = s_bridge._resolve_allowed_file(bad_rel)
            assert r_res is None and r_err is not None
            assert s_res is None and s_err is not None
        elif attack_kind == "nul":
            bad_nul = f"{prefix}\x00{suffix}.csv"
            r_res, r_err = r_bridge._resolve_allowed_file(bad_nul)
            s_res, s_err = s_bridge._resolve_allowed_file(bad_nul)
            assert r_res is None and r_err is not None
            assert s_res is None and s_err is not None
            with pytest.raises(ValueError):
                validate_r_path(bad_nul)
            with pytest.raises(ValueError):
                validate_stata_path(bad_nul)
        elif attack_kind == "crlf":
            bad_nl = f"{prefix}\n{suffix}.csv"
            r_res, r_err = r_bridge._resolve_allowed_file(bad_nl)
            s_res, s_err = s_bridge._resolve_allowed_file(bad_nl)
            assert r_res is None and r_err is not None
            assert s_res is None and s_err is not None
            with pytest.raises(ValueError):
                validate_r_path(bad_nl)
            with pytest.raises(ValueError):
                validate_stata_path(bad_nl)
        else:
            # symlink inside workspace pointing outside
            link_path = ws_inputs / f"{prefix}_{suffix}_link.txt"
            os.symlink(outside, link_path)

            # fs_safety rejects symlinks via lstat & O_NOFOLLOW
            lst = os.lstat(link_path)
            assert is_secure_file_stat(lst) is False
            assert is_secure_dir_stat(lst) is False
            if hasattr(os, "O_NOFOLLOW"):
                with pytest.raises(OSError):
                    fd = os.open(link_path, safe_open_read_flags())
                    os.close(fd)

            # r_bridge & stata_bridge reject symlink escaping workspace
            r_res, r_err = r_bridge._resolve_allowed_file(str(link_path))
            s_res, s_err = s_bridge._resolve_allowed_file(str(link_path))
            assert r_res is None and r_err is not None
            assert s_res is None and s_err is not None
