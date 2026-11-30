#!/usr/bin/env python3
"""Safely prune disposable test caches under killstata_harness/.cache/."""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import time
from pathlib import Path

KEEP_ITEMS = frozenset(
    {
        # Core runtime, releases, win-staging, current acceptances (5)
        "npm-codex",
        "releases",
        "win-staging",
        "deepseek-official-managed-20261122",
        "phase4-clean-install-20261122",
        # Static test fixtures hardcoded by tests (5)
        "managed-v2-frozen-fixture.json",
        "managed-preview-run-AndI2x",
        "s10-arci-managed-actual-20261116",
        "s04c-score-source-impl-20261114",
        "http-error-readmission-core-20261116",
        # Protocol / design / probe directories referenced by docs & test READMEs (16)
        "s03a-integer-precision-spec-20261114",
        "s04c-score-v2-design-20261114",
        "s05-preview-design-20261114",
        "s09-prefix-protocol-20261116",
        "s09-branch-cache-protocol-20261116",
        "s10-arci-managed-protocol-20261116",
        "s07-state-design-20261115",
        "s07-native-tool-probe-20261115",
        "s04b-execution-snapshot-design-20261114",
        "s08-verification-design-20261115",
        "s09-branch-design-20261115",
        "s04a3d2-lm-design-20261114",
        "catalog-defaults-probe-20261113",
        "s04a3-read-study-0zzez8rc",
        "s04a3c-read-snapshot-study-0pg1rqhr",
        "s04a2b-lm-observe-hiwt_tij",
    }
)

EMPTY_PARENT_DIRS = frozenset(
    {
        "s09-branch-source-20261115",
        "s12-proposer-20261116",
    }
)

HEAVY_PREFIXES = (
    "release-layout-",
    "s01-cli-web-",
    "s05-fixture-migration-20261115",
    "policy-fixture-migration-20261115",
    "score-v2-source-arci-test",
)

SYMLINK_SCAN_PRUNE = frozenset(
    {
        ".git",
        "codex",
        "trash",
        ".cache",
        "evals/report-evidence",
        "a2a",
        "dist",
        ".venv",
    }
)

ACTIVE_PROC_RE = re.compile(
    r"((?:KillStata|Kausal)(?![-_](?:main|harness)\b)|codex\s+app-server|bun\b[^\n]*\btest\b|\bpytest\b|"
    r"apps/gateway/src/main|scripts/release\.ts|scripts/e2e\.ts|run-clean-install)",
    re.IGNORECASE,
)


def default_repo_root() -> Path:
    return Path(__file__).resolve().parents[4]


def find_symlink_protected(repo_root: Path, cache_real: str) -> dict[str, list[str]]:
    protected: dict[str, list[str]] = {}
    harness = repo_root / "killstata_harness"
    for dp, dns, fns in os.walk(repo_root, topdown=True, followlinks=False):
        rel_dir = Path(dp).relative_to(repo_root)
        rel_str = "" if str(rel_dir) == "." else rel_dir.as_posix()
        kept_dirs: list[str] = []
        for d in dns:
            full_d = os.path.join(dp, d)
            sub_rel = f"{rel_str}/{d}" if rel_str else d
            if os.path.islink(full_d):
                _record_link_if_in_cache(full_d, repo_root, cache_real, protected)
                continue
            if (
                d in {".git", "codex", "trash", ".cache", "dist", ".venv"}
                or sub_rel.endswith("node_modules/.bun")
                or sub_rel.endswith("evals/report-evidence")
                or sub_rel == "a2a"
            ):
                continue
            kept_dirs.append(d)
        dns[:] = kept_dirs
        for fn in fns:
            full_f = os.path.join(dp, fn)
            if os.path.islink(full_f):
                _record_link_if_in_cache(full_f, repo_root, cache_real, protected)
    return protected


def _record_link_if_in_cache(
    link_path: str, repo_root: Path, cache_real: str, protected: dict[str, list[str]]
) -> None:
    try:
        resolved = os.path.realpath(link_path)
    except OSError:
        return
    prefix = cache_real + os.sep
    if resolved.startswith(prefix):
        top = resolved[len(prefix) :].split(os.sep, 1)[0]
        if top:
            rel_link = Path(link_path).relative_to(repo_root).as_posix()
            protected.setdefault(top, []).append(rel_link)


def find_fixture_protected(cache_dir: Path, cache_real: str) -> dict[str, str]:
    protected: dict[str, str] = {}
    fixture = cache_dir / "managed-v2-frozen-fixture.json"
    if not fixture.is_file() or fixture.is_symlink():
        return protected
    try:
        data = json.loads(fixture.read_text(encoding="utf-8"))
    except Exception:
        return protected
    w_obj = data.get("w") if isinstance(data, dict) else None
    w_root = w_obj.get("root") if isinstance(w_obj, dict) else None
    if isinstance(w_root, str) and w_root:
        try:
            resolved = os.path.realpath(w_root)
        except OSError:
            return protected
        prefix = cache_real + os.sep
        if resolved.startswith(prefix):
            top = resolved[len(prefix) :].split(os.sep, 1)[0]
            if top:
                protected[top] = fixture.name
    return protected


def active_test_processes() -> list[str]:
    try:
        out = subprocess.check_output(
            ["ps", "-eo", "pid=,args="], text=True, stderr=subprocess.DEVNULL
        )
    except Exception:
        return ["ps-failed"]
    self_pid = os.getpid()
    parent_pid = os.getppid()
    hits: list[str] = []
    for line in out.splitlines():
        line = line.strip()
        if not line:
            continue
        parts = line.split(None, 1)
        if len(parts) < 2:
            continue
        try:
            pid = int(parts[0])
        except ValueError:
            continue
        args = parts[1]
        if pid in (self_pid, parent_pid) or "prune_cache.py" in args:
            continue
        if ACTIVE_PROC_RE.search(args):
            hits.append(f"{pid}: {args[:120]}")
    return hits


def dir_size_bytes(path: str, deadline: float | None = None) -> int:
    if os.path.islink(path):
        return 0
    if not os.path.isdir(path):
        try:
            return os.lstat(path).st_size
        except OSError:
            return 0
    total = 0
    for dp, _, fns in os.walk(path, topdown=True, followlinks=False):
        if deadline is not None and time.monotonic() > deadline:
            break
        for fn in fns:
            fp = os.path.join(dp, fn)
            try:
                if not os.path.islink(fp):
                    total += os.lstat(fp).st_size
            except OSError:
                pass
    return total


def is_heavy(name: str) -> bool:
    return any(name.startswith(pref) for pref in HEAVY_PREFIXES)


def safe_remove(target: str, boundary_real: str, errors: list[tuple[str, str]]) -> bool:
    parent_real = os.path.realpath(os.path.dirname(os.path.abspath(target)))
    if parent_real != boundary_real and not parent_real.startswith(boundary_real + os.sep):
        raise RuntimeError(f"Refusing out-of-boundary delete: {target} (parent={parent_real}, boundary={boundary_real})")
    if os.path.realpath(target) == boundary_real and not os.path.islink(target):
        raise RuntimeError(f"Refusing to remove cache boundary root: {target}")
    try:
        if os.path.islink(target):
            os.unlink(target)
            return True
        if os.path.isdir(target):
            for dp, _, _ in os.walk(target, topdown=True, followlinks=False):
                if not os.path.islink(dp):
                    try:
                        os.chmod(dp, 0o700)
                    except OSError:
                        pass

            def handle_err(func, p, exc):
                try:
                    if os.path.islink(p):
                        os.unlink(p)
                        return
                    par = os.path.dirname(p)
                    if par and not os.path.islink(par):
                        os.chmod(par, 0o700)
                    if not os.path.islink(p):
                        os.chmod(p, 0o700 if os.path.isdir(p) else 0o600)
                    func(p)
                except Exception as ex:
                    errors.append((p, repr(ex)))

            if sys.version_info >= (3, 12):
                shutil.rmtree(target, onexc=handle_err)
            else:
                shutil.rmtree(target, onerror=handle_err)
            return True
        os.chmod(target, 0o600)
        os.unlink(target)
        return True
    except Exception as ex:
        errors.append((target, repr(ex)))
        return False


def collect_plan(repo_root: Path) -> dict:
    harness = repo_root / "killstata_harness"
    cache_dir = harness / ".cache"
    engine_cache = harness / "engine/.cache"
    cache_real = os.path.realpath(cache_dir) if cache_dir.exists() else str(cache_dir.resolve())
    symlink_prot = find_symlink_protected(repo_root, cache_real) if cache_dir.exists() else {}
    fixture_prot = find_fixture_protected(cache_dir, cache_real) if cache_dir.exists() else {}

    keep_found: list[str] = []
    empty_parents_found: list[str] = []
    disposable_top: list[tuple[str, str, int, bool]] = []
    disposable_children: list[tuple[str, str, int, bool]] = []

    if cache_dir.exists():
        for e in sorted(os.scandir(cache_dir), key=lambda x: x.name):
            if e.name in KEEP_ITEMS or e.name in symlink_prot or e.name in fixture_prot:
                keep_found.append(e.name)
            elif e.name in EMPTY_PARENT_DIRS:
                empty_parents_found.append(e.name)
                if os.path.isdir(e.path) and not os.path.islink(e.path):
                    for c in sorted(os.scandir(e.path), key=lambda x: x.name):
                        sz = dir_size_bytes(c.path)
                        disposable_children.append((f"{e.name}/{c.name}", c.path, sz, is_heavy(c.name)))
            else:
                sz = dir_size_bytes(e.path)
                disposable_top.append((e.name, e.path, sz, is_heavy(e.name)))

    engine_items: list[tuple[str, str, int, bool]] = []
    if engine_cache.exists() and not os.path.islink(engine_cache):
        for e in sorted(os.scandir(engine_cache), key=lambda x: x.name):
            sz = dir_size_bytes(e.path)
            engine_items.append((f"engine/.cache/{e.name}", e.path, sz, False))

    all_disposable = disposable_top + disposable_children + engine_items
    total_bytes = sum(x[2] for x in all_disposable)
    heavy_hits = [x[0] for x in all_disposable if x[3]]
    return {
        "cache_dir": str(cache_dir),
        "cache_real": cache_real,
        "engine_cache": str(engine_cache),
        "engine_cache_real": os.path.realpath(engine_cache) if engine_cache.exists() else "",
        "symlink_protected": symlink_prot,
        "fixture_protected": fixture_prot,
        "keep_found": keep_found,
        "empty_parents_found": empty_parents_found,
        "disposable_top": disposable_top,
        "disposable_children": disposable_children,
        "engine_items": engine_items,
        "disposable_count": len(all_disposable),
        "disposable_bytes": total_bytes,
        "heavy_hits": heavy_hits,
    }


def should_auto_prune(plan: dict, threshold_count: int, threshold_mb: int) -> tuple[bool, str]:
    if plan["disposable_count"] == 0:
        return False, "clean"
    if plan["heavy_hits"]:
        return True, f"heavy:{len(plan['heavy_hits'])}"
    if plan["disposable_count"] >= threshold_count:
        return True, f"count:{plan['disposable_count']}>={threshold_count}"
    if plan["disposable_bytes"] >= threshold_mb * 1024 * 1024:
        return True, f"bytes:{plan['disposable_bytes']}>={threshold_mb}MiB"
    return False, f"below-threshold(count={plan['disposable_count']},bytes={plan['disposable_bytes']})"


def keep_test_cache_reason() -> str | None:
    for key in ("KAUSAL_KEEP_TEST_CACHE", "KILLSTATA_KEEP_TEST_CACHE"):
        if os.environ.get(key) == "1":
            return f"{key}=1"
    return None


def execute_prune(plan: dict, max_seconds: float, skip_proc_check: bool) -> dict:
    keep_reason = keep_test_cache_reason()
    if keep_reason:
        return {"skipped": keep_reason, "removed": 0, "errors": []}
    if not skip_proc_check:
        procs = active_test_processes()
        if procs:
            return {"skipped": f"active_processes:{procs[:3]}", "removed": 0, "errors": []}

    # Prioritize heavy items first so bounded-time runs reclaim the largest chunks first
    targets: list[tuple[str, str, str, bool]] = []
    for name, p, _, heavy in plan["disposable_top"]:
        targets.append((name, p, plan["cache_real"], heavy))
    for name, p, _, heavy in plan["disposable_children"]:
        targets.append((name, p, plan["cache_real"], heavy))
    if plan["engine_cache_real"]:
        for name, p, _, heavy in plan["engine_items"]:
            targets.append((name, p, plan["engine_cache_real"], heavy))
    targets.sort(key=lambda item: (not item[3], item[0]))

    t0 = time.monotonic()
    removed = 0
    timed_out = False
    errors: list[tuple[str, str]] = []
    for _, target_path, boundary_real, _ in targets:
        if max_seconds > 0 and (time.monotonic() - t0) >= max_seconds:
            timed_out = True
            break
        if safe_remove(target_path, boundary_real, errors):
            removed += 1

    # Ensure empty parent directories exist
    cache_dir = Path(plan["cache_dir"])
    if cache_dir.exists():
        for d in EMPTY_PARENT_DIRS:
            (cache_dir / d).mkdir(exist_ok=True)
    return {
        "skipped": None,
        "removed": removed,
        "timed_out": timed_out,
        "elapsed_s": round(time.monotonic() - t0, 3),
        "errors": errors,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Prune disposable KillStata test caches safely.")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--dry-run", action="store_true", help="Inspect only (default)")
    mode.add_argument("--apply", action="store_true", help="Prune all non-whitelisted caches")
    mode.add_argument("--auto", action="store_true", help="Prune only when thresholds are met")
    mode.add_argument("--hook-stop", action="store_true", help="Stop hook mode (reads stdin JSON, prints allow JSON)")
    parser.add_argument("--root", type=Path, default=None, help="Repository root override (for isolated testing)")
    parser.add_argument("--threshold-count", type=int, default=15)
    parser.add_argument("--threshold-mb", type=int, default=500)
    parser.add_argument("--max-seconds", type=float, default=None)
    parser.add_argument("--skip-proc-check", action="store_true", help="Allowed only when --root is explicitly set")
    args = parser.parse_args()

    repo_root = (args.root or default_repo_root()).resolve()
    skip_proc = bool(args.skip_proc_check and args.root is not None)

    if args.hook_stop:
        try:
            raw = sys.stdin.read().strip()
            payload = json.loads(raw) if raw else {}
            if not payload.get("fullyIdle", True):
                print(json.dumps({"decision": "allow"}))
                return 0
            if keep_test_cache_reason():
                print(json.dumps({"decision": "allow"}))
                return 0
            plan = collect_plan(repo_root)
            trigger, reason = should_auto_prune(plan, args.threshold_count, args.threshold_mb)
            if trigger:
                budget = 15.0 if args.max_seconds is None else args.max_seconds
                res = execute_prune(plan, budget, skip_proc)
                sys.stderr.write(
                    f"[cache-hygiene] stop-hook reason={reason} removed={res.get('removed')} skipped={res.get('skipped')} errors={len(res.get('errors', []))}\n"
                )
        except Exception as exc:
            sys.stderr.write(f"[cache-hygiene] stop-hook warning: {exc!r}\n")
        print(json.dumps({"decision": "allow"}))
        return 0

    plan = collect_plan(repo_root)
    if args.apply:
        budget = 0.0 if args.max_seconds is None else args.max_seconds
        res = execute_prune(plan, budget, skip_proc)
        print(json.dumps({"mode": "apply", "plan_count": plan["disposable_count"], "symlink_protected": plan["symlink_protected"], "result": res}, ensure_ascii=False, indent=2))
        return 1 if res.get("errors") else 0

    if args.auto:
        trigger, reason = should_auto_prune(plan, args.threshold_count, args.threshold_mb)
        if not trigger:
            print(json.dumps({"mode": "auto", "triggered": False, "reason": reason, "symlink_protected": plan["symlink_protected"]}, ensure_ascii=False, indent=2))
            return 0
        budget = 30.0 if args.max_seconds is None else args.max_seconds
        res = execute_prune(plan, budget, skip_proc)
        print(json.dumps({"mode": "auto", "triggered": True, "reason": reason, "symlink_protected": plan["symlink_protected"], "result": res}, ensure_ascii=False, indent=2))
        return 1 if res.get("errors") else 0

    # Default --dry-run
    trigger, reason = should_auto_prune(plan, args.threshold_count, args.threshold_mb)
    summary = {
        "mode": "dry-run",
        "repo_root": str(repo_root),
        "keep_count": len(plan["keep_found"]),
        "empty_parents": plan["empty_parents_found"],
        "symlink_protected": plan["symlink_protected"],
        "fixture_protected": plan["fixture_protected"],
        "disposable_count": plan["disposable_count"],
        "disposable_mb": round(plan["disposable_bytes"] / (1024 * 1024), 2),
        "heavy_hits": plan["heavy_hits"],
        "would_auto_prune": trigger,
        "auto_reason": reason,
        "disposable_items": [x[0] for x in (plan["disposable_top"] + plan["disposable_children"] + plan["engine_items"])[:50]],
    }
    print(json.dumps(summary, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
