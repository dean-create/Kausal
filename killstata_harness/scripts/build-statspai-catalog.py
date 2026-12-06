#!/usr/bin/env python3
"""从已安装的 StatsPAI 注册表与人工覆盖文件生成 Kausal 自有方法目录 JSON。

用法：
  python scripts/build-statspai-catalog.py          # 生成/覆盖 config/statspai-catalog.json
  python scripts/build-statspai-catalog.py --check  # 校验已提交 JSON 与当前生成结果逐字节一致
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any

HARNESS_ROOT = Path(__file__).resolve().parent.parent
OVERRIDES_PATH = HARNESS_ROOT / "config" / "statspai-catalog-overrides.json"
OUTPUT_PATH = HARNESS_ROOT / "config" / "statspai-catalog.json"


def _compute_tier(
    *,
    admitted: bool,
    admission_test: str | None,
    upstream_status: str,
) -> int:
    if admitted and admission_test and (HARNESS_ROOT / admission_test).is_file():
        return 1
    if upstream_status == "certified":
        return 2
    return 3


def build_catalog() -> dict[str, Any]:
    import statspai as sp

    if not OVERRIDES_PATH.is_file():
        raise FileNotFoundError(f"缺少覆盖文件：{OVERRIDES_PATH}")

    overrides = json.loads(OVERRIDES_PATH.read_text(encoding="utf-8"))
    raw_fns = sorted(set(sp.list_functions()))

    registry: dict[str, dict[str, str]] = {}
    for name in raw_fns:
        desc = sp.describe_function(name)
        status = str(desc.get("validation_status") or "unknown")
        category = str(desc.get("category") or "other")
        registry[name] = {"status": status, "category": category}

    methods_out: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    for raw in overrides.get("methods", []):
        mid = str(raw["id"])
        if mid in seen_ids:
            raise ValueError(f"覆盖文件中存在重复方法 id：{mid}")
        seen_ids.add(mid)

        fn = str(raw["fn"])
        if fn not in registry:
            raise ValueError(f"覆盖方法 {mid} 的函数 {fn!r} 不在已安装的 StatsPAI 注册表中。")
        companions = [str(c) for c in raw.get("companions", [])]
        for comp in companions:
            if comp not in registry:
                raise ValueError(f"覆盖方法 {mid} 的伴随函数 {comp!r} 不在已安装的 StatsPAI 注册表中。")

        upstream_status = registry[fn]["status"]
        admitted = bool(raw.get("admitted", False))
        admission_test = raw.get("admissionTest")
        tier = _compute_tier(
            admitted=admitted,
            admission_test=str(admission_test) if admission_test else None,
            upstream_status=upstream_status,
        )

        entry = dict(raw)
        entry["upstreamStatus"] = upstream_status
        entry["tier"] = tier
        entry["admittedVersion"] = sp.__version__ if tier == 1 else None
        methods_out.append(entry)

    overlap_preferred = dict(sorted((overrides.get("overlapPreferred") or {}).items()))
    violation_templates = dict(sorted((overrides.get("violationTemplates") or {}).items()))

    return {
        "schema": "kausal_statspai_catalog",
        "version": 1,
        "statspaiVersion": str(sp.__version__),
        "registry": registry,
        "methods": methods_out,
        "overlapPreferred": overlap_preferred,
        "violationTemplates": violation_templates,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="生成或校验 Kausal StatsPAI 方法目录 JSON")
    parser.add_argument("--check", action="store_true", help="校验磁盘文件与当前生成结果一致")
    args = parser.parse_args(argv)

    catalog = build_catalog()
    rendered = json.dumps(catalog, ensure_ascii=False, indent=2, sort_keys=True) + "\n"

    if args.check:
        if not OUTPUT_PATH.is_file():
            print(f"ERROR: 缺少 {OUTPUT_PATH}，请运行 build-statspai-catalog.py 生成。", file=sys.stderr)
            return 1
        existing = OUTPUT_PATH.read_text(encoding="utf-8")
        if existing != rendered:
            print(f"ERROR: {OUTPUT_PATH} 已过期，请重新运行 build-statspai-catalog.py。", file=sys.stderr)
            return 1
        print(f"OK: {OUTPUT_PATH.name} 与已安装 StatsPAI {catalog['statspaiVersion']} 一致（registry={len(catalog['registry'])}, methods={len(catalog['methods'])}）。")
        return 0

    OUTPUT_PATH.write_text(rendered, encoding="utf-8")
    print(f"WROTE: {OUTPUT_PATH} (statspai={catalog['statspaiVersion']}, registry={len(catalog['registry'])}, methods={len(catalog['methods'])})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
