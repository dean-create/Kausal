"""Zygote 池扩展、parallel_fork、compute_cache、progress 与 explore_runner 单元测试。"""
from __future__ import annotations

import io
import json
import os
from pathlib import Path
import random
import subprocess
import sys
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from killstata_econometrics_engine import readonly_worker
from killstata_econometrics_engine.compute_cache import ComputeCache
from killstata_econometrics_engine.credibility_permute import permute_inputs_parallel
from killstata_econometrics_engine.errors import EngineError
from killstata_econometrics_engine.explore_runner import MAX_OUTPUT_BYTES, run_explore_script
from killstata_econometrics_engine.parallel_fork import run_parallel_readonly
from killstata_econometrics_engine.progress import emit_progress, reset_progress_throttle


class ProgressTests(unittest.TestCase):
    def setUp(self) -> None:
        reset_progress_throttle()

    def test_throttle_and_force_first_last(self) -> None:
        buf = io.StringIO()
        now = [100.0]
        with patch("killstata_econometrics_engine.progress.time.monotonic", side_effect=lambda: now[0]):
            self.assertTrue(emit_progress("mc", "step\n1", 1, 5, started_at=99.0, stream=buf))
            now[0] = 100.05
            self.assertFalse(emit_progress("mc", "step 2", 2, 5, started_at=99.0, stream=buf))
            now[0] = 100.21
            self.assertTrue(emit_progress("mc", "step 3", 3, 5, started_at=99.0, stream=buf))
            now[0] = 100.22
            self.assertFalse(emit_progress("mc", "step 4", 4, 5, started_at=99.0, stream=buf))
            now[0] = 100.23
            self.assertTrue(emit_progress("mc", "step 5", 5, 5, started_at=99.0, stream=buf))
            # 完成后新一轮首步再次强制输出
            self.assertTrue(emit_progress("mc", "restart", 1, 3, started_at=100.23, stream=buf))

        lines = buf.getvalue().splitlines()
        self.assertEqual(len(lines), 4)
        parsed = [json.loads(line.removeprefix("KS_PROGRESS ")) for line in lines]
        self.assertEqual([p["current"] for p in parsed], [1, 3, 5, 1])
        self.assertEqual(parsed[0]["label"], "step 1")
        self.assertGreater(parsed[0]["eta_s"], 0.0)
        self.assertEqual(parsed[2]["eta_s"], 0.0)

    def test_broken_stream_never_raises(self) -> None:
        class _Broken:
            def write(self, _text: str) -> int:
                raise OSError("broken pipe")

        self.assertFalse(emit_progress("mc", "boom", 1, 2, stream=_Broken()))


class ParallelForkTests(unittest.TestCase):
    def test_order_and_sequential_equivalence(self) -> None:
        def _work(item: tuple[int, float]) -> dict[str, object]:
            seed, delay = item
            time.sleep(delay)
            rng = random.Random(seed)
            return {"seed": seed, "draws": [rng.random() for _ in range(4)]}

        items = [(10, 0.06), (20, 0.01), (30, 0.04), (40, 0.0)]
        progress_seen: list[tuple[int, int]] = []
        par = run_parallel_readonly(items, _work, max_workers=4, timeout_s=10.0, on_progress=lambda d, n: progress_seen.append((d, n)))
        with patch.dict(os.environ, {"KAUSAL_DISABLE_FORK_POOL": "1"}):
            seq = run_parallel_readonly(items, _work, max_workers=4, timeout_s=10.0)
        self.assertEqual(par, seq)
        self.assertEqual([r["seed"] for r in par], [10, 20, 30, 40])
        self.assertEqual(sorted(progress_seen), [(1, 4), (2, 4), (3, 4), (4, 4)])

    def test_large_payload_and_single_item(self) -> None:
        blob = "k" * 100_000
        res = run_parallel_readonly([1, 2], lambda i: {"i": i, "blob": blob}, max_workers=2)
        self.assertEqual([r["i"] for r in res], [1, 2])
        self.assertEqual(len(res[0]["blob"]), 100_000)
        self.assertEqual(run_parallel_readonly([42], lambda x: x * 2), [84])
        self.assertEqual(run_parallel_readonly([], lambda x: x), [])

    def test_disable_fork_runs_in_parent_process(self) -> None:
        parent_pid = os.getpid()
        with patch.dict(os.environ, {"KAUSAL_DISABLE_FORK_POOL": "1"}):
            pids = run_parallel_readonly([1, 2, 3], lambda _: os.getpid(), max_workers=3)
        self.assertEqual(pids, [parent_pid, parent_pid, parent_pid])

    @unittest.skipUnless(hasattr(os, "fork"), "POSIX fork only")
    def test_timeout_kills_and_reaps_child(self) -> None:
        from killstata_econometrics_engine.parallel_fork import _should_use_fork
        if not _should_use_fork(2, 2):
            self.skipTest("fork disabled in multi-threaded/native-pool interpreter")
        with tempfile.TemporaryDirectory() as td:
            pid_file = Path(td) / "slow.pid"

            def _slow(idx: int) -> int:
                if idx == 1:
                    pid_file.write_text(str(os.getpid()), encoding="utf-8")
                    time.sleep(10.0)
                return idx

            with self.assertRaises(TimeoutError):
                run_parallel_readonly([0, 1], _slow, max_workers=2, timeout_s=0.25)

            if pid_file.exists():
                child_pid = int(pid_file.read_text(encoding="utf-8").strip())
                with self.assertRaises(ProcessLookupError):
                    os.kill(child_pid, 0)

    def test_disables_fork_across_posix_when_native_pool_loaded_or_os_threads_exist(self) -> None:
        from killstata_econometrics_engine import parallel_fork

        with patch.object(parallel_fork.sys, "platform", "linux"), \
                patch.dict(parallel_fork.sys.modules, {"numba": SimpleNamespace()}):
            self.assertFalse(parallel_fork._should_use_fork(4, 2))
        with patch.object(parallel_fork.sys, "platform", "linux"), \
                patch.object(parallel_fork.os, "listdir", return_value=["100", "101"]):
            self.assertTrue(parallel_fork._has_native_os_threads())
            self.assertFalse(parallel_fork._should_use_fork(4, 2))

    def test_invalid_arguments_and_worker_error(self) -> None:
        with self.assertRaises(ValueError):
            run_parallel_readonly([1, 2], lambda x: x, max_workers=0)
        with self.assertRaises(ValueError):
            run_parallel_readonly([1, 2], lambda x: x, max_workers=True)  # type: ignore[arg-type]
        with self.assertRaises(ValueError):
            run_parallel_readonly([1, 2], lambda x: x, timeout_s=0.0)
        with self.assertRaises(RuntimeError):
            run_parallel_readonly([1, 2], lambda x: 1 / (x - 2), max_workers=2)


class ComputeCacheTests(unittest.TestCase):
    def test_hit_miss_and_lru_eviction(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            cache = ComputeCache(td, max_entries=2, max_bytes=1024 * 1024)
            k1 = cache.make_key("assess_l2", "in1", "sc1", "env1")
            k2 = cache.make_key("assess_l2", "in2", "sc1", "env1")
            k3 = cache.make_key("assess_l2", "in3", "sc1", "env1")

            self.assertIsNone(cache.get(k1))
            self.assertTrue(cache.put(k1, {"n": 1}))
            self.assertTrue(cache.put(k2, {"n": 2}))
            # 读取 k1 刷新其热度，随后写入 k3 应淘汰 k2
            self.assertEqual(cache.get(k1), {"n": 1})
            self.assertTrue(cache.put(k3, {"n": 3}))
            self.assertEqual(cache.get(k1), {"n": 1})
            self.assertIsNone(cache.get(k2))
            self.assertEqual(cache.get(k3), {"n": 3})
            leftovers = [p.name for p in Path(td).iterdir() if p.name.startswith(".tmp.")]
            self.assertEqual(leftovers, [])

    def test_corrupt_json_and_symlink_auto_evicted(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            cache = ComputeCache(root / "cache")
            k_bad = cache.make_key("report_export", "a", "b", "c")
            bad_path = cache.entry_path(k_bad)
            bad_path.parent.mkdir(parents=True, exist_ok=True)
            bad_path.write_text("{corrupt json", encoding="utf-8")
            self.assertIsNone(cache.get(k_bad))
            self.assertFalse(bad_path.exists())

            if hasattr(os, "symlink"):
                secret = root / "secret.json"
                secret.write_text('{"v":1}', encoding="utf-8")
                k_sym = cache.make_key("report_export", "s", "b", "c")
                sym_path = cache.entry_path(k_sym)
                os.symlink(secret, sym_path)
                self.assertIsNone(cache.get(k_sym))
                self.assertFalse(sym_path.is_symlink())
                self.assertTrue(secret.exists())

    def test_rejects_illegal_keys(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            cache = ComputeCache(td)
            for bad in ("", "   ", "../escape", "/etc/passwd", "a/b", "a\\b", "bad\x00key", "a\nb"):
                with self.assertRaises(ValueError):
                    cache.get(bad)
                with self.assertRaises(ValueError):
                    cache.put(bad, {"x": 1})
            with self.assertRaises(ValueError):
                cache.make_key("bad op", "a", "b", "c")
            with self.assertRaises(ValueError):
                cache.make_key("op", "../a", "b", "c")


class ExploreRunnerAndWorkerTests(unittest.TestCase):
    def test_zero_state_residue_and_readonly_inputs(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            inputs = root / "inputs"
            outputs = root / "outputs"
            shadow = root / "shadow"
            inputs.mkdir()
            outputs.mkdir()
            shadow.mkdir()
            data_file = inputs / "raw.csv"
            data_file.write_text("x\n1\n2\n", encoding="utf-8")

            r1 = run_explore_script({
                "cwd": str(outputs),
                "inputs_dir": str(inputs),
                "parquet_shadow_dir": str(shadow),
                "code": (
                    "import os, sys\n"
                    "os.environ['KS_LEAK_PROBE'] = 'leaked'\n"
                    "sys.KS_ATTR_LEAK = 123\n"
                    "print(os.environ['PYTHONHASHSEED'], os.environ['KAUSAL_PARQUET_SHADOW_DIR'])\n"
                ),
            })
            self.assertTrue(r1["ok"], r1)
            self.assertTrue(r1["exploreOnly"])
            self.assertIn("0 ", r1["stdout"])
            self.assertNotIn("KS_LEAK_PROBE", os.environ)
            self.assertFalse(hasattr(sys, "KS_ATTR_LEAK"))

            r2 = run_explore_script({
                "cwd": str(outputs),
                "code": "import os, sys; print(os.environ.get('KS_LEAK_PROBE'), hasattr(sys, 'KS_ATTR_LEAK'))",
            })
            self.assertTrue(r2["ok"], r2)
            self.assertEqual(r2["stdout"].strip(), "None False")

            # 禁止写入 inputs/
            r_write = run_explore_script({
                "cwd": str(outputs),
                "inputs_dir": str(inputs),
                "code": "open('../inputs/raw.csv', 'w').write('hacked')",
            })
            self.assertFalse(r_write["ok"])
            self.assertEqual(r_write["error"]["code"], "PermissionError")
            self.assertEqual(data_file.read_text(encoding="utf-8"), "x\n1\n2\n")

            # 工作目录内普通 os.truncate 不被误伤
            scratch = outputs / "tmp.txt"
            scratch.write_text("hello", encoding="utf-8")
            r_trunc = run_explore_script({
                "cwd": str(outputs),
                "inputs_dir": str(inputs),
                "code": "import os; os.truncate('tmp.txt', 2)",
            })
            self.assertTrue(r_trunc["ok"], r_trunc)
            self.assertEqual(scratch.read_text(encoding="utf-8"), "he")

    def test_error_truncation_timeout_and_traversal(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            r_err = run_explore_script({"cwd": td, "code": "raise ValueError('bad spec')"})
            self.assertFalse(r_err["ok"])
            self.assertNotEqual(r_err["exitCode"], 0)
            self.assertEqual(r_err["error"]["code"], "ValueError")

            r_big = run_explore_script({"cwd": td, "code": f"print('A' * {MAX_OUTPUT_BYTES + 4096})"})
            self.assertTrue(r_big["ok"])
            self.assertTrue(r_big["stdoutTruncated"])
            self.assertLessEqual(len(r_big["stdout"].encode("utf-8")), MAX_OUTPUT_BYTES)

            r_to = run_explore_script({"cwd": td, "code": "import time; time.sleep(5)", "timeout_s": 0.25})
            self.assertFalse(r_to["ok"])
            self.assertTrue(r_to["timedOut"])

            with self.assertRaises(EngineError):
                run_explore_script({"cwd": f"{td}/../etc", "code": "print(1)"})

            with patch.dict(os.environ, {"KAUSAL_DISABLE_FORK_POOL": "1"}):
                r_fb = run_explore_script({"cwd": td, "code": "print('fallback_ok')"})
            self.assertTrue(r_fb["ok"], r_fb)
            self.assertFalse(r_fb["forked"])
            self.assertEqual(r_fb["stdout"].strip(), "fallback_ok")

    def test_readonly_worker_lazy_op_dispatch_and_roundtrip(self) -> None:
        expected = [
            ("plot_export_pdf", "plot_export", "export_plot_pdf"),
            ("live_manuscript_export", "live_manuscript", "export_live_manuscript"),
            ("live_manuscript_refresh", "live_manuscript", "refresh_live_manuscript"),
            ("stata_migrate_analyze", "stata_migrate", "analyze_stata_project"),
            ("stata_migrate_compare", "stata_migrate", "compare_stata_python"),
            ("pdf_replication_extract", "pdf_replication", "extract_pdf_tables"),
            ("pdf_replication_compare", "pdf_replication", "compare_replication_table"),
        ]
        for op, mod_name, fn_name in expected:
            fake_mod = SimpleNamespace(**{fn_name: lambda p, _op=op: {"op": _op, "echo": p.get("k")}})
            with patch.object(readonly_worker.importlib, "import_module", return_value=fake_mod) as spy:
                res = readonly_worker._dispatch(op, {"k": 7})
            spy.assert_called_once_with(f".{mod_name}", readonly_worker.__package__)
            self.assertEqual(res, {"op": op, "echo": 7})

        with tempfile.TemporaryDirectory() as td:
            proc = subprocess.Popen(
                [sys.executable, "-P", "-m", "killstata_econometrics_engine.readonly_worker"],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            try:
                assert proc.stdin is not None and proc.stdout is not None
                ready = json.loads(proc.stdout.readline())
                self.assertTrue(ready["ready"])
                proc.stdin.write(json.dumps({"id": "e1", "op": "explore_exec", "args": {"cwd": td, "code": "print(2+3)"}}) + "\n")
                proc.stdin.flush()
                resp = json.loads(proc.stdout.readline())
                self.assertTrue(resp["ok"], resp)
                self.assertEqual(resp["result"]["stdout"].strip(), "5")

                # 预热加载科学计算库后严禁 fork，且 UTF-8 中文 NDJSON 往返不乱码
                self.assertFalse(ready["fork"])
                proc.stdin.write(json.dumps({"id": "zh1", "op": "explore_exec", "args": {"cwd": td, "code": "print('计量引擎测试')"}}, ensure_ascii=False) + "\n")
                proc.stdin.flush()
                zh_resp = json.loads(proc.stdout.readline())
                self.assertTrue(zh_resp["ok"], zh_resp)
                self.assertEqual(zh_resp["result"]["stdout"].strip(), "计量引擎测试")
                self.assertFalse(zh_resp["result"]["forked"])
            finally:
                if proc.stdin:
                    proc.stdin.close()
                proc.wait(timeout=15)

    def test_explore_runner_skips_fork_when_multithreaded_or_unsafe_modules_loaded(self) -> None:
        import threading
        import warnings

        with tempfile.TemporaryDirectory() as td:
            # 1. 多线程下不调用 os.fork 且零 DeprecationWarning
            gate = threading.Event()
            t = threading.Thread(target=gate.wait, args=(5.0,), daemon=True)
            t.start()
            try:
                with warnings.catch_warnings(record=True) as caught:
                    warnings.simplefilter("always", DeprecationWarning)
                    res = run_explore_script({"cwd": td, "code": "print('mt_safe')"})
            finally:
                gate.set()
                t.join(timeout=2.0)
            self.assertTrue(res["ok"], res)
            self.assertFalse(res["forked"])
            self.assertEqual(res["stdout"].strip(), "mt_safe")
            fork_warns = [w for w in caught if "fork()" in str(w.message)]
            self.assertEqual(fork_warns, [])

            # 2. _UNSAFE_FORK_MODULES 存在时跳过 fork
            with patch.dict(sys.modules, {"numpy": SimpleNamespace()}):
                res2 = run_explore_script({"cwd": td, "code": "print('np_safe')"})
            self.assertTrue(res2["ok"], res2)
            self.assertFalse(res2["forked"])
            self.assertEqual(res2["stdout"].strip(), "np_safe")

            # 3. readonly_worker 在 fork 异常时关闭管道不泄漏 fd
            with patch.object(os, "fork", side_effect=OSError("fork denied")):
                with self.assertRaises(OSError):
                    readonly_worker._handle_with_fork({"id": "1", "op": "ping", "args": {}})

    def test_permute_inputs_parallel_deterministic(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            body = "id,y\n" + "\n".join(f"{i},{i * 10}" for i in range(40)) + "\n"
            par_files = [root / f"p{i}.csv" for i in range(3)]
            seq_files = [root / f"s{i}.csv" for i in range(3)]
            for f in (*par_files, *seq_files):
                f.write_text(body, encoding="utf-8")
            permute_inputs_parallel([(f, 100 + i) for i, f in enumerate(par_files)], max_workers=3)
            with patch.dict(os.environ, {"KAUSAL_DISABLE_FORK_POOL": "1"}):
                permute_inputs_parallel([(f, 100 + i) for i, f in enumerate(seq_files)], max_workers=3)
            for pf, sf in zip(par_files, seq_files):
                self.assertEqual(pf.read_text(encoding="utf-8"), sf.read_text(encoding="utf-8"))


if __name__ == "__main__":
    unittest.main()
