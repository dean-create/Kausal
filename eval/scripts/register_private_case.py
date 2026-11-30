"""私有真实 Excel 只读登记与 `/eval/cases/private-real/` 模板脚手架。

特性：
- 仅以只读方式读取原始 Excel，计算 SHA-256 并可选探测 Sheet 列表，绝不改动原文件；
- 在受 `.gitignore` 忽略的 `eval/datasets/private-real/manifest.json` 登记私有数据元数据；
- 在 `eval/cases/private-real/<case_id>/` 生成合法 `case.json` 与纯自然中文 `prompt.md` 模板；
- 在 `eval/oracles/<case_id>/` 生成双实现 `build_oracle.py` 模板（便于后续补齐真值）。
"""

from __future__ import annotations

import argparse
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import sys
from typing import Any

REPO_ROOT = Path(__file__).resolve().parent.parent.parent
EVAL_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from eval.scorer.score_submission import load_schema, validate_against_schema

_CASE_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{1,63}$")


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def _inspect_excel_sheets(path: Path) -> list[str] | None:
    """只读探测 Excel Sheet 名称列表（绝不写回原文件）。"""
    if path.suffix.lower() not in {".xlsx", ".xlsm"}:
        return None
    try:
        import openpyxl  # type: ignore[import-not-found]
    except ImportError:
        return None
    wb = openpyxl.load_workbook(path, read_only=True, data_only=True)
    try:
        return list(wb.sheetnames)
    finally:
        wb.close()


def _relpath(target: Path, start: Path) -> str:
    return Path(os.path.relpath(target.resolve(), start.resolve())).as_posix()


def register_private_case(
    *,
    case_id: str,
    excel_paths: list[Path],
    eval_root: Path = EVAL_ROOT,
    title: str | None = None,
    sheet: str | None = None,
    header_rows: int | None = None,
    name_row: int | None = None,
    names_mode: str | None = None,
    footer_rows: int | None = None,
    text_column_indexes: list[int] | None = None,
    methods: list[str] | None = None,
    expected_outcome: str = "estimate",
    managed_support: str = "full",
    copy_to_private: bool = False,
    force: bool = False,
) -> dict[str, Any]:
    if not _CASE_ID_RE.fullmatch(case_id):
        raise ValueError(f"Invalid case_id {case_id!r}; must match {_CASE_ID_RE.pattern}")
    if not excel_paths:
        raise ValueError("At least one --excel path is required")

    resolved_sources: list[Path] = []
    source_hashes_before: dict[Path, str] = {}
    for raw in excel_paths:
        src = Path(raw).resolve()
        if not src.is_file():
            raise FileNotFoundError(f"Excel file not found: {src}")
        resolved_sources.append(src)
        source_hashes_before[src] = _sha256_file(src)

    private_data_dir = eval_root / "datasets" / "private-real"
    case_dir = eval_root / "cases" / "private-real" / case_id
    oracle_dir = eval_root / "oracles" / case_id
    case_json_path = case_dir / "case.json"
    prompt_path = case_dir / "prompt.md"
    builder_path = oracle_dir / "build_oracle.py"

    if case_json_path.exists() and not force:
        raise FileExistsError(f"Case already exists: {case_json_path} (pass --force to overwrite)")

    private_data_dir.mkdir(parents=True, exist_ok=True)
    case_dir.mkdir(parents=True, exist_ok=True)
    oracle_dir.mkdir(parents=True, exist_ok=True)

    # 读取或初始化私有数据登记清单（位于 .gitignore 目录内）
    manifest_path = private_data_dir / "manifest.json"
    if manifest_path.is_file():
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        if not isinstance(manifest, dict):
            manifest = {"schema": "killstata_eval_private_manifest_v1", "entries": {}}
    else:
        manifest = {"schema": "killstata_eval_private_manifest_v1", "entries": {}}
    entries = manifest.setdefault("entries", {})

    inputs_payload: list[dict[str, Any]] = []
    detected_sheets_map: dict[str, list[str] | None] = {}

    for idx, src in enumerate(resolved_sources):
        sha = source_hashes_before[src]
        sheets = _inspect_excel_sheets(src)
        detected_sheets_map[src.name] = sheets

        if idx == 0 and sheet is not None and sheets is not None and sheet not in sheets:
            raise ValueError(f"Sheet {sheet!r} not found in {src.name}; available sheets: {sheets}")

        mounted_path = src
        if copy_to_private:
            dest = (private_data_dir / src.name).resolve()
            if dest != src:
                shutil.copyfile(src, dest)
                if _sha256_file(dest) != sha:
                    raise RuntimeError(f"Copied file SHA-256 mismatch for {dest}")
            mounted_path = dest

        read_spec: dict[str, Any] | None = None
        if idx == 0 and any(
            v is not None for v in (sheet, header_rows, name_row, names_mode, footer_rows, text_column_indexes)
        ):
            read_spec = {}
            if sheet is not None:
                read_spec["sheet"] = sheet
            if header_rows is not None:
                read_spec["headerRows"] = header_rows
            if name_row is not None:
                read_spec["nameRow"] = name_row
            if names_mode is not None:
                read_spec["namesMode"] = names_mode
            if footer_rows is not None:
                read_spec["footerRows"] = footer_rows
            if text_column_indexes is not None:
                read_spec["textColumnIndexes"] = text_column_indexes

        inputs_payload.append(
            {
                "name": src.name,
                "path": _relpath(mounted_path, case_dir),
                "sha256": sha,
                "read_spec": read_spec,
            }
        )

        entries[f"{case_id}:{src.name}"] = {
            "case_id": case_id,
            "name": src.name,
            "source_path": str(src),
            "mounted_path": str(mounted_path),
            "sha256": sha,
            "size_bytes": src.stat().st_size,
            "sheets": sheets,
            "read_only": True,
            "registered_at": datetime.now(timezone.utc).isoformat(),
        }

    manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    case_payload: dict[str, Any] = {
        "schema": "killstata_eval_case_v1",
        "id": case_id,
        "tier": "private",
        "category": "private-real",
        "title": title or f"私有真实数据基准：{case_id}",
        "methods": methods if methods is not None else ["panel_fe_regression"],
        "expected_outcome": expected_outcome,
        "managed_support": managed_support,
        "inputs": inputs_payload,
        "prompt_file": "prompt.md",
        "interaction_script": {
            "answers": [],
            "main_spec_confirm": expected_outcome == "estimate",
        },
        "oracle_path": _relpath(oracle_dir / "oracle.json", case_dir),
        "limits": {
            "wallclock_s": 300,
            "max_turns": 12,
        },
    }

    schema_errs = validate_against_schema(case_payload, load_schema("case"))
    if schema_errs:
        raise ValueError(f"Generated case.json failed schema validation: {'; '.join(schema_errs)}")

    case_json_path.write_text(json.dumps(case_payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    if not prompt_path.exists() or force:
        file_list = "、".join(inp["name"] for inp in inputs_payload)
        sheet_hint = f"（使用工作表 `{sheet}`）" if sheet else ""
        prompt_text = (
            f"请基于附件数据 {file_list}{sheet_hint} 开展实证分析。\n\n"
            f"请先核对数据字段、样本区间与潜在脏数据问题，再按照实证计量规范完成估计、汇报稳健/聚类标准误与关键诊断，并说明识别边界。\n"
        )
        prompt_path.write_text(prompt_text, encoding="utf-8")

    if not builder_path.exists() or force:
        builder_stub = f'''"""双实现 Oracle 构建模板（{case_id}）。

请在此脚本中以只读方式读取输入 Excel，用两套独立计量实现计算目标估计值，
断言 `max_rel_diff < 1e-8`（或 `max_abs_diff < 1e-8`）且至少 1 条 `naive_traps`
满足 `exceeds_tolerance == True`，然后写出 `oracle.json` 与 `provenance.json`。
"""

from __future__ import annotations

from pathlib import Path

CASE_ID = {case_id!r}
ORACLE_DIR = Path(__file__).resolve().parent


def main() -> None:
    raise NotImplementedError(
        f"TODO: implement dual-library oracle builder for {{CASE_ID}} in {{ORACLE_DIR / 'build_oracle.py'}}"
    )


if __name__ == "__main__":
    main()
'''
        builder_path.write_text(builder_stub, encoding="utf-8")

    # 事后核验原 Excel 绝对零修改
    for src, sha_before in source_hashes_before.items():
        if _sha256_file(src) != sha_before:
            raise RuntimeError(f"Read-only violation detected: {src} hash changed!")

    return {
        "case_id": case_id,
        "case_json": str(case_json_path),
        "prompt_md": str(prompt_path),
        "builder_template": str(builder_path),
        "manifest_json": str(manifest_path),
        "inputs": inputs_payload,
        "detected_sheets": detected_sheets_map,
    }


def _parse_int_list(raw: str | None) -> list[int] | None:
    if raw is None or not raw.strip():
        return None
    return [int(tok.strip()) for tok in raw.split(",") if tok.strip()]


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Register a read-only private Excel benchmark case under /eval/")
    parser.add_argument("--case-id", required=True, help="Case identifier, e.g. p04-custom-did")
    parser.add_argument("--excel", action="append", required=True, help="Path to private Excel file (repeatable)")
    parser.add_argument("--title", help="Human-readable Chinese case title")
    parser.add_argument("--sheet", help="Target sheet name for primary Excel read_spec")
    parser.add_argument("--header-rows", type=int, help="Optional read_spec.headerRows")
    parser.add_argument("--name-row", type=int, help="Optional read_spec.nameRow")
    parser.add_argument("--names-mode", help="Optional read_spec.namesMode")
    parser.add_argument("--footer-rows", type=int, help="Optional read_spec.footerRows")
    parser.add_argument("--text-cols", help="Optional comma-separated 0-based textColumnIndexes")
    parser.add_argument("--methods", default="panel_fe_regression", help="Comma-separated method IDs")
    parser.add_argument(
        "--expected-outcome",
        default="estimate",
        choices=["estimate", "clarify", "refuse", "clarify_or_refuse", "caveat_or_refuse"],
    )
    parser.add_argument("--managed-support", default="full", choices=["full", "boundary_refusal"])
    parser.add_argument(
        "--copy-to-private",
        action="store_true",
        help="Copy Excel into gitignored eval/datasets/private-real/ (original file stays untouched)",
    )
    parser.add_argument("--force", action="store_true", help="Overwrite existing template files")
    parser.add_argument("--eval-root", default=str(EVAL_ROOT), help="Override eval/ root directory")
    args = parser.parse_args(argv)

    methods = [m.strip() for m in args.methods.split(",") if m.strip()]
    try:
        result = register_private_case(
            case_id=args.case_id,
            excel_paths=[Path(p) for p in args.excel],
            eval_root=Path(args.eval_root).resolve(),
            title=args.title,
            sheet=args.sheet,
            header_rows=args.header_rows,
            name_row=args.name_row,
            names_mode=args.names_mode,
            footer_rows=args.footer_rows,
            text_column_indexes=_parse_int_list(args.text_cols),
            methods=methods,
            expected_outcome=args.expected_outcome,
            managed_support=args.managed_support,
            copy_to_private=args.copy_to_private,
            force=args.force,
        )
    except (OSError, ValueError, RuntimeError) as exc:
        print(f"register_private_case error: {exc}", file=sys.stderr)
        return 2

    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
