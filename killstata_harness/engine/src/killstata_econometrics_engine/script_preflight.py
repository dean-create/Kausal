"""1 秒本地自愈预检：语法检查 + AST 审计 + 子样本沙箱试运行（纯标准库顶层导入）。"""
from __future__ import annotations

import argparse
import ast
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time
from typing import Any

from .credibility_checks import _build_sandbox_env, _chmod_readonly_tree, _chmod_writable_tree, audit_scripts
from .credibility_permute import _DATA_EXTS, _stage_workdir_overlay
from .script_preflight_sampling import (
    _FULL_COPY_MAX_BYTES as _FULL_COPY_MAX_BYTES,
    _FULL_COPY_MAX_ROWS as _FULL_COPY_MAX_ROWS,
    _sample_csv_file as _sample_csv_file,
    _sample_data_file as _sample_data_file,
    _sample_dta_file as _sample_dta_file,
    _sample_panel_df as _sample_panel_df,
    _sample_parquet_file as _sample_parquet_file,
    _sample_xlsx_file as _sample_xlsx_file,
    _should_full_copy as _should_full_copy,
    _stage_multi_table_inputs as _stage_multi_table_inputs,
)

_DEFAULT_SAMPLE_ROWS = 200
_DEFAULT_TIMEOUT_S = 10.0
_TRACEBACK_LINE_RE = re.compile(r'File "([^"]+)", line (\d+)')


def _stage_sampled_inputs(inputs_dir: Path, temp_inputs: Path, sample_rows: int) -> bool:
    temp_inputs.mkdir(parents=True, exist_ok=True)
    if not inputs_dir.is_dir():
        return False
    meta_dir = inputs_dir / ".ks-meta"
    if meta_dir.is_dir() and not meta_dir.is_symlink():
        for mroot_str, mdirs, mfiles in os.walk(meta_dir, followlinks=False):
            mroot = Path(mroot_str)
            mrel = mroot.relative_to(meta_dir)
            mdirs[:] = sorted(d for d in mdirs if not (mroot / d).is_symlink())
            for mf in sorted(mfiles):
                msrc = mroot / mf
                if msrc.is_symlink() or not msrc.is_file():
                    continue
                mdst = temp_inputs / ".ks-meta" / mrel / mf
                mdst.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(msrc, mdst)
                try:
                    os.chmod(mdst, 0o600)
                except OSError:
                    pass
    data_files: list[tuple[Path, Path]] = []
    other_files: list[tuple[Path, Path]] = []
    for root_str, dirnames, filenames in os.walk(inputs_dir, followlinks=False):
        root_p = Path(root_str)
        rel_root = root_p.relative_to(inputs_dir)
        dirnames[:] = sorted(d for d in dirnames if not d.startswith(".") and not (root_p / d).is_symlink())
        for fname in sorted(filenames):
            if fname.startswith("."):
                continue
            src = root_p / fname
            if src.is_symlink() or not src.is_file():
                continue
            dst = temp_inputs / rel_root / fname
            if src.suffix.lower() in _DATA_EXTS:
                data_files.append((src, dst))
            else:
                other_files.append((src, dst))
    for src, dst in other_files:
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, dst)
    if len(data_files) == 1:
        return _sample_data_file(data_files[0][0], data_files[0][1], sample_rows)
    if len(data_files) >= 2:
        return _stage_multi_table_inputs(data_files, sample_rows)
    return False


def _parse_runtime_error(
    stderr: str,
    stdout: str,
    script_name: str,
    returncode: int,
    *,
    subsampled: bool = False,
    sample_rows: int | None = None,
) -> dict[str, Any]:
    text = (stderr or "").strip() or (stdout or "").strip()
    lines = [ln for ln in text.splitlines() if ln.strip()]
    last_line = lines[-1] if lines else f"脚本异常退出 (exit={returncode})"
    err_line: int | None = None
    for match in _TRACEBACK_LINE_RE.finditer(text):
        fname, lineno_str = match.group(1), match.group(2)
        if Path(fname).name == script_name:
            err_line = int(lineno_str)
    if err_line is None:
        matches = list(_TRACEBACK_LINE_RE.finditer(text))
        if matches:
            err_line = int(matches[-1].group(2))

    hint: str | None = None
    if "KeyError:" in last_line:
        missing = last_line.split("KeyError:", 1)[1].strip()
        hint = f"数据表中缺少列或键 {missing}，请核对原始字段名与大小写。"
    elif "TypeError:" in last_line:
        hint = "参数类型或运算对象类型不匹配，请检查数值列是否存在字符串或缺失值。"
    elif "ValueError:" in last_line:
        hint = "数值或维度不合法，请检查样本过滤后是否为空或存在 NaN/Inf。"
    elif "ModuleNotFoundError:" in last_line:
        hint = "缺少 Python 依赖库，请改用底座已安装库或通过受控扩展安装。"
    elif "FileNotFoundError:" in last_line:
        hint = "找不到目标文件，请使用相对路径 ../inputs/<文件名>（或绑定目录的 ../workdir/<文件名>）读取原始数据。"

    if subsampled and sample_rows is not None:
        sub_note = f"当前为 {sample_rows} 行子样本预检，请勿为迎合子样本行数破坏全量脚本逻辑。"
        hint = f"{hint}（{sub_note}）" if hint is not None else sub_note

    issue: dict[str, Any] = {
        "kind": "runtime",
        "severity": "error",
        "message": last_line[:400],
    }
    if err_line is not None:
        issue["line"] = err_line
    if hint is not None:
        issue["hint"] = hint
    return issue


def _collect_saved_results(temp_outputs: Path) -> list[str]:
    found: list[str] = []
    for p in sorted(temp_outputs.rglob("*.json")):
        if not p.is_file() or p.name.startswith("."):
            continue
        rel = p.relative_to(temp_outputs).as_posix()
        if rel.startswith("results/") or p.name in ("sample_flow.json", "result.json"):
            found.append(rel)
            continue
        try:
            doc = json.loads(p.read_text(encoding="utf-8"))
            if isinstance(doc, dict) and ("coefficients" in doc or "schema_version" in doc):
                found.append(rel)
        except Exception:
            continue
    return found


def preflight_script(
    script_path: str | Path,
    workdir: str | Path,
    inputs_dir: str | Path,
    sample_rows: int = _DEFAULT_SAMPLE_ROWS,
    *,
    timeout_s: float = _DEFAULT_TIMEOUT_S,
    pydeps_dir: str | None = None,
    source_dir: str | Path | None = None,
) -> dict[str, Any]:
    """在独立临时子样本沙箱中执行 1 秒级本地预检（语法 + AST + 试运行）。"""
    t0 = time.monotonic()
    script_p = Path(script_path).resolve()
    workdir_p = Path(workdir).resolve()
    inputs_p = Path(inputs_dir).resolve()
    n_rows = max(1, min(int(sample_rows), 5000))

    syntax_errors: list[dict[str, Any]] = []
    ast_findings: list[dict[str, Any]] = []
    runtime_error: dict[str, Any] | None = None
    saved_results: list[str] = []

    def _finish(ok_flag: bool) -> dict[str, Any]:
        return {
            "schema": "killstata_script_preflight",
            "version": 1,
            "ok": ok_flag,
            "scriptPath": str(script_p),
            "sampleRows": n_rows,
            "elapsedMs": max(1, int((time.monotonic() - t0) * 1000)),
            "syntaxErrors": syntax_errors,
            "astFindings": ast_findings,
            "runtimeError": runtime_error,
            "savedResults": saved_results,
        }

    # 1. 读取与语法检查
    try:
        source = script_p.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError) as exc:
        syntax_errors.append({
            "kind": "syntax",
            "severity": "error",
            "message": f"无法读取脚本：{exc}",
            "line": 1,
        })
        return _finish(False)

    try:
        ast.parse(source, filename=str(script_p))
    except SyntaxError as exc:
        issue: dict[str, Any] = {
            "kind": "syntax",
            "severity": "error",
            "message": f"SyntaxError: {exc.msg}",
            "line": int(exc.lineno or 1),
        }
        if exc.text:
            issue["hint"] = f"请检查第 {issue['line']} 行附近语法：{exc.text.strip()[:120]}"
        syntax_errors.append(issue)
        return _finish(False)

    # 2. AST 静态安全与学术红线审计
    audit = audit_scripts([script_p])
    for v in audit.get("violations") or []:
        finding: dict[str, Any] = {
            "kind": "ast",
            "severity": "error",
            "message": str(v.get("message") or v.get("rule") or "AST 静态审计违规"),
        }
        if isinstance(v.get("line"), int):
            finding["line"] = v["line"]
        if v.get("rule"):
            finding["hint"] = f"规则 {v['rule']}"
        ast_findings.append(finding)

    if ast_findings:
        return _finish(False)

    # 3. 独立临时子样本沙箱试运行（严禁修改原始 inputs_dir）
    tmp_root = Path(tempfile.mkdtemp(prefix="ks-preflight-"))
    try:
        temp_inputs = tmp_root / "inputs"
        temp_outputs = tmp_root / "outputs"
        was_subsampled = _stage_sampled_inputs(inputs_p, temp_inputs, n_rows)
        _chmod_readonly_tree(temp_inputs)
        if source_dir is not None:
            source_p = Path(source_dir).resolve()
            if source_p.is_dir():
                mounted_wd = _stage_workdir_overlay(source_p, tmp_root, copy_target_rel=None)
                if not mounted_wd.is_symlink():
                    _chmod_readonly_tree(mounted_wd)

        temp_outputs.mkdir(parents=True, exist_ok=True)
        try:
            rel_entry = script_p.relative_to(workdir_p)
        except ValueError:
            rel_entry = Path(script_p.name)

        if workdir_p.is_dir():
            for py_file in sorted(workdir_p.rglob("*.py")):
                if py_file.is_symlink() or not py_file.is_file():
                    continue
                rel_py = py_file.relative_to(workdir_p)
                if any(part.startswith(".") for part in rel_py.parts):
                    continue
                dest_py = temp_outputs / rel_py
                dest_py.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(py_file, dest_py)

        dest_entry = temp_outputs / rel_entry
        dest_entry.parent.mkdir(parents=True, exist_ok=True)
        if not dest_entry.exists():
            shutil.copy2(script_p, dest_entry)

        env = _build_sandbox_env(pydeps_dir)
        env.update({"KAUSAL_OFFLINE": "1", "KAUSAL_PREFLIGHT": "1", "PYTHONUTF8": "1", "HTTP_PROXY": "http://127.0.0.1:0", "HTTPS_PROXY": "http://127.0.0.1:0", "ALL_PROXY": "http://127.0.0.1:0"})
        env.pop("NO_PROXY", None)
        env.pop("no_proxy", None)

        popen_kwargs: dict[str, Any] = {
            "cwd": str(temp_outputs), "env": env, "stdout": subprocess.PIPE, "stderr": subprocess.PIPE,
            "text": True, "encoding": "utf-8", "errors": "replace",
        }
        if os.name != "nt":
            popen_kwargs["start_new_session"] = True
        proc = subprocess.Popen([sys.executable, str(rel_entry)], **popen_kwargs)
        try:
            stdout_txt, stderr_txt = proc.communicate(timeout=max(0.5, float(timeout_s)))
        except subprocess.TimeoutExpired:
            if os.name != "nt":
                import signal

                try:
                    os.killpg(proc.pid, signal.SIGKILL)
                except OSError:
                    proc.kill()
            else:
                proc.kill()
            try:
                proc.communicate(timeout=2)
            except Exception:
                pass
            runtime_error = {"kind": "runtime", "severity": "error", "message": f"子样本预检超时（>{timeout_s:.1f}s）", "hint": "请检查脚本是否包含死循环、重型网格搜索或外部网络请求。"}
            return _finish(False)

        if proc.returncode != 0:
            runtime_error = _parse_runtime_error(
                stderr_txt or "",
                stdout_txt or "",
                script_p.name,
                proc.returncode,
                subsampled=was_subsampled,
                sample_rows=n_rows,
            )
            return _finish(False)

        saved_results = _collect_saved_results(temp_outputs)
        return _finish(True)
    finally:
        mounted_workdir = tmp_root / "workdir"
        try:
            if mounted_workdir.is_symlink():
                mounted_workdir.unlink()
            elif hasattr(mounted_workdir, "is_junction") and mounted_workdir.is_junction():
                mounted_workdir.rmdir()
        except OSError:
            pass
        _chmod_writable_tree(tmp_root)
        shutil.rmtree(tmp_root, ignore_errors=True)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="script_preflight")
    for flag, kw in (("--script", {"required": True}), ("--workdir", {"required": True}), ("--inputs-dir", {"required": True}), ("--sample-rows", {"type": int, "default": _DEFAULT_SAMPLE_ROWS}), ("--timeout", {"type": float, "default": _DEFAULT_TIMEOUT_S}), ("--pydeps-dir", {"default": None}), ("--source-dir", {"default": None})):
        parser.add_argument(flag, **kw)
    ns = parser.parse_args(argv)
    res = preflight_script(ns.script, ns.workdir, ns.inputs_dir, sample_rows=ns.sample_rows, timeout_s=ns.timeout, pydeps_dir=ns.pydeps_dir, source_dir=ns.source_dir)
    print(json.dumps(res, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
