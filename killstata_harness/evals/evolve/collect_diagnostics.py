"""Offline diagnostics collector & sanitizer feeding mine_v2.py (s11-a@1 -> killstata_mine_selection)."""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import platform
import re
import stat
import sys
from uuid import uuid4

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from mine_v2 import (
    MIB,
    MineInputError,
    _Reader,
    _canonical,
    _count,
    _diagnostics_export,
    _digest,
    _directory,
    _fields,
    _hash,
    _json,
    _need,
)

MAX_OUTCOMES_BYTES = 2 * MIB
MAX_EXPORT_BYTES = 4 * MIB
MAX_OUTCOME_ROWS = 10000
MAX_OUTCOME_LINE = 64 * 1024
MAX_OBS_LINE = 16 * 1024
MAX_SELECTION = 200

_UUID_RE = re.compile(r"^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$")
_OBS_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,256}$")
_ENDPOINT_RE = re.compile(r"^endpoint:[a-f0-9]{64}$")
_SEMVER_RE = re.compile(r"^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$")
_SECRET_RE = re.compile(
    r"sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{20,}|AKIA[A-Z0-9]{16}|Bearer\s+[A-Za-z0-9._-]{20,}|/(?:Users|home)(?:/|\b)|[a-zA-Z]:[\\/]|file://",
    re.IGNORECASE,
)

_LEGACY_KINDS = ("turn_completed", "turn_halted", "delivery_created", "delivery_refused")
_TURN_STATUSES = ("completed", "failed", "interrupted")
_HALT_KINDS = ("tokens", "commands", "wallclock", "repeat_error", "memory")
_OBS_METHODS = (
    "item/tool/call",
    "item/tool/requestUserInput",
    "item/commandExecution/requestApproval",
    "item/fileChange/requestApproval",
    "item/permissions/requestApproval",
)
_OBS_TOOLS = (
    "research_spec",
    "research_run",
    "research_deliver",
    "research_dictionary",
    "research_inspect",
    "research_state",
    "research_methods",
    "research_report",
    "unknown",
)
_OBS_CODES = (
    "none",
    "usage_missing",
    "request_aborted",
    "target_changed_before_fetch",
    "fetch_failed",
    "http_4xx",
    "http_5xx",
    "http_other",
    "upstream_stream_failed",
    "downstream_failed",
    "downstream_cancelled",
    "stream_abandoned",
    "unknown",
)
_OBS_FEATURES = ("trusted_state_v1", "upstream_output_limit_v1")


def _is_uuid(value: object) -> bool:
    return type(value) is str and _UUID_RE.fullmatch(value) is not None


def _compact_json(value: object) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def _cov(status: str, records: int | None = None, invalid_rows: int = 0, omitted: int | None = None) -> dict:
    return {"status": status, "records": records, "invalidRows": invalid_rows, "omitted": omitted}


def _env_info() -> dict:
    plat = "darwin" if sys.platform == "darwin" else "linux" if sys.platform.startswith("linux") else "win32" if sys.platform == "win32" else "other"
    mach = platform.machine().lower()
    arch = "arm64" if mach in ("arm64", "aarch64") else "x64" if mach in ("x86_64", "amd64") else "other"
    return {"context": "current_gateway", "platform": plat, "arch": arch, "bunVersion": None}


def _open_pinned_files(target: Path, suffix: str, *, workspaces_dir: bool = False) -> list[tuple[Path, str, str | None]]:
    """Discover pinned regular files safely without following symlinks or exposing hardlinks.

    Returns list of (root_dir, relative_path, workspace_uuid_or_none).
    """
    resolved = Path(os.path.abspath(target))
    try:
        info = os.lstat(resolved)
    except OSError as error:
        raise MineInputError("missing_file" if isinstance(error, FileNotFoundError) else "invalid_file", missing=isinstance(error, FileNotFoundError)) from error

    if stat.S_ISLNK(info.st_mode):
        raise MineInputError("invalid_file")

    if not workspaces_dir and stat.S_ISREG(info.st_mode):
        _need(info.st_nlink == 1, "invalid_file")
        _need(resolved.name.endswith(suffix) and not resolved.name.startswith("."), "invalid_file")
        return [(resolved.parent, resolved.name, None)]

    _need(stat.S_ISDIR(info.st_mode), "invalid_root")
    try:
        root_fd = _directory(resolved)
    except OSError as error:
        raise MineInputError("invalid_root") from error
    results: list[tuple[Path, str, str | None]] = []
    try:
        if workspaces_dir:
            for ws_name in sorted(os.listdir(root_fd)):
                if ws_name.startswith(".") or not _is_uuid(ws_name):
                    continue
                ws_st = os.stat(ws_name, dir_fd=root_fd, follow_symlinks=False)
                if not stat.S_ISDIR(ws_st.st_mode):
                    continue
                ws_fd = os.open(ws_name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=root_fd)
                try:
                    try:
                        out_st = os.stat("outcomes", dir_fd=ws_fd, follow_symlinks=False)
                    except FileNotFoundError:
                        continue
                    if stat.S_ISLNK(out_st.st_mode) or not stat.S_ISDIR(out_st.st_mode):
                        raise MineInputError("invalid_file")
                    out_fd = os.open("outcomes", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=ws_fd)
                    try:
                        for fname in sorted(os.listdir(out_fd)):
                            if fname.startswith(".") or not fname.endswith(suffix):
                                continue
                            fst = os.stat(fname, dir_fd=out_fd, follow_symlinks=False)
                            _need(stat.S_ISREG(fst.st_mode) and fst.st_nlink == 1, "invalid_file")
                            results.append((resolved, f"{ws_name}/outcomes/{fname}", ws_name))
                    finally:
                        os.close(out_fd)
                finally:
                    os.close(ws_fd)
        else:
            def walk(fd: int, prefix: str, depth: int) -> None:
                _need(depth <= 16, "input_limit")
                for entry in sorted(os.listdir(fd)):
                    if entry.startswith("."):
                        continue
                    st = os.stat(entry, dir_fd=fd, follow_symlinks=False)
                    rel = f"{prefix}/{entry}" if prefix else entry
                    if stat.S_ISLNK(st.st_mode):
                        raise MineInputError("invalid_file")
                    if stat.S_ISDIR(st.st_mode):
                        child = os.open(entry, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
                        try:
                            walk(child, rel, depth + 1)
                        finally:
                            os.close(child)
                    elif stat.S_ISREG(st.st_mode):
                        _need(st.st_nlink == 1, "invalid_file")
                        if entry.endswith(suffix):
                            results.append((resolved, rel, None))
                    else:
                        raise MineInputError("invalid_file")

            walk(root_fd, "", 0)
    finally:
        os.close(root_fd)
    return results


def _is_observation_row(value: object) -> bool:
    return type(value) is dict and (value.get("schema") == "killstata_outcome_event" or value.get("kind") == "observation")


def _validate_legacy_row(raw: object, expected_thread_id: str) -> dict:
    _need(_is_uuid(expected_thread_id), "invalid_diagnostics")
    _need(type(raw) is dict and _count(raw.get("at")) and raw.get("threadId") == expected_thread_id, "invalid_diagnostics")
    kind = raw.get("kind")
    _need(kind in _LEGACY_KINDS, "invalid_diagnostics")
    turn_id = raw.get("turnId")
    _need(turn_id is None or _is_uuid(turn_id), "invalid_diagnostics")
    status = raw.get("status")
    _need(status is None or status in _TURN_STATUSES, "invalid_diagnostics")

    def opt_num(key: str, mult: int = 1) -> int | None:
        val = raw.get(key)
        if val is None:
            return None
        _need(_count(val) and _count(val * mult), "invalid_diagnostics")
        return val * mult

    opt_num("commands")
    opt_num("activeSeconds", 1000)
    waiting_ms = opt_num("waitingSeconds", 1000)
    opt_num("tokens")
    limit = kind == "turn_halted" and raw.get("haltKind") in _HALT_KINDS
    return {"kind": kind, "turnId": turn_id, "waitingMs": waiting_ms, "limit": limit}


def _validate_observation_row(raw: object, expected_thread_id: str) -> tuple[dict, str]:
    _need(
        _fields(raw, "schema version kind eventId threadId turnId at source event phase payload")
        and raw["schema"] == "killstata_outcome_event"
        and type(raw["version"]) is int
        and raw["version"] == 2
        and raw["kind"] == "observation"
        and _is_uuid(raw["threadId"])
        and raw["threadId"] == expected_thread_id
        and _is_uuid(raw["turnId"])
        and _count(raw["at"])
        and _hash(raw["eventId"]),
        "invalid_diagnostics",
    )
    src = raw["source"]
    _need(type(src) is dict, "invalid_diagnostics")
    if src.get("kind") == "rpc":
        _need(
            _fields(src, "kind rpcInstanceId requestId method")
            and _is_uuid(src["rpcInstanceId"])
            and ((type(src["requestId"]) is str and _OBS_ID_RE.fullmatch(src["requestId"]) is not None) or _count(src["requestId"]))
            and src["method"] in _OBS_METHODS,
            "invalid_diagnostics",
        )
        canonical_source = {"kind": "rpc", "rpcInstanceId": src["rpcInstanceId"], "requestId": src["requestId"], "method": src["method"]}
    else:
        _need(
            _fields(src, "kind id")
            and src["kind"] in ("turn", "item", "upstream")
            and ((_OBS_ID_RE.fullmatch(src["id"]) is not None) if src["kind"] == "item" else _is_uuid(src["id"])),
            "invalid_diagnostics",
        )
        canonical_source = {"kind": src["kind"], "id": src["id"]}

    event, phase, p = raw["event"], raw["phase"], raw["payload"]
    _need(type(event) is str and type(phase) is str and type(p) is dict, "invalid_diagnostics")
    if event in ("turn", "cancel", "coverage"):
        _need(canonical_source["kind"] == "turn" and canonical_source["id"] == raw["turnId"], "invalid_diagnostics")
    elif event in ("interaction", "gateway_tool", "trusted_api", "trusted_read"):
        _need(canonical_source["kind"] == "rpc", "invalid_diagnostics")
        if event in ("trusted_api", "trusted_read"):
            _need(canonical_source["method"] == "item/tool/call", "invalid_diagnostics")
    else:
        _need(
            (event == "command" and canonical_source["kind"] == "item")
            or (event == "upstream" and canonical_source["kind"] == "upstream"),
            "invalid_diagnostics",
        )

    def pick(keys: str) -> dict:
        return {k: p[k] for k in keys.split()}

    if event == "turn" and phase == "binding":
        base_fields = "productDigest contextDigest baseInstructionsSHA256 developerInstructionsSHA256 conventionsSHA256 modeInstructionsSHA256 instructionSource serverVersion"
        has_extra = "bindingSource" in p or "runtimeSource" in p
        _need(_fields(p, base_fields + (" bindingSource runtimeSource" if has_extra else "")), "invalid_diagnostics")
        for k in base_fields.split()[:6]:
            _need(p[k] is None or _hash(p[k]), "invalid_diagnostics")
        _need(p["instructionSource"] in ("new_thread", "fork", "unknown"), "invalid_diagnostics")
        sv = p["serverVersion"]
        _need(sv is None or (type(sv) is str and len(sv) <= 80 and _SEMVER_RE.fullmatch(sv) is not None), "invalid_diagnostics")
        if has_extra:
            _need(
                p.get("bindingSource") == "gateway_requested"
                and p.get("runtimeSource") == ("unknown" if sv is None else "server_reported"),
                "invalid_diagnostics",
            )
        canonical_payload = {
            **pick(base_fields),
            "bindingSource": "gateway_requested",
            "runtimeSource": "unknown" if sv is None else "server_reported",
        }
    elif event == "turn" and phase in ("started", "terminal"):
        base_fields = ("collector" if phase == "started" else "collector status") + (" features" if "features" in p else "")
        _need(_fields(p, base_fields) and p["collector"] in ("complete", "partial"), "invalid_diagnostics")
        if phase == "terminal":
            _need(p["status"] in ("completed", "failed", "interrupted", "unknown"), "invalid_diagnostics")
        if "features" in p:
            feats = p["features"]
            _need(
                type(feats) is list
                and len(feats) <= len(_OBS_FEATURES)
                and len(set(feats)) == len(feats)
                and all(f in _OBS_FEATURES for f in feats),
                "invalid_diagnostics",
            )
        canonical_payload = pick(base_fields)
        if "features" in p:
            canonical_payload["features"] = sorted(p["features"])
    elif event == "interaction":
        _need(phase in ("requested", "received", "decision", "dispatch", "resolved"), "invalid_diagnostics")
        flds = "kind choice" if phase == "decision" else "kind status" if phase == "dispatch" else "kind code" if phase == "resolved" else "kind"
        _need(_fields(p, flds) and p["kind"] in ("question", "command", "fileChange", "permissions", "spec"), "invalid_diagnostics")
        if phase == "decision":
            _need(p["choice"] in ("approve", "refuse", "unknown"), "invalid_diagnostics")
        elif phase == "dispatch":
            _need(p["status"] in ("written", "failed", "not_attempted"), "invalid_diagnostics")
        elif phase == "resolved":
            _need(p["code"] in ("core_resolved", "cancelled", "worker_exited"), "invalid_diagnostics")
        canonical_payload = pick(flds)
    elif event == "trusted_api":
        _need(phase == "parameter_rejected" and _fields(p, "api code") and p["api"] == "research_state" and p["code"] == "invalid_parameters", "invalid_diagnostics")
        canonical_payload = pick("api code")
    elif event == "trusted_read":
        _need(phase == "returned" and _fields(p, "api readSHA256") and p["api"] == "research_state" and _hash(p["readSHA256"]), "invalid_diagnostics")
        canonical_payload = pick("api readSHA256")
    elif event == "gateway_tool":
        _need(phase in ("requested", "terminal"), "invalid_diagnostics")
        flds = "tool" if phase == "requested" else "tool success dispatch"
        _need(_fields(p, flds) and p["tool"] in _OBS_TOOLS, "invalid_diagnostics")
        if phase == "terminal":
            _need((p["success"] is None or type(p["success"]) is bool) and p["dispatch"] in ("returned", "failed"), "invalid_diagnostics")
        canonical_payload = pick(flds)
    elif event == "command":
        _need(phase in ("started", "terminal"), "invalid_diagnostics")
        flds = "" if phase == "started" else "status exitCode durationMs"
        _need(_fields(p, flds), "invalid_diagnostics")
        if phase == "terminal":
            _need(
                p["status"] in ("completed", "failed", "interrupted", "unknown")
                and (p["exitCode"] is None or (type(p["exitCode"]) is int and -(2**53 - 1) <= p["exitCode"] <= 2**53 - 1))
                and (p["durationMs"] is None or _count(p["durationMs"])),
                "invalid_diagnostics",
            )
        canonical_payload = pick(flds)
    elif event == "cancel":
        _need(phase in ("requested", "ack", "terminal"), "invalid_diagnostics")
        flds = "status" if phase == "terminal" else ""
        _need(_fields(p, flds), "invalid_diagnostics")
        if phase == "terminal":
            _need(p["status"] == "interrupted", "invalid_diagnostics")
        canonical_payload = pick(flds)
    elif event == "coverage":
        _need(phase in ("gap", "limit") and _fields(p, "code") and p["code"] == ("limit" if phase == "limit" else "recording_failed"), "invalid_diagnostics")
        canonical_payload = pick("code")
    else:
        _need(event == "upstream" and phase in ("observed", "sent", "terminal"), "invalid_diagnostics")
        has_resp = phase == "terminal" and ("responseOutcome" in p or "outputLimitCode" in p)
        flds = (
            "requestedModelSHA256 endpointId inputBytes"
            + (" outcome reportedTokens elapsedMs code" if phase == "terminal" else "")
            + (" responseOutcome outputLimitCode" if has_resp else "")
        )
        _need(
            _fields(p, flds)
            and _hash(p["requestedModelSHA256"])
            and type(p["endpointId"]) is str
            and _ENDPOINT_RE.fullmatch(p["endpointId"]) is not None
            and _count(p["inputBytes"]),
            "invalid_diagnostics",
        )
        if phase == "terminal":
            _need(
                p["outcome"] in ("completed", "incomplete", "unknown")
                and (p["reportedTokens"] is None or _count(p["reportedTokens"]))
                and (p["elapsedMs"] is None or _count(p["elapsedMs"]))
                and p["code"] in _OBS_CODES
                and (p["reportedTokens"] is None if p["outcome"] == "unknown" else _count(p["reportedTokens"])),
                "invalid_diagnostics",
            )
        if has_resp:
            expected_limit = "max_output_tokens" if p["responseOutcome"] == "incomplete" else "none" if p["responseOutcome"] == "completed" else "unknown"
            _need(
                p["responseOutcome"] in ("completed", "incomplete", "unknown")
                and p["outputLimitCode"] == expected_limit
                and (p["outcome"] == "unknown" or p["outcome"] == p["responseOutcome"]),
                "invalid_diagnostics",
            )
        canonical_payload = pick(flds)

    expected_id = _digest(("KillStata.observation.v2\0" + _compact_json([raw["threadId"], raw["turnId"], canonical_source, event, phase])).encode("utf-8"))
    _need(raw["eventId"] == expected_id, "invalid_diagnostics")
    row = {
        "eventId": raw["eventId"],
        "threadId": raw["threadId"],
        "turnId": raw["turnId"],
        "source": canonical_source,
        "event": event,
        "phase": phase,
        "payload": canonical_payload,
    }
    sem = _compact_json([raw["threadId"], raw["turnId"], canonical_source, event, phase, canonical_payload])
    return row, sem


def _project_observations(obs_rows: list[tuple[dict, str]], invalid_obs: int, obs_limited: bool) -> dict:
    base_names = (
        "questions",
        "answersReceived",
        "localApprovals",
        "localRefusals",
        "gatewayTools",
        "gatewayToolFailures",
        "commands",
        "failedCommands",
        "cancelRequested",
        "cancelAcknowledged",
        "cancelCompleted",
        "upstreamObserved",
        "upstreamAttempts",
        "upstreamKnown",
        "upstreamUnknown",
    )
    extra_names = ("apiParameterRejects", "trustedStateReads", "repeatedTrustedStateReads", "upstreamOutputLimits")
    counts: dict[str, int | None] = {n: None for n in (*base_names, *extra_names)}
    result: dict = {
        "coverage": "missing",
        "counting": "unique_observed_events",
        "uniqueEvents": None,
        "duplicateRows": 0,
        "conflicts": 0,
        "invalidRows": invalid_obs,
        "counts": counts,
        "commandDurationMs": None,
        "upstreamElapsedMs": None,
        "reportedTokens": None,
        "versions": {"instructions": "unknown", "runtime": "unknown", "routing": "unknown"},
    }
    unique: dict[str, dict] = {}
    unique_sem: dict[str, str] = {}
    conflicts: set[str] = set()
    for row, sem in obs_rows:
        eid = row["eventId"]
        if eid not in unique:
            unique[eid] = row
            unique_sem[eid] = sem
        elif unique_sem[eid] == sem:
            result["duplicateRows"] += 1
        else:
            conflicts.add(eid)
    result["conflicts"] = len(conflicts)
    for eid in conflicts:
        unique.pop(eid, None)
    if not unique:
        result["coverage"] = "limit" if obs_limited else ("invalid" if (invalid_obs or conflicts) else "missing")
        return result

    result["uniqueEvents"] = len(unique)
    rows = list(unique.values())
    turns = {r["turnId"] for r in rows}
    requests: dict[str, list[dict]] = {}
    for r in rows:
        if r["event"] == "upstream":
            key = r["turnId"] + ":" + _compact_json(r["source"])
            requests.setdefault(key, []).append(r)

    requests_closed = all(
        any(r["phase"] == "observed" for r in lst)
        and any(r["phase"] == "terminal" and (r["payload"]["outcome"] == "unknown" or any(s["phase"] == "sent" for s in lst)) for r in lst)
        for lst in requests.values()
    )
    complete = (
        requests_closed
        and not obs_limited
        and not result["invalidRows"]
        and not result["conflicts"]
        and not any(r["event"] == "coverage" for r in rows)
        and all(
            any(r["turnId"] == t and r["event"] == "turn" and r["phase"] == "started" and r["payload"]["collector"] == "complete" for r in rows)
            and any(r["turnId"] == t and r["event"] == "turn" and r["phase"] == "terminal" and r["payload"]["collector"] == "complete" for r in rows)
            for t in turns
        )
    )
    result["coverage"] = "limit" if obs_limited else ("complete" if complete else "partial")

    def inc(name: str) -> None:
        nxt = (counts[name] or 0) + 1
        if _count(nxt):
            counts[name] = nxt

    overflow: set[str] = set()

    def total_sum(key: str, n: object) -> None:
        if _count(n) and key not in overflow:
            nxt = (result[key] or 0) + n  # type: ignore[operator]
            if _count(nxt):
                result[key] = nxt
            else:
                result[key] = None
                overflow.add(key)

    read_keys: set[str] = set()
    if not result["conflicts"]:
        for r in rows:
            ev, ph, p = r["event"], r["phase"], r["payload"]
            if ev == "trusted_api":
                inc("apiParameterRejects")
            elif ev == "trusted_read":
                inc("trustedStateReads")
                rk = f"{r['turnId']}:{p['readSHA256']}"
                if rk in read_keys:
                    inc("repeatedTrustedStateReads")
                read_keys.add(rk)
            elif ev == "interaction":
                if ph == "requested" and p["kind"] == "question":
                    inc("questions")
                elif ph == "received":
                    inc("answersReceived")
                elif ph == "decision" and p["choice"] == "approve":
                    inc("localApprovals")
                elif ph == "decision" and p["choice"] == "refuse":
                    inc("localRefusals")
            elif ev == "gateway_tool":
                if ph == "requested":
                    inc("gatewayTools")
                elif ph == "terminal" and (p["success"] is False or p["dispatch"] == "failed"):
                    inc("gatewayToolFailures")
            elif ev == "command":
                if ph == "started":
                    inc("commands")
                elif ph == "terminal":
                    if p["status"] == "failed" or (type(p["exitCode"]) is int and p["exitCode"] != 0):
                        inc("failedCommands")
                    total_sum("commandDurationMs", p["durationMs"])
            elif ev == "cancel":
                inc("cancelRequested" if ph == "requested" else "cancelAcknowledged" if ph == "ack" else "cancelCompleted")
            elif ev == "upstream":
                if ph == "observed":
                    inc("upstreamObserved")
                elif ph == "sent":
                    inc("upstreamAttempts")
                elif ph == "terminal":
                    inc("upstreamUnknown" if p["outcome"] == "unknown" else "upstreamKnown")
                    total_sum("upstreamElapsedMs", p["elapsedMs"])
                    total_sum("reportedTokens", p["reportedTokens"])
                    if p.get("responseOutcome") == "incomplete" and p.get("outputLimitCode") == "max_output_tokens":
                        inc("upstreamOutputLimits")

    if complete:
        for name in base_names:
            if counts[name] is None:
                counts[name] = 0

    def covered(feature: str) -> bool:
        return complete and all(
            all(
                any(
                    r["turnId"] == t
                    and r["event"] == "turn"
                    and r["phase"] == ph
                    and isinstance(r["payload"].get("features"), list)
                    and feature in r["payload"]["features"]
                    for r in rows
                )
                for ph in ("started", "terminal")
            )
            for t in turns
        )

    if covered("trusted_state_v1"):
        for name in ("apiParameterRejects", "trustedStateReads", "repeatedTrustedStateReads"):
            if counts[name] is None:
                counts[name] = 0
    if covered("upstream_output_limit_v1") and all(
        r["payload"].get("responseOutcome") in ("completed", "incomplete")
        for r in rows
        if r["event"] == "upstream" and r["phase"] == "terminal"
    ):
        if counts["upstreamOutputLimits"] is None:
            counts["upstreamOutputLimits"] = 0

    cmd_starts = [r for r in rows if r["event"] == "command" and r["phase"] == "started"]
    cmd_ends = [r for r in rows if r["event"] == "command" and r["phase"] == "terminal"]
    if (
        not complete
        or not cmd_ends
        or len(cmd_starts) != len(cmd_ends)
        or not all(
            _count(r["payload"]["durationMs"]) and any(s["turnId"] == r["turnId"] and s["source"] == r["source"] for s in cmd_starts)
            for r in cmd_ends
        )
    ):
        result["commandDurationMs"] = None

    measured_upstream = (
        complete
        and bool(requests)
        and all(
            any(r["phase"] == "sent" for r in lst)
            and any(
                r["phase"] == "terminal"
                and r["payload"]["outcome"] != "unknown"
                and _count(r["payload"]["reportedTokens"])
                and _count(r["payload"]["elapsedMs"])
                for r in lst
            )
            for lst in requests.values()
        )
    )
    if not measured_upstream:
        result["reportedTokens"] = None
        result["upstreamElapsedMs"] = None

    bindings = [r for r in rows if r["event"] == "turn" and r["phase"] == "binding"]
    routes = [r for r in rows if r["event"] == "upstream"]
    instr_set = {
        _compact_json([
            r["payload"]["productDigest"],
            r["payload"]["contextDigest"],
            r["payload"]["baseInstructionsSHA256"],
            r["payload"]["developerInstructionsSHA256"],
            r["payload"]["conventionsSHA256"],
            r["payload"]["modeInstructionsSHA256"],
        ])
        for r in bindings
        if r["payload"]["instructionSource"] != "unknown"
    }
    rt_set = {r["payload"]["serverVersion"] for r in bindings if r["payload"]["serverVersion"] is not None}
    route_set = {_compact_json([r["payload"]["requestedModelSHA256"], r["payload"]["endpointId"]]) for r in routes}
    result["versions"] = {
        "instructions": "mixed" if len(instr_set) > 1 else ("recorded" if len(instr_set) == 1 and all(r["payload"]["instructionSource"] != "unknown" for r in bindings) else "unknown"),
        "runtime": "mixed" if len(rt_set) > 1 else ("server_reported" if len(rt_set) == 1 and all(r["payload"]["serverVersion"] is not None for r in bindings) else "unknown"),
        "routing": "mixed" if len(route_set) > 1 else ("recorded" if len(route_set) == 1 else "unknown"),
    }
    return result


def _project_outcomes(raw: bytes, stem: str, workspace_uuid: str | None) -> tuple[dict, set[str]]:
    try:
        content = raw.decode("utf-8", errors="strict")
    except UnicodeError as error:
        raise MineInputError("invalid_json") from error

    forbidden: set[str] = set()
    if workspace_uuid:
        forbidden.add(workspace_uuid)
    expected_thread = stem if _is_uuid(stem) else None
    if expected_thread:
        forbidden.add(expected_thread)

    offset = 0
    outcome_lines = 0
    obs_lines = 0
    valid_legacy = 0
    invalid_legacy = 0
    omitted = 0
    outcome_limit = False
    obs_invalid = 0
    obs_limited = False
    legacy_rows: list[dict] = []
    obs_rows: list[tuple[dict, str]] = []
    bindings: list[dict] = []

    while offset < len(content):
        end = content.find("\n", offset)
        if end == -1:
            omitted += 1
            obs_invalid += 1
            break
        line = content[offset:end]
        offset = end + 1
        if not line.strip():
            continue
        obs_lines += 1
        obs_line_limited = obs_lines > MAX_OUTCOME_ROWS or len(line.encode("utf-8")) > MAX_OBS_LINE
        if obs_line_limited:
            obs_limited = True
        outcome_lines += 1
        if outcome_lines > MAX_OUTCOME_ROWS or len(line.encode("utf-8")) > MAX_OUTCOME_LINE:
            omitted += 1
            outcome_limit = True
            continue
        try:
            parsed = _json(line.encode("utf-8"))
        except MineInputError:
            invalid_legacy += 1
            obs_invalid += 1
            continue

        if type(parsed) is dict:
            for id_key in ("threadId", "turnId", "deliveryId"):
                val = parsed.get(id_key)
                if type(val) is str and _is_uuid(val):
                    forbidden.add(val)

        if _is_observation_row(parsed):
            if expected_thread is None and type(parsed) is dict and _is_uuid(parsed.get("threadId")):
                expected_thread = parsed["threadId"]
                forbidden.add(expected_thread)
            try:
                _need(expected_thread is not None, "invalid_diagnostics")
                row, sem = _validate_observation_row(parsed, expected_thread)
                if not obs_line_limited:
                    obs_rows.append((row, sem))
                    if row["event"] == "turn" and row["phase"] == "binding":
                        bindings.append(row["payload"])
                    if row["event"] == "coverage" and row["phase"] == "limit":
                        obs_limited = True
            except MineInputError:
                obs_invalid += 1
        else:
            if expected_thread is None and type(parsed) is dict and _is_uuid(parsed.get("threadId")):
                expected_thread = parsed["threadId"]
                forbidden.add(expected_thread)
            try:
                _need(expected_thread is not None, "invalid_diagnostics")
                legacy_rows.append(_validate_legacy_row(parsed, expected_thread))
                valid_legacy += 1
            except MineInputError:
                invalid_legacy += 1

    rows_result = None if (valid_legacy == 0 and (invalid_legacy > 0 or omitted > 0)) else legacy_rows
    outcome_status = "limit" if outcome_limit else ("invalid" if not valid_legacy and invalid_legacy else "partial")
    outcome_cov = _cov(outcome_status, 0 if rows_result is None else len(rows_result), invalid_legacy, omitted)

    outcome_records = None if rows_result is None else {k: 0 for k in _LEGACY_KINDS}
    if outcome_records is not None:
        for r in rows_result:
            outcome_records[r["kind"]] += 1

    observations = _project_observations(obs_rows, obs_invalid, obs_limited)

    product_digest = None
    instr_source = "unknown"
    if bindings:
        digests = {b["productDigest"] for b in bindings}
        sources = {b["instructionSource"] for b in bindings}
        if len(sources) == 1:
            only_src = next(iter(sources))
            if only_src in ("new_thread", "fork"):
                instr_source = only_src
        if len(digests) == 1:
            product_digest = next(iter(digests))

    coverage = {
        "outcomes": outcome_cov,
        "usage": _cov("missing"),
        "instructions": _cov("missing"),
        "answers": _cov("missing"),
        "modelBinding": _cov("missing"),
    }
    empty_tokens = {"input": None, "output": None, "total": None, "cachedInput": None}
    observed = {
        "observations": observations,
        "outcomeRecords": outcome_records,
        "outcomeCounting": "record_rows",
        "turn": None,
        "usage": {
            "source": "unknown",
            "turn": dict(empty_tokens),
            "cumulative": dict(empty_tokens),
            "recordedComplete": None,
            "rawRequestsVerified": False,
            "knownRequests": None,
            "unknownRequests": None,
            "pendingRequests": None,
        },
        "answers": None,
        "cpuMs": None,
        "modelMs": None,
        "networkMs": None,
        "repeatedReads": None,
        "apiUsageErrors": None,
        "repairs": None,
    }

    causes: list[dict] = []
    if outcome_records and outcome_records["delivery_refused"] > 0:
        causes.append({"code": "delivery_rework", "evidenceLevel": "candidate"})
    if rows_result and any((r["waitingMs"] or 0) > 0 for r in rows_result):
        causes.append({"code": "waiting_for_decision", "evidenceLevel": "candidate"})
    if rows_result and any(r["limit"] for r in rows_result):
        causes.append({"code": "limit_reached", "evidenceLevel": "candidate"})
    if any(c["status"] != "complete" for c in coverage.values()):
        causes.append({"code": "incomplete_records", "evidenceLevel": "candidate"})

    doc = {
        "schema": "killstata_diagnostics_export",
        "version": 1,
        "ruleVersion": "s11-a@1",
        "selection": "thread",
        "modelAlias": None,
        "versions": {
            "productDigest": product_digest,
            "instructionSource": instr_source,
            "modelBinding": "unknown",
            "historicalRuntime": "unknown",
        },
        "coverage": coverage,
        "observed": observed,
        "candidateCauses": causes,
        "reproducedEvidence": [],
        "environment": _env_info(),
    }
    return doc, forbidden


def _assert_redacted(doc: dict, forbidden_ids: set[str]) -> bytes:
    _diagnostics_export(doc)
    raw = _canonical(doc)
    text = raw.decode("utf-8")
    if _SECRET_RE.search(text):
        raise MineInputError("redaction_failed")
    for ident in forbidden_ids:
        if ident and ident in text:
            raise MineInputError("redaction_failed")
    return raw


def _write_pinned(parent_fd: int, name: str, raw: bytes, mode: int = 0o600) -> None:
    tmp = f".diag-{uuid4()}.tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600, dir_fd=parent_fd)
    try:
        offset = 0
        while offset < len(raw):
            n = os.write(fd, raw[offset:])
            _need(n > 0, "invalid_file")
            offset += n
        os.fchmod(fd, mode)
        os.fsync(fd)
        st = os.fstat(fd)
        _need(st.st_nlink == 1 and st.st_size == len(raw), "invalid_file")
    finally:
        os.close(fd)
    try:
        os.replace(tmp, name, src_dir_fd=parent_fd, dst_dir_fd=parent_fd)
    except BaseException:
        try:
            os.unlink(tmp, dir_fd=parent_fd)
        except OSError:
            pass
        raise


def collect(
    *,
    exports: list[str | Path] = (),  # type: ignore[assignment]
    outcomes: list[str | Path] = (),  # type: ignore[assignment]
    workspaces_dir: str | Path | None = None,
    bundle_dir: str | Path,
    limit: int | None = None,
    strict: bool = True,
) -> tuple[Path, dict]:
    """Collect, sanitize, and bundle diagnostics into a killstata_mine_selection."""
    _need(bool(exports) or bool(outcomes) or workspaces_dir is not None, "invalid_selection")
    if limit is not None:
        _need(type(limit) is int and 1 <= limit <= MAX_SELECTION, "selection_limit")

    docs_by_sha: dict[str, bytes] = {}
    rejected: list[str] = []

    def process_file(root_dir: Path, rel: str, max_bytes: int, kind: str, ws_uuid: str | None) -> None:
        reader = _Reader(root_dir)
        try:
            raw = reader.read(rel, max_bytes)
            reader.current()
        except MineInputError as error:
            if not strict and error.code == "input_limit":
                rejected.append(error.code)
                return
            raise
        finally:
            reader.close()

        try:
            if kind == "export":
                doc = _json(raw)
                canonical_bytes = _assert_redacted(doc, set())
            else:
                stem = Path(rel).stem
                doc, forbidden = _project_outcomes(raw, stem, ws_uuid)
                canonical_bytes = _assert_redacted(doc, forbidden)
        except MineInputError as error:
            if not strict and error.code not in ("redaction_failed",):
                rejected.append(error.code)
                return
            raise

        sha = _digest(canonical_bytes)
        docs_by_sha.setdefault(sha, canonical_bytes)

    for item in exports:
        for root_dir, rel, _ in _open_pinned_files(Path(item), ".json", workspaces_dir=False):
            process_file(root_dir, rel, MAX_EXPORT_BYTES, "export", None)

    for item in outcomes:
        for root_dir, rel, _ in _open_pinned_files(Path(item), ".jsonl", workspaces_dir=False):
            process_file(root_dir, rel, MAX_OUTCOMES_BYTES, "outcomes", None)

    if workspaces_dir is not None:
        for root_dir, rel, ws_uuid in _open_pinned_files(Path(workspaces_dir), ".jsonl", workspaces_dir=True):
            process_file(root_dir, rel, MAX_OUTCOMES_BYTES, "outcomes", ws_uuid)

    sorted_shas = sorted(docs_by_sha)
    truncated = 0
    if len(sorted_shas) > MAX_SELECTION:
        if limit is None:
            raise MineInputError("selection_limit")
        truncated = len(sorted_shas) - limit
        sorted_shas = sorted_shas[:limit]
    elif limit is not None and len(sorted_shas) > limit:
        truncated = len(sorted_shas) - limit
        sorted_shas = sorted_shas[:limit]

    bundle = Path(os.path.abspath(bundle_dir))
    try:
        bundle.mkdir(parents=True, exist_ok=True)
        bundle_fd = _directory(bundle)
    except OSError as error:
        raise MineInputError("invalid_root") from error
    try:
        try:
            os.mkdir("diagnostics", 0o700, dir_fd=bundle_fd)
        except FileExistsError:
            pass
        try:
            diag_fd = os.open("diagnostics", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=bundle_fd)
        except OSError as error:
            raise MineInputError("invalid_root") from error
        try:
            pins: list[dict] = []
            for sha in sorted_shas:
                fname = f"{sha}.json"
                _write_pinned(diag_fd, fname, docs_by_sha[sha], 0o600)
                pins.append({"path": f"diagnostics/{fname}", "sha256": sha})
        finally:
            os.close(diag_fd)

        selection = {
            "schema": "killstata_mine_selection",
            "version": 1,
            "root": os.path.normpath(str(bundle)),
            "runs": [],
            "diagnostics": pins,
        }
        _write_pinned(bundle_fd, "selection.json", _canonical(selection), 0o600)
    finally:
        os.close(bundle_fd)

    summary = {
        "collected": len(pins),
        "truncated": truncated,
        "rejected": len(rejected),
        "rejectedCodes": sorted(set(rejected)),
    }
    return bundle / "selection.json", summary


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="收集并脱敏本地诊断，生成 killstata_mine_selection")
    ap.add_argument("--exports", nargs="+", type=Path, default=[])
    ap.add_argument("--outcomes", nargs="+", type=Path, default=[])
    ap.add_argument("--workspaces-dir", type=Path, default=None)
    ap.add_argument("--bundle-dir", type=Path, required=True)
    ap.add_argument("--limit", type=int, default=None)
    ap.add_argument("--strict", action="store_true")
    a = ap.parse_args(argv)
    if not a.exports and not a.outcomes and a.workspaces_dir is None:
        ap.error("need --exports, --outcomes, or --workspaces-dir")
    try:
        selection_path, summary = collect(
            exports=a.exports,
            outcomes=a.outcomes,
            workspaces_dir=a.workspaces_dir,
            bundle_dir=a.bundle_dir,
            limit=a.limit,
            strict=a.strict,
        )
    except MineInputError as error:
        ap.error(error.code)
    print(json.dumps({"selection": str(selection_path), **summary}, ensure_ascii=False, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
