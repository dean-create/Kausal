"""Issue #7 TDD: 惰性 __init__.py、合并 AST 审计 audit-and-scan、.ks-* copytree 过滤、预热只读 Worker。"""
from __future__ import annotations

import ast
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from killstata_econometrics_engine import credibility_checks


class LazyInitAndAuditTests(unittest.TestCase):
    def test_package_init_is_lazy_pep562(self):
        code = (
            "import sys; "
            "import killstata_econometrics_engine as eng; "
            "loaded_before = ('pydantic' in sys.modules, 'pandas' in sys.modules, 'numpy' in sys.modules, "
            "'killstata_econometrics_engine.research' in sys.modules, 'killstata_econometrics_engine.registry' in sys.modules); "
            "v = eng.PROTOCOL_VERSION; "
            "fn = eng.save_result; "
            "gm = eng.get_method; "
            "print(loaded_before, v, callable(fn), callable(gm))"
        )
        proc = subprocess.run(
            [sys.executable, "-c", code],
            capture_output=True,
            text=True,
            check=True,
        )
        self.assertEqual(proc.stdout.strip(), "(False, False, False, False, False) 1 True True")

    def test_audit_and_scan_single_ast_parse_and_cli(self):
        with tempfile.TemporaryDirectory() as td:
            script = Path(td) / "est.py"
            script.write_text(
                "import statspai as sp\n"
                "def run(df):\n"
                "    return sp.did(df)\n",
                encoding="utf-8",
            )
            with patch.object(ast, "parse", wraps=ast.parse) as parse_spy:
                merged = credibility_checks.audit_and_scan([script])
            self.assertEqual(parse_spy.call_count, 1)
            self.assertEqual(merged["audit"], credibility_checks.audit_scripts([script]))
            self.assertEqual(merged["statspai"], credibility_checks.scan_statspai_calls([script]))

            proc = subprocess.run(
                [sys.executable, "-m", "killstata_econometrics_engine.credibility_checks", "audit-and-scan", "--entrypoint", str(script)],
                capture_output=True,
                text=True,
                check=True,
            )
            cli_out = json.loads(proc.stdout)
            self.assertEqual(cli_out, merged)

    def test_copy_inputs_and_code_ignores_ks_internal_dirs(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            inputs = root / "inputs"
            outputs = root / "outputs"
            tmp = root / "tmp"
            inputs.mkdir()
            outputs.mkdir()
            tmp.mkdir()
            (inputs / "data.csv").write_text("x\n1\n", encoding="utf-8")
            (inputs / ".ks-meta").mkdir()
            (inputs / ".ks-meta" / "data.csv.read.json").write_text("{}", encoding="utf-8")
            for ignored in (".ks-managed", ".ks-reports", ".ks-verifications", ".ks-cache", ".ks-table-cache"):
                d = inputs / ignored
                d.mkdir()
                (d / "heavy.bin").write_bytes(b"x" * 1024)
            entry = outputs / "run.py"
            entry.write_text("print('ok')\n", encoding="utf-8")

            temp_inputs, _, _ = credibility_checks._copy_inputs_and_code(
                inputs_dir=inputs,
                entrypoint_path=entry,
                support_paths=[],
                outputs_root_src=outputs,
                temp_root=tmp,
            )
            self.assertTrue((temp_inputs / "data.csv").exists())
            self.assertTrue((temp_inputs / ".ks-meta" / "data.csv.read.json").exists())
            for ignored in (".ks-managed", ".ks-reports", ".ks-verifications", ".ks-cache", ".ks-table-cache"):
                self.assertFalse((temp_inputs / ignored).exists(), f"{ignored} should not be copied")


class ReadonlyWorkerTests(unittest.TestCase):
    def test_worker_ndjson_roundtrip_and_isolation(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            csv_path = root / "sample.csv"
            csv_path.write_text("id,year,y\n1,2020,10\n2,2021,20\n", encoding="utf-8")
            script_path = root / "est.py"
            script_path.write_text("import statspai as sp\nsp.ols()\n", encoding="utf-8")

            proc = subprocess.Popen(
                [sys.executable, "-m", "killstata_econometrics_engine.readonly_worker"],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            try:
                assert proc.stdout is not None and proc.stdin is not None
                ready_line = proc.stdout.readline()
                self.assertTrue(ready_line, "worker must emit ready line")
                ready = json.loads(ready_line)
                self.assertTrue(ready.get("ready"))

                def rpc(req: dict) -> dict:
                    proc.stdin.write(json.dumps(req) + "\n")
                    proc.stdin.flush()
                    line = proc.stdout.readline()
                    self.assertTrue(line, f"empty response for {req}")
                    return json.loads(line)

                r_ping = rpc({"id": "1", "op": "ping", "args": {}})
                self.assertTrue(r_ping["ok"])
                self.assertTrue(r_ping["result"]["pong"])

                r_prev = rpc({"id": "2", "op": "tables_preview", "args": {"file": str(csv_path), "limit": 5}, "cwd": str(root)})
                self.assertTrue(r_prev["ok"], r_prev)
                self.assertEqual(r_prev["result"]["totalRows"], 2)

                r_prof = rpc({"id": "3", "op": "data_profile", "args": {"file": str(csv_path), "cache": False}, "cwd": str(root)})
                self.assertTrue(r_prof["ok"], r_prof)
                self.assertEqual(r_prof["result"]["table"]["rows"], 2)

                r_insp = rpc({"id": "4", "op": "inspect_tool", "args": {"argv": ["sample", "--input", str(csv_path), "--rows", "2"]}, "cwd": str(root)})
                self.assertTrue(r_insp["ok"], r_insp)
                self.assertEqual(r_insp["result"]["rowsTotal"], 2)

                r_ast = rpc({"id": "5", "op": "audit_and_scan", "args": {"entrypoint": str(script_path)}})
                self.assertTrue(r_ast["ok"], r_ast)
                self.assertTrue(r_ast["result"]["audit"]["ok"])
                self.assertEqual(len(r_ast["result"]["statspai"]["calls"]), 1)

                # Invalid op returns ok=False without killing worker
                r_bad = rpc({"id": "6", "op": "nonexistent_op", "args": {}})
                self.assertFalse(r_bad["ok"])

                # Worker still alive after error
                r_ping2 = rpc({"id": "7", "op": "ping", "args": {}})
                self.assertTrue(r_ping2["ok"])
            finally:
                if proc.stdin:
                    proc.stdin.close()
                proc.wait(timeout=10)

    def test_sigterm_handler_forwards_to_active_child(self):
        import os
        import signal
        from killstata_econometrics_engine import readonly_worker

        killed: list[tuple[int, int]] = []
        with patch.object(readonly_worker, "_ACTIVE_CHILD_PID", 98765):
            with patch.object(os, "kill", side_effect=lambda pid, sig: killed.append((pid, sig))):
                with self.assertRaises(SystemExit) as caught:
                    readonly_worker._handle_sigterm(signal.SIGTERM, None)
        self.assertEqual(caught.exception.code, 128 + signal.SIGTERM)
        self.assertEqual(killed, [(98765, signal.SIGTERM)])


if __name__ == "__main__":
    unittest.main()
