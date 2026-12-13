"""L3 手写估计量冒烟核验与并行蒙特卡洛自举模块（纯标准库顶层导入）。"""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor, as_completed
import csv
import math
import os
from pathlib import Path
import random
import shutil
import subprocess
import sys
import tempfile
import time
from typing import Any

from .credibility_l3_panel import (
    build_csv_block_plan,
    build_df_block_plan,
    sample_csv_block,
    sample_df_block,
)
from .credibility_permute import (
    _copy_inputs_and_code,
    _delimited_spec_for_resampling,
    _locate_primary_input,
    _read_temp_meta,
    _sync_temp_read_meta,
    _write_table_like,
)
from .progress import emit_progress

_MC_BASE_DF: Any = None


def assess_l3(req: dict[str, Any]) -> dict[str, Any]:
    from . import credibility_checks as _cc

    main_result_path = Path(req["mainResultPath"])
    sample_flow_path = Path(req["sampleFlowPath"]) if req.get("sampleFlowPath") else None
    validation_paths = req.get("validationPaths") or []
    entrypoint_path = Path(req["entrypointPath"]) if req.get("entrypointPath") else None
    support_paths = [Path(p) for p in req.get("supportPaths") or []]

    try:
        doc = _cc._strip_forged(_cc._read_strict_json(main_result_path))
    except (OSError, UnicodeDecodeError, ValueError) as error:
        return {
            "passed": False,
            "converged": False,
            "sanityPassed": False,
            "smokeCheckPassed": False,
            "issues": [f"主结果文件无效：{error}"],
        }

    max_rows: int | None = None
    if sample_flow_path and sample_flow_path.exists():
        try:
            flow = _cc._read_strict_json(sample_flow_path)
            if type(flow.get("finalRows")) is int:
                max_rows = flow["finalRows"]
        except (OSError, UnicodeDecodeError, ValueError):
            pass

    converged = doc.get("converged") is True
    sanity_ok, issues = _cc._sanity_from_doc(doc, max_rows=max_rows)
    if not converged:
        issues.append("L3 手写估计量必须明确声明 converged=True")

    ast_failed = False
    if entrypoint_path is not None:
        audit_res = _cc.audit_scripts([entrypoint_path, *support_paths])
        if not audit_res.get("ok"):
            ast_failed = True
            for v in audit_res.get("violations") or []:
                msg = v.get("message")
                if isinstance(msg, str) and msg:
                    issues.append(msg)

    smoke_payload = None
    extra = doc.get("extra")
    if isinstance(extra, dict) and "smoke_check" in extra:
        smoke_payload = extra["smoke_check"]
    elif "smoke_check" in doc:
        smoke_payload = doc["smoke_check"]
    else:
        for item in validation_paths:
            if isinstance(item, dict) and item.get("kind") == "smoke" and isinstance(item.get("path"), str):
                try:
                    smoke_payload = _cc._read_strict_json(Path(item["path"]))
                except (OSError, UnicodeDecodeError, ValueError) as error:
                    issues.append(f"smoke 验证文件无法读取：{error}")
                break

    smoke_ok = False
    if ast_failed:
        smoke_ok = False
    elif smoke_payload is not None:
        smoke_issues = _cc._verify_smoke_dict(smoke_payload)
        if smoke_issues:
            issues.extend(smoke_issues)
        else:
            smoke_ok = True
    else:
        has_recovery = any(isinstance(v, dict) and v.get("kind") == "recovery" for v in validation_paths)
        has_crosscheck = any(isinstance(v, dict) and v.get("kind") == "crosscheck" for v in validation_paths)
        if has_recovery and has_crosscheck:
            smoke_ok = True
        else:
            issues.append("L3 手写估计量缺少有效的 smoke_check 合成真值冒烟结果")

    passed = converged and sanity_ok and smoke_ok and not ast_failed and len(issues) == 0
    return {
        "passed": passed,
        "converged": converged,
        "sanityPassed": sanity_ok,
        "smokeCheckPassed": smoke_ok,
        "issues": issues,
    }


def _mc_bootstrap_worker(task: dict[str, Any]) -> tuple[bool, float | None, bool]:
    from . import credibility_checks as _cc

    rep = int(task["rep"])
    work_dir = Path(task["workDir"])
    inputs_dir = Path(task["inputsDir"])
    outputs_root_src = Path(task["outputsDir"])
    entrypoint_path = Path(task["entrypointPath"])
    support_paths = [Path(p) for p in task["supportPaths"]]
    primary_rel = Path(task["primaryRel"])
    primary_in_source = bool(task.get("primaryInSource"))
    source_dir = Path(task["sourceDir"]) if task.get("sourceDir") else None
    result_rel = Path(task["resultRel"])
    pydeps_dir = task.get("pydepsDir")
    csv_head: list[list[str]] | None = task.get("csvHead")
    if csv_head is None and task.get("csvHeader") is not None:
        csv_head = [task["csvHeader"]]
    csv_rows: list[list[str]] | None = task.get("csvRows")
    csv_tail: list[list[str]] = task.get("csvTail") or []
    csv_delim: str = task.get("csvDelim", ",")
    csv_enc: str = task.get("csvEnc", "utf-8")
    base_parquet_path: str | None = task.get("baseParquetPath")
    block_plan: dict[str, Any] | None = task.get("blockPlan")
    primary_term: str = task["primaryTerm"]

    tmp_dir = Path(tempfile.mkdtemp(prefix=f"l3-mc-{rep}-", dir=str(work_dir)))
    try:
        temp_inputs, temp_outputs, entry_rel = _copy_inputs_and_code(
            inputs_dir=inputs_dir,
            entrypoint_path=entrypoint_path,
            support_paths=support_paths,
            outputs_root_src=outputs_root_src,
            temp_root=tmp_dir,
            source_dir=source_dir,
            workdir_copy_rel=primary_rel if primary_in_source else None,
            resample_rel=None if primary_in_source else primary_rel,
        )
        rng = random.Random(20261201 + rep)
        boot_target = (tmp_dir / "workdir" / primary_rel) if primary_in_source else (temp_inputs / primary_rel)
        if csv_rows is not None:
            if block_plan is not None and block_plan.get("mode") == "csv":
                sampled = sample_csv_block(csv_rows, block_plan, rng)
            else:
                n = len(csv_rows)
                sampled = [csv_rows[rng.randrange(n)] for _ in range(n)]
            with open(boot_target, "w", encoding=csv_enc, newline="") as fh:
                writer = csv.writer(fh, delimiter=csv_delim, lineterminator="\n")
                if csv_head:
                    writer.writerows(csv_head)
                writer.writerows(sampled)
                if csv_tail:
                    writer.writerows(csv_tail)
            _sync_temp_read_meta(boot_target)
        else:
            if _MC_BASE_DF is not None:
                df = _MC_BASE_DF
            elif base_parquet_path and Path(base_parquet_path).exists():
                import pandas as pd

                df = pd.read_parquet(base_parquet_path)
            else:
                from .tables import read_table

                df = read_table(boot_target, cache=True, verbose=False)
            n = len(df)
            if n <= 0:
                return False, None, False
            if block_plan is not None and block_plan.get("mode") == "df":
                _write_table_like(sample_df_block(df, block_plan, rng), boot_target)
            else:
                idx = [rng.randrange(n) for _ in range(n)]
                _write_table_like(df.iloc[idx].reset_index(drop=True), boot_target)
        _cc._chmod_readonly_tree(temp_inputs)
        if primary_in_source:
            try:
                os.chmod(boot_target, 0o444)
            except OSError:
                pass

        env = _cc._build_sandbox_env(pydeps_dir)
        env["PYTHONUTF8"] = "1"
        proc = subprocess.run(
            [sys.executable, entry_rel],
            cwd=str(temp_outputs),
            env=env,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=60,
            check=False,
        )
        if proc.returncode != 0:
            return False, None, False
        out_path = temp_outputs / result_rel
        if not out_path.exists():
            return False, None, False
        doc = _cc._read_strict_json(out_path)
        conv = doc.get("converged", True) is True
        coefs = doc.get("coefficients") or {}
        names = coefs.get("names") or []
        ests = coefs.get("estimate") or []
        if primary_term not in names:
            return False, None, conv
        est_val = ests[names.index(primary_term)]
        if isinstance(est_val, bool) or not isinstance(est_val, (int, float)) or not math.isfinite(float(est_val)):
            return False, None, conv
        return True, float(est_val), conv
    except Exception:
        return False, None, False
    finally:
        _cc._chmod_writable_tree(tmp_dir)
        shutil.rmtree(tmp_dir, ignore_errors=True)


def run_l3_mc(req: dict[str, Any]) -> dict[str, Any]:
    from . import credibility_checks as _cc

    reps = req.get("reps", 50)
    if isinstance(reps, bool) or type(reps) is not int or not (50 <= reps <= 500):
        raise ValueError("reps 必须是 50 到 500 之间的整数")

    main_result_path = Path(req["mainResultPath"])
    sample_flow_path = Path(req["sampleFlowPath"]) if req.get("sampleFlowPath") else None
    entrypoint_path = Path(req["entrypointPath"])
    support_paths = [str(Path(p)) for p in req.get("supportPaths") or []]
    inputs_dir = Path(req["inputsDir"])
    source_dir = Path(req["sourceDir"]) if req.get("sourceDir") else None
    outputs_root_src = Path(req["outputsDir"])
    work_dir = Path(req["workDir"])
    pydeps_dir = req.get("pydepsDir")
    primary_override = Path(req["primaryInputPath"]) if req.get("primaryInputPath") else None

    orig_doc = _cc._strip_forged(_cc._read_strict_json(main_result_path))
    orig_coefs = orig_doc["coefficients"]
    primary_term = str(orig_coefs["names"][0])
    est_orig = float(orig_coefs["estimate"][0])
    se_list = orig_coefs.get("std_error") or [None]
    se_orig = float(se_list[0]) if se_list[0] is not None else None

    flow_doc = _cc._read_strict_json(sample_flow_path) if sample_flow_path and sample_flow_path.exists() else None
    primary_src = (
        primary_override
        if primary_override and primary_override.exists()
        else _locate_primary_input(inputs_dir, flow_doc, entrypoint_path, source_dir=source_dir)
    )
    if primary_src is None:
        raise ValueError("找不到可用于蒙特卡洛自举重采样的主输入数据文件")

    primary_in_source = False
    try:
        primary_rel = str(primary_src.relative_to(inputs_dir))
    except ValueError:
        if source_dir is not None:
            primary_rel = str(primary_src.relative_to(source_dir))
            primary_in_source = True
        else:
            raise
    result_rel = str(main_result_path.relative_to(outputs_root_src))
    csv_head: list[list[str]] | None = None
    csv_rows: list[list[str]] | None = None
    csv_tail: list[list[str]] = []
    csv_delim = ","
    csv_enc = "utf-8"
    csv_meta: dict[str, Any] = {}
    if primary_src.suffix.lower() in (".csv", ".tsv"):
        csv_meta = _read_temp_meta(primary_src) or {}
        header_rows = max(0, int(csv_meta["headerRows"])) if csv_meta.get("headerRows") is not None else 1
        footer_rows = max(0, int(csv_meta["footerRows"])) if csv_meta.get("footerRows") is not None else 0
        csv_enc, csv_delim = _delimited_spec_for_resampling(primary_src)
        with open(primary_src, "r", encoding=csv_enc, newline="") as fh:
            all_rows = list(csv.reader(fh, delimiter=csv_delim))
        end = len(all_rows) - footer_rows
        if end - header_rows < 2:
            raise ValueError("主输入样本行数过少，无法执行蒙特卡洛自举")
        csv_head = all_rows[:header_rows]
        csv_rows = all_rows[header_rows:end]
        csv_tail = all_rows[end:]

    work_dir.mkdir(parents=True, exist_ok=True)
    job_dir = Path(tempfile.mkdtemp(prefix="l3-mc-job-", dir=str(work_dir)))
    global _MC_BASE_DF
    base_parquet_path: str | None = None
    if csv_rows is None:
        try:
            from .tables import read_table

            _MC_BASE_DF = read_table(primary_src, cache=True, verbose=False)
        except Exception:
            _MC_BASE_DF = None
            base_parquet_path = None

    block_plan: dict[str, Any] | None = None
    if csv_rows is not None:
        block_plan = build_csv_block_plan(csv_head, csv_rows, csv_meta, orig_doc, flow_doc, req)
    elif _MC_BASE_DF is not None:
        block_plan = build_df_block_plan(_MC_BASE_DF, orig_doc, flow_doc, req)

    resampling_mode = "cluster_block" if block_plan is not None else "iid_row"
    cluster_col = block_plan["blockCol"] if block_plan is not None else None

    try:
        tasks = [
            {
                "rep": r,
                "workDir": str(job_dir),
                "inputsDir": str(inputs_dir),
                "sourceDir": str(source_dir) if source_dir is not None else None,
                "outputsDir": str(outputs_root_src),
                "entrypointPath": str(entrypoint_path),
                "supportPaths": support_paths,
                "primaryRel": primary_rel,
                "primaryInSource": primary_in_source,
                "resultRel": result_rel,
                "pydepsDir": pydeps_dir,
                "csvHead": csv_head,
                "csvRows": csv_rows,
                "csvTail": csv_tail,
                "csvDelim": csv_delim,
                "csvEnc": csv_enc,
                "baseParquetPath": base_parquet_path,
                "blockPlan": block_plan,
                "primaryTerm": primary_term,
            }
            for r in range(reps)
        ]
        workers = min(4, os.cpu_count() or 2)
        started_at = time.monotonic()
        results: list[tuple[bool, float | None, bool]] = [(False, None, False)] * reps
        done_count = 0
        with ThreadPoolExecutor(max_workers=workers) as pool:
            fut_to_idx = {pool.submit(_mc_bootstrap_worker, task): idx for idx, task in enumerate(tasks)}
            for fut in as_completed(fut_to_idx):
                idx = fut_to_idx[fut]
                try:
                    results[idx] = fut.result()
                except Exception:
                    results[idx] = (False, None, False)
                done_count += 1
                emit_progress("l3_mc", f"蒙特卡洛自举 ({done_count}/{reps})", done_count, reps, started_at=started_at)
    finally:
        _MC_BASE_DF = None
        shutil.rmtree(job_dir, ignore_errors=True)

    ests = [val for ok, val, conv in results if ok and val is not None and conv]
    converged_count = sum(1 for ok, _, conv in results if ok and conv)
    converged_rate = converged_count / reps
    if len(ests) < max(1, int(0.95 * reps)):
        return {
            "mcStatus": "failed",
            "mcReps": reps,
            "mcSummary": f"Bootstrap MC ({reps} reps) 收敛率不足 ({converged_count}/{reps})",
            "meanEstimate": None,
            "sd": None,
            "bias": None,
            "convergedRate": converged_rate,
            "resamplingMode": resampling_mode,
            "clusterColumn": cluster_col,
        }

    mean_est = math.fsum(ests) / len(ests)
    sd = math.sqrt(math.fsum((x - mean_est) ** 2 for x in ests) / (len(ests) - 1))
    bias = mean_est - est_orig
    se_bound = (3.0 * se_orig) if se_orig is not None else 0.0
    tol = max(se_bound, 0.15 * abs(est_orig), 0.05)
    passed = math.isfinite(mean_est) and math.isfinite(sd) and converged_rate >= 0.95 and abs(bias) <= tol
    summary = (
        f"Bootstrap MC ({reps} reps): term={primary_term}, mean={mean_est:.4f}, "
        f"sd={sd:.4f}, bias={bias:+.4f}, converged={converged_count}/{reps}"
    )
    return {
        "mcStatus": "passed" if passed else "failed",
        "mcReps": reps,
        "mcSummary": summary,
        "meanEstimate": mean_est,
        "sd": sd,
        "bias": bias,
        "convergedRate": converged_rate,
        "resamplingMode": resampling_mode,
        "clusterColumn": cluster_col,
    }
