"""credibility_checks statspai-calls AST 子命令单元测试（A4）。"""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

from killstata_econometrics_engine.credibility_checks import scan_statspai_calls


def _scan(tmp_path: Path, code: str) -> dict:
    p = tmp_path / "analysis.py"
    p.write_text(code, encoding="utf-8")
    return scan_statspai_calls([p])


def test_alias_import_and_direct_call(tmp_path: Path) -> None:
    res = _scan(
        tmp_path,
        "import statspai as sp\n"
        "gt = sp.callaway_santanna(df, y='y', t='t', i='i', g='g')\n"
        "agg = sp.aggte(gt, type='simple')\n",
    )
    assert [c["name"] for c in res["calls"]] == ["callaway_santanna", "aggte"]
    assert res["dynamic"] == []


def test_from_import_with_alias(tmp_path: Path) -> None:
    res = _scan(
        tmp_path,
        "from statspai import aggte as ag\n"
        "from statspai.did import sun_abraham\n"
        "ag(gt)\n"
        "sun_abraham(df)\n",
    )
    assert [c["name"] for c in res["calls"]] == ["aggte", "sun_abraham"]
    assert res["dynamic"] == []


def test_submodule_import_alias(tmp_path: Path) -> None:
    res = _scan(
        tmp_path,
        "import statspai.did as d\n"
        "d.did_imputation(df)\n",
    )
    assert [c["name"] for c in res["calls"]] == ["did_imputation"]
    assert res["dynamic"] == []


def test_getattr_flagged_as_dynamic(tmp_path: Path) -> None:
    res = _scan(
        tmp_path,
        "import statspai as sp\n"
        "fn = getattr(sp, 'experimental_fn')\n",
    )
    assert len(res["dynamic"]) >= 1
    assert any("getattr" in d["reason"] for d in res["dynamic"])


def test_importlib_and_dunder_import_flagged_as_dynamic(tmp_path: Path) -> None:
    res1 = _scan(
        tmp_path,
        "import importlib\n"
        "m = importlib.import_module('statspai')\n",
    )
    assert len(res1["dynamic"]) == 1
    assert "import_module" in res1["dynamic"][0]["reason"]

    res2 = _scan(
        tmp_path,
        "m = __import__('statspai.did')\n",
    )
    assert len(res2["dynamic"]) == 1
    assert "__import__" in res2["dynamic"][0]["reason"]


def test_assign_and_pass_module_flagged_as_dynamic(tmp_path: Path) -> None:
    res = _scan(
        tmp_path,
        "import statspai as sp\n"
        "alias = sp\n"
        "helper(sp)\n",
    )
    assert len(res["dynamic"]) >= 2


def test_script_without_statspai_returns_empty(tmp_path: Path) -> None:
    res = _scan(
        tmp_path,
        "import pandas as pd\n"
        "import pyfixest as pf\n"
        "fit = pf.feols('y ~ x | id + year', data=pd.DataFrame())\n",
    )
    assert res == {"calls": [], "dynamic": []}


def test_cli_subcommand_statspai_calls(tmp_path: Path) -> None:
    entry = tmp_path / "run.py"
    entry.write_text("import statspai as sp\nsp.honest_did(res)\n", encoding="utf-8")
    proc = subprocess.run(
        [sys.executable, "-m", "killstata_econometrics_engine.credibility_checks", "statspai-calls", "--entrypoint", str(entry)],
        capture_output=True,
        text=True,
        timeout=15,
    )
    assert proc.returncode == 0, proc.stderr
    parsed = json.loads(proc.stdout)
    assert [c["name"] for c in parsed["calls"]] == ["honest_did"]
    assert parsed["dynamic"] == []


def test_adversarial_bypasses_all_flagged_as_dynamic(tmp_path: Path) -> None:
    # 1. from statspai import did; did.callaway_santanna(df) 正常子模块调用
    r_sub = _scan(tmp_path, "from statspai import did\ndid.callaway_santanna(df)\n")
    assert [c["name"] for c in r_sub["calls"]] == ["callaway_santanna"]
    assert r_sub["dynamic"] == []

    # 2. exec / eval / compile 动态执行
    for code in (
        'exec("import statspai as sp; sp.synthetic_did(df)")\n',
        'eval("__import__(\'statspai\')")\n',
        'compile("import statspai", "<x>", "exec")\n',
        'import builtins\nbuiltins.exec("import statspai")\n',
        'import builtins\nbuiltins.__import__("statspai")\n',
        'from builtins import __import__ as imp\nsp = imp("statspai")\nsp.threshold(df)\n',
        'from builtins import exec as run_it\nrun_it("import statspai as sp; sp.threshold(df)")\n',
        '__import__("builtins").__import__("statspai")\n',
        'sp = __builtins__["__import__"]("statspai")\nsp.threshold(df)\n',
        'm = "stats" + "pai"\n__import__(m)\n',
        '__import__("importlib").import_module("statspai")\n',
    ):
        r = _scan(tmp_path, code)
        assert len(r["dynamic"]) >= 1, f"未拦截动态绕过：{code!r}"

    # 3. fn_aliases 赋值/传参、容器、__dict__ 逃逸
    for code in (
        "from statspai import synthetic_did\nf = synthetic_did\nf(df)\n",
        "from statspai import synthetic_did\n(lambda fn: fn(df))(synthetic_did)\n",
        "import statspai as sp\nfns = [sp.synthetic_did]\nfns[0](df)\n",
        'import statspai as sp\nsp.__dict__["synthetic_did"](df)\n',
    ):
        r = _scan(tmp_path, code)
        assert len(r["dynamic"]) >= 1, f"未拦截符号逃逸：{code!r}"

    # 4. sys.modules、getattr(builtins/importlib)、__dict__ 与元导入别名逃逸
    for code in (
        'import sys\nsp = sys.modules["statspai"]\n',
        'import sys as s\nsp = s.modules.get("statspai")\n',
        'from sys import modules\nsp = modules["statspai"]\n',
        'from sys import modules as mods\nsp = mods.get("statspai")\n',
        'import builtins\nimp = getattr(builtins, "__import__")\n',
        'import importlib as il\nim = getattr(il, "import_module")\n',
        'import builtins\nbuiltins.__dict__["__import__"]("statspai")\n',
        'import importlib\nimportlib.__dict__["import_module"]("statspai")\n',
        'import importlib\nim = importlib.import_module\nim("statspai")\n',
        'import builtins as b\nref = b\n',
        'from builtins import __import__ as my_imp\nf = my_imp\n',
    ):
        r = _scan(tmp_path, code)
        assert len(r["dynamic"]) >= 1, f"未拦截硬化绕过：{code!r}"


def test_readonly_probes_and_param_shadowing_not_flagged(tmp_path: Path) -> None:
    res = _scan(
        tmp_path,
        "import statspai as sp\n"
        "ok1 = hasattr(sp, 'aggte')\n"
        "ok2 = isinstance(obj, sp.CausalResult)\n"
        "ok3 = issubclass(cls, (sp.CausalResult, sp.EconometricResults))\n"
        "def helper(sp):\n"
        "    return sp + 1\n"
        "fn = lambda sp: sp * 2\n"
        "res = sp.aggte(gt, type='simple')\n",
    )
    assert [c["name"] for c in res["calls"]] == ["aggte"]
    assert res["dynamic"] == []


def test_getattr_version_metadata_allowed_but_member_still_blocked(tmp_path: Path) -> None:
    ok = _scan(
        tmp_path,
        "import statspai as sp\n"
        'ver = getattr(sp, "__version__", None)\n'
        'name = sp.__name__\n'
        "res = sp.xtabond(df, y='y', x=['x'], id='i', time='t')\n",
    )
    assert [c["name"] for c in ok["calls"]] == ["xtabond"]
    assert ok["dynamic"] == []

    blocked = _scan(
        tmp_path,
        "import statspai as sp\n"
        'fn = getattr(sp, "xtabond")\n'
        "fn(df)\n",
    )
    assert len(blocked["dynamic"]) >= 1
