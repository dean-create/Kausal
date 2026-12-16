"""L3 手写估计量冒烟核验与并行蒙特卡洛自举模块（纯标准库顶层导入）。"""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor, as_completed
import csv
import math
import os
from pathlib import Path
import random
import re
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
    sync_aux_csv_rows,
    sync_aux_df,
)
from .credibility_permute import (
    MAX_L2_INMEMORY_BYTES,
    _copy_inputs_and_code,
    _delimited_spec_for_resampling,
    _locate_all_tabular_inputs,
    _locate_primary_input,
    _read_temp_meta,
    _sync_temp_read_meta,
    _write_table_like,
)
from .progress import emit_progress

_MC_BASE_DF: Any = None
_MC_AUX_DFS: dict[str, Any] = {}
_INTERCEPT_NAMES = frozenset({"intercept", "_cons", "const", "(intercept)", "constant", "cons"})


def _is_intercept_term(name: str) -> bool:
    return name.strip().strip('"').strip("'").lower() in _INTERCEPT_NAMES


def _select_primary_term_idx(names: list[str], req: dict[str, Any]) -> int:
    if not names:
        raise ValueError("主结果 coefficients.names 不能为空")
    targets: list[str] = []
    for raw in (req.get("targetTerm"), req.get("targetTerms"), req.get("keyVars")):
        items = [raw] if isinstance(raw, str) else (list(raw) if isinstance(raw, (list, tuple)) else [])
        for it in items:
            if isinstance(it, str):
                cleaned = it.strip()
                if cleaned and not _is_intercept_term(cleaned) and cleaned not in targets:
                    targets.append(cleaned)
    non_icpt = [(i, str(n)) for i, n in enumerate(names) if not _is_intercept_term(str(n))]
    for t in targets:
        for i, n in non_icpt:
            if n == t or n.strip().strip('"').strip("'") == t:
                return i
    for t in targets:
        tl = t.lower()
        for i, n in non_icpt:
            if n.strip().strip('"').strip("'").lower() == tl:
                return i
    for t in targets:
        pat = re.compile(rf"(?<![A-Za-z0-9_]){re.escape(t)}(?![A-Za-z0-9_])")
        for i, n in non_icpt:
            if pat.search(n):
                return i
    return non_icpt[0][0] if non_icpt else 0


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
    aux_specs: list[dict[str, Any]] = task.get("auxSpecs") or []
    primary_term: str = task["primaryTerm"]

    tmp_dir = Path(tempfile.mkdtemp(prefix=f"l3-mc-{rep}-", dir=str(work_dir)))
    try:
        in_copy_rels = [*([] if primary_in_source else [primary_rel]), *(Path(a["rel"]) for a in aux_specs if not a["inSource"])]
        src_copy_rels = [*([primary_rel] if primary_in_source else []), *(Path(a["rel"]) for a in aux_specs if a["inSource"])]
        temp_inputs, temp_outputs, entry_rel = _copy_inputs_and_code(
            inputs_dir=inputs_dir,
            entrypoint_path=entrypoint_path,
            support_paths=support_paths,
            outputs_root_src=outputs_root_src,
            temp_root=tmp_dir,
            source_dir=source_dir,
            workdir_copy_rels=src_copy_rels or None,
            resample_rels=in_copy_rels or None,
        )
        rng = random.Random(20261201 + rep)
        boot_target = (tmp_dir / "workdir" / primary_rel) if primary_in_source else (temp_inputs / primary_rel)
        draw_maps: list[dict[str, dict[Any, Any]]] = []
        if csv_rows is not None:
            if block_plan is not None and block_plan.get("mode") == "csv":
                sampled = sample_csv_block(csv_rows, block_plan, rng, out_draw_maps=draw_maps if aux_specs else None)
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
                _write_table_like(sample_df_block(df, block_plan, rng, out_draw_maps=draw_maps if aux_specs else None), boot_target)
            else:
                idx = [rng.randrange(n) for _ in range(n)]
                _write_table_like(df.iloc[idx].reset_index(drop=True), boot_target)

        if draw_maps and aux_specs:
            for aux in aux_specs:
                aux_dst = (tmp_dir / "workdir" / aux["rel"]) if aux["inSource"] else (temp_inputs / aux["rel"])
                if aux.get("mode") == "csv":
                    synced_rows = sync_aux_csv_rows(aux["head"], aux["rows"], aux["meta"], draw_maps)
                    if synced_rows is not None:
                        with open(aux_dst, "w", encoding=aux["enc"], newline="") as fh:
                            writer = csv.writer(fh, delimiter=aux["delim"], lineterminator="\n")
                            if aux["head"]:
                                writer.writerows(aux["head"])
                            writer.writerows(synced_rows)
                            if aux["tail"]:
                                writer.writerows(aux["tail"])
                        _sync_temp_read_meta(aux_dst)
                elif aux.get("dfKey") in _MC_AUX_DFS:
                    synced_df = sync_aux_df(_MC_AUX_DFS[aux["dfKey"]], draw_maps)
                    if synced_df is not None:
                        _write_table_like(synced_df, aux_dst)
        _cc._chmod_readonly_tree(temp_inputs)
        for rel_s in src_copy_rels:
            try:
                os.chmod(tmp_dir / "workdir" / rel_s, 0o444)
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
    orig_names = [str(n) for n in (orig_coefs.get("names") or [])]
    term_idx = _select_primary_term_idx(orig_names, req)
    primary_term = orig_names[term_idx]
    est_orig = float(orig_coefs["estimate"][term_idx])
    se_list = orig_coefs.get("std_error") or []
    se_orig = float(se_list[term_idx]) if term_idx < len(se_list) and se_list[term_idx] is not None else None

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
    try:
        _MC_BASE_DF = None
        _MC_AUX_DFS.clear()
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

        aux_specs: list[dict[str, Any]] = []
        if block_plan is not None:
            rw_cols = {str(rw["col"]) for rw in (block_plan.get("rewrites") or [])}
            all_tbls = _locate_all_tabular_inputs(
                inputs_dir, flow_doc, entrypoint_path, source_dir=source_dir, support_paths=[Path(p) for p in support_paths],
            )
            prim_res = primary_src.resolve()
            for aux_idx, aux_src in enumerate(all_tbls):
                if aux_src.resolve() == prim_res or aux_src.stat().st_size > MAX_L2_INMEMORY_BYTES:
                    continue
                aux_in_src = False
                try:
                    aux_rel = str(aux_src.relative_to(inputs_dir))
                except ValueError:
                    if source_dir is not None:
                        try:
                            aux_rel = str(aux_src.relative_to(source_dir))
                            aux_in_src = True
                        except ValueError:
                            continue
                    else:
                        continue
                if aux_src.suffix.lower() in (".csv", ".tsv"):
                    try:
                        ameta = _read_temp_meta(aux_src) or {}
                        a_hr = max(0, int(ameta["headerRows"])) if ameta.get("headerRows") is not None else 1
                        a_fr = max(0, int(ameta["footerRows"])) if ameta.get("footerRows") is not None else 0
                        a_enc, a_delim = _delimited_spec_for_resampling(aux_src)
                        with open(aux_src, "r", encoding=a_enc, newline="") as fh:
                            a_all = list(csv.reader(fh, delimiter=a_delim))
                        a_end = len(a_all) - a_fr
                        a_head = a_all[:a_hr]
                        if a_head and a_end > a_hr:
                            a_nr = max(1, min(len(a_head), int(ameta["nameRow"]))) if ameta.get("nameRow") is not None else 1
                            a_cols = {str(c).strip() for c in a_head[a_nr - 1]}
                            if a_cols & rw_cols:
                                aux_specs.append({
                                    "mode": "csv", "rel": aux_rel, "inSource": aux_in_src, "head": a_head,
                                    "rows": a_all[a_hr:a_end], "tail": a_all[a_end:], "delim": a_delim, "enc": a_enc, "meta": ameta,
                                })
                    except Exception:
                        continue
                else:
                    try:
                        from .tables import read_table
                        adf = read_table(aux_src, cache=True, verbose=False)
                        if {str(c) for c in adf.columns} & rw_cols:
                            df_key = f"aux_{aux_idx}"
                            _MC_AUX_DFS[df_key] = adf
                            aux_specs.append({"mode": "df", "rel": aux_rel, "inSource": aux_in_src, "dfKey": df_key})
                    except Exception:
                        continue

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
                "auxSpecs": aux_specs,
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
        _MC_AUX_DFS.clear()
        _cc._chmod_writable_tree(job_dir)
        shutil.rmtree(job_dir, ignore_errors=True)

    ests = [val for ok, val, conv in results if ok and val is not None and conv]
    converged_count = sum(1 for ok, _, conv in results if ok and conv)
    converged_rate = converged_count / reps
    if len(ests) < max(1, int(0.95 * reps)):
        return {
            "mcStatus": "failed",
            "mcReps": reps,
            "mcSummary": f"Bootstrap MC ({reps} reps) 收敛率不足 ({converged_count}/{reps})",
            "primaryTerm": primary_term,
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
        "primaryTerm": primary_term,
        "meanEstimate": mean_est,
        "sd": sd,
        "bias": bias,
        "convergedRate": converged_rate,
        "resamplingMode": resampling_mode,
        "clusterColumn": cluster_col,
    }
