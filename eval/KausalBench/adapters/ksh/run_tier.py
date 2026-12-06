"""KausalBench-120 三级漏斗运行器 (`Tier-0` 离线门禁 / `Tier-1 Canary-20` / `Tier-2 Full-120`)。"""

from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
import json
from pathlib import Path
import subprocess
import sys
import tempfile
from typing import Any

KB_ROOT = Path(__file__).resolve().parents[2]
REPO_ROOT = KB_ROOT.parent.parent
RUNNER_TS = Path(__file__).resolve().parent / "run-eval-case.ts"
VERIFY_PY = KB_ROOT / "scripts" / "verify_all_oracles.py"
AGG_PY = KB_ROOT / "scorer" / "aggregate_scorecard.py"


def _discover_cases(
    *,
    tier: int,
    split: str,
    module: str | None,
    public_only: bool,
    case_ids: set[str] | None = None,
) -> list[tuple[dict[str, Any], Path]]:
    cases_dir = KB_ROOT / "cases"
    matched: list[tuple[dict[str, Any], Path]] = []
    for cp in sorted(cases_dir.glob("**/case.json")):
        doc = json.loads(cp.read_text(encoding="utf-8"))
        if case_ids and doc.get("id") not in case_ids:
            continue
        if public_only and doc.get("data_source") == "real-data":
            continue
        if tier == 1 and not case_ids and not doc.get("canary"):
            continue
        if split != "all" and doc.get("split") != split:
            continue
        if module and doc.get("module") != module:
            continue
        matched.append((doc, cp))
    return matched


def run_tier_0(python_bin: str, *, rerun_builders: bool, public_only: bool) -> int:
    cmds: list[list[str]] = [
        [python_bin, str(VERIFY_PY)] + (["--rerun-builders"] if rerun_builders else []) + (["--public-only"] if public_only else []),
        [python_bin, "-m", "pytest", "-q", str(KB_ROOT / "scorer" / "tests"), str(KB_ROOT / "adapters" / "ksh" / "tests")],
        ["bun", "test", str(KB_ROOT / "adapters" / "ksh" / "tests")],
    ]
    for cmd in cmds:
        print(f"[Tier-0] $ {' '.join(cmd)}", flush=True)
        proc = subprocess.run(cmd, cwd=str(REPO_ROOT))
        if proc.returncode != 0:
            return proc.returncode
    print("[Tier-0] ALL OFFLINE GATES PASSED", flush=True)
    return 0


def _run_one_case(
    doc: dict[str, Any],
    case_path: Path,
    out_root: Path,
    args: argparse.Namespace,
) -> tuple[str, bool, str]:
    cid = str(doc["id"])
    case_out = out_root / cid
    cmd = [
        "bun",
        str(RUNNER_TS),
        "--case",
        str(case_path),
        "--mode",
        args.mode,
        "--provider",
        args.provider,
        "--out",
        str(case_out),
        "--python",
        args.python,
        "--max-requests",
        str(args.max_requests),
    ]
    if args.dry_run:
        cmd.append("--dry-run")
    if args.model:
        cmd.extend(["--model", args.model])
    if args.base_url:
        cmd.extend(["--base-url", args.base_url])
    if args.wallclock_s:
        cmd.extend(["--wallclock-s", str(args.wallclock_s)])

    proc = subprocess.run(cmd, cwd=str(REPO_ROOT), capture_output=True, text=True)
    if args.dry_run:
        ok = proc.returncode == 0
        detail = "dry-run OK" if ok else (proc.stderr or proc.stdout).strip()[-240:]
        return cid, ok, detail

    meta_p = case_out / "run_meta.json"
    score_p = case_out / "score.json"
    sub_p = case_out / "submission.json"
    meta = json.loads(meta_p.read_text(encoding="utf-8")) if meta_p.is_file() else {}
    score = json.loads(score_p.read_text(encoding="utf-8")) if score_p.is_file() else {}
    sub = json.loads(sub_p.read_text(encoding="utf-8")) if sub_p.is_file() else {}
    passed = bool(score.get("passed"))
    outcome = sub.get("outcome", "missing")
    elapsed = meta.get("elapsed_s", "?")
    tokens = (meta.get("upstream_usage") or {}).get("total", 0)
    failure = meta.get("failure")
    status_str = f"passed={passed} outcome={outcome} elapsed={elapsed}s tok={tokens}"
    if failure:
        status_str += f" failure={failure}"
    elif proc.returncode != 0 and not score:
        status_str += f" err={(proc.stderr or proc.stdout).strip()[-180:]}"
    return cid, (proc.returncode == 0 and bool(score)), status_str


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="KausalBench-120 3-tier funnel runner for ksh")
    parser.add_argument("--tier", type=int, choices=[0, 1, 2], required=True, help="0=offline gates, 1=Canary-20, 2=Full/Filtered")
    parser.add_argument("--mode", choices=["no-skill", "free", "managed"], default="free")
    parser.add_argument("--provider", choices=["deepseek", "scnet", "zhipu", "qwen", "moonshot", "minimax"], default="deepseek")
    parser.add_argument("--split", choices=["dev", "core", "holdout", "all"], default="all")
    parser.add_argument("--module", choices=["A", "B", "C", "D", "E"], default=None)
    parser.add_argument("--case", action="append", default=None, help="Filter specific case_id(s)")
    parser.add_argument("--public-only", action="store_true")
    parser.add_argument("--dry-run", action="store_true", help="Zero-token runner verification")
    parser.add_argument("--rerun-builders", action="store_true", help="For --tier 0: also rerun all build_oracle.py")
    parser.add_argument("--model", default=None)
    parser.add_argument("--base-url", default=None)
    parser.add_argument("--workers", type=int, default=1, help="Concurrent case workers")
    parser.add_argument("--max-requests", type=int, default=40)
    parser.add_argument("--wallclock-s", type=int, default=None)
    parser.add_argument("--out-dir", default=None)
    parser.add_argument("--audit-holdout", action="store_true")
    parser.add_argument("--python", default=sys.executable)
    args = parser.parse_args(argv)

    if args.tier == 0:
        return run_tier_0(args.python, rerun_builders=args.rerun_builders, public_only=args.public_only)

    case_ids = set(args.case) if args.case else None
    cases = _discover_cases(tier=args.tier, split=args.split, module=args.module, public_only=args.public_only, case_ids=case_ids)
    if not cases:
        print("No cases matched filters.", file=sys.stderr)
        return 2

    out_root = Path(args.out_dir).resolve() if args.out_dir else Path(tempfile.mkdtemp(prefix=f"kb-tier{args.tier}-"))
    out_root.mkdir(parents=True, exist_ok=True)
    print(
        f"[Tier-{args.tier}] Selected {len(cases)} case(s), mode={args.mode}, provider={args.provider}, "
        f"workers={args.workers}, dry_run={args.dry_run}, out={out_root}",
        flush=True,
    )

    runner_failed = 0
    if args.workers > 1:
        with ThreadPoolExecutor(max_workers=args.workers) as ex:
            futs = [ex.submit(_run_one_case, doc, cp, out_root, args) for doc, cp in cases]
            for fut in as_completed(futs):
                cid, ok, detail = fut.result()
                if not ok:
                    runner_failed += 1
                tag = "[OK]  " if ok else "[ERR] "
                print(f"{tag} {cid:<36} {detail}", flush=True)
    else:
        for doc, cp in cases:
            cid, ok, detail = _run_one_case(doc, cp, out_root, args)
            if not ok:
                runner_failed += 1
            tag = "[OK]  " if ok else "[ERR] "
            print(f"{tag} {cid:<36} {detail}", flush=True)

    if not args.dry_run:
        agg_cmd = [args.python, str(AGG_PY), "--results-dir", str(out_root), "--out", str(out_root / "scorecard.json")]
        if args.audit_holdout:
            agg_cmd.append("--audit-holdout")
        subprocess.run(agg_cmd, cwd=str(REPO_ROOT), check=False)

    print(f"[Tier-{args.tier}] Finished: total={len(cases)}, runner_errors={runner_failed}", flush=True)
    return 0 if runner_failed == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
