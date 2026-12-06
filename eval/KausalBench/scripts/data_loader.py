"""高速只读数据加载与 SHA-256 Parquet 缓存器（绝不修改任何源数据文件）。"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import Any

import pandas as pd

KB_ROOT = Path(__file__).resolve().parent.parent
REPO_ROOT = KB_ROOT.parent.parent
CACHE_DIR = KB_ROOT / ".cache" / "parsed"

_SHA_CACHE: dict[Path, str] = {}


def sha256_file(path: str | Path) -> str:
    p = Path(path).resolve()
    if p in _SHA_CACHE:
        return _SHA_CACHE[p]
    h = hashlib.sha256()
    with p.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            h.update(chunk)
    digest = h.hexdigest()
    _SHA_CACHE[p] = digest
    return digest


def resolve_data_path(rel_or_abs: str | Path) -> Path:
    p = Path(rel_or_abs)
    if p.is_absolute():
        return p
    for base in (KB_ROOT, REPO_ROOT):
        cand = (base / p).resolve()
        if cand.exists():
            return cand
    return (KB_ROOT / p).resolve()


def _cache_key(file_sha: str, ext: str, kwargs: dict[str, Any]) -> str:
    blob = json.dumps({"sha": file_sha, "ext": ext, "kwargs": kwargs}, sort_keys=True, default=str)
    return hashlib.sha256(blob.encode("utf-8")).hexdigest()[:24]


def load_readonly_table(
    path: str | Path,
    *,
    sheet_name: str | int | None = 0,
    header: int | list[int] | None = 0,
    dtype: dict[str, Any] | None = None,
    convert_categoricals: bool = False,
    use_cache: bool = True,
) -> pd.DataFrame:
    """只读加载 `.xlsx` / `.xls` / `.dta` / `.csv`，并按文件 SHA-256 缓存为 Parquet。"""
    resolved = resolve_data_path(path)
    if not resolved.is_file():
        raise FileNotFoundError(f"Input file not found: {resolved}")

    ext = resolved.suffix.lower()
    file_sha = sha256_file(resolved)
    cache_params = {
        "sheet_name": sheet_name if ext in (".xlsx", ".xlsm", ".xls") else None,
        "header": header,
        "dtype": {k: str(v) for k, v in (dtype or {}).items()},
        "convert_categoricals": convert_categoricals if ext == ".dta" else None,
    }
    cache_path = CACHE_DIR / f"{file_sha[:16]}_{_cache_key(file_sha, ext, cache_params)}.parquet"

    if use_cache and cache_path.is_file():
        try:
            return pd.read_parquet(cache_path)
        except Exception:
            pass

    if ext == ".csv":
        df = pd.read_csv(resolved, header=header, dtype=dtype)
    elif ext == ".dta":
        df = pd.read_stata(resolved, convert_categoricals=convert_categoricals)
    elif ext in (".xlsx", ".xlsm"):
        df = pd.read_excel(resolved, sheet_name=sheet_name, header=header, dtype=dtype, engine="openpyxl")
    elif ext == ".xls":
        df = pd.read_excel(resolved, sheet_name=sheet_name, header=header, dtype=dtype, engine="xlrd")
    else:
        raise ValueError(f"Unsupported extension: {ext} ({resolved})")

    if use_cache:
        try:
            CACHE_DIR.mkdir(parents=True, exist_ok=True)
            # Only cache when columns are unique strings and arrow-serializable
            if not isinstance(df.columns, pd.MultiIndex) and all(isinstance(c, str) for c in df.columns) and df.columns.is_unique:
                safe_df = df.copy()
                for col in safe_df.columns:
                    if safe_df[col].dtype == object:
                        non_null = safe_df[col].dropna()
                        if len(non_null) > 0 and len({type(x) for x in non_null.head(50)}) > 1:
                            safe_df[col] = safe_df[col].astype("string")
                tmp_path = cache_path.with_suffix(".tmp.parquet")
                safe_df.to_parquet(tmp_path, index=False)
                tmp_path.replace(cache_path)
        except Exception:
            pass

    return df
