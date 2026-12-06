"""只读登记新的私有真实研究数据题卡模板（绝不修改源文件）。"""

from __future__ import annotations

import argparse
import json
from pathlib import Path
import sys

KB_ROOT = Path(__file__).resolve().parent.parent
REPO_ROOT = KB_ROOT.parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from eval.KausalBench.scripts.data_loader import sha256_file


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Register a read-only real-data case scaffold in KausalBench")
    parser.add_argument("--case-id", required=True, help="Case ID matching ^kb_[abcde][0-9]{2}_[a-z0-9_]+$")
    parser.add_argument("--file", required=True, help="Path to read-only input file under data/")
    parser.add_argument("--module", required=True, choices=["A", "B", "C", "D", "E"])
    parser.add_argument("--split", required=True, choices=["dev", "core", "holdout"])
    parser.add_argument("--title", required=True)
    parser.add_argument("--methods", nargs="+", required=True)
    args = parser.parse_args(argv)

    src = Path(args.file).resolve()
    if not src.is_file():
        print(f"Input file not found: {src}", file=sys.stderr)
        return 2

    digest = sha256_file(src)
    try:
        rel_from_repo = src.relative_to(REPO_ROOT).as_posix()
        rel_from_case = f"../../../../{rel_from_repo}"
    except ValueError:
        rel_from_case = str(src)

    case_dir = KB_ROOT / "cases" / args.split / args.case_id
    oracle_dir = KB_ROOT / "oracles" / args.split / args.case_id
    case_dir.mkdir(parents=True, exist_ok=True)
    oracle_dir.mkdir(parents=True, exist_ok=True)

    case_obj = {
        "schema": "kausalbench_case_v2",
        "id": args.case_id,
        "legacy_id": None,
        "module": args.module,
        "data_source": "real-data",
        "split": args.split,
        "canary": False,
        "title": args.title,
        "methods": args.methods,
        "task_kind": "point_estimate",
        "expected_outcome": "estimate",
        "managed_support": "boundary_refusal" if src.suffix.lower() == ".dta" else "full",
        "inputs": [
            {
                "name": src.name,
                "path": rel_from_case,
                "sha256": digest,
                "read_spec": None,
            }
        ],
        "prompt_file": "prompt.md",
        "interaction_script": {"answers": [], "main_spec_confirm": True},
        "oracle_path": f"oracles/{args.split}/{args.case_id}/oracle.json",
        "limits": {"wallclock_s": 420, "max_turns": 20},
    }
    (case_dir / "case.json").write_text(json.dumps(case_obj, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    if not (case_dir / "prompt.md").is_file():
        (case_dir / "prompt.md").write_text(f"请对 {src.name} 执行实证分析。\n", encoding="utf-8")
    print(f"Scaffolded {case_dir} (sha256={digest[:16]}...)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
