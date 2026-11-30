"""同一个脚本重跑必须得到逐字节相同的结果文件。

实测根因：Python 哈希随机化会让 pyfixest 的聚类标准误等计算的求和顺序变化，结果末位（约 1e-16）不同，
复现时就“与交付的不一致”。Gateway 在沙箱环境里固定 PYTHONHASHSEED=0；这里用真实 pyfixest + save_result 守住这一点，
库升级后行为变了会在这里暴露。"""
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = """
import hashlib, warnings; warnings.filterwarnings("ignore")
import numpy as np, pandas as pd, pyfixest as pf
from killstata_econometrics_engine.research import save_result
r = np.random.default_rng(3); n, t = 150, 8
df = pd.DataFrame({"firm": np.repeat(np.arange(n), t), "year": np.tile(np.arange(2010, 2010 + t), n)})
df["x"] = r.normal(size=len(df)); df["z"] = r.normal(size=len(df)); df["y"] = 0.4 * df.x + r.normal(size=len(df))
m = pf.feols("y ~ x + z | firm + year", data=df, vcov={"CRV1": "firm"})
save_result(m, "r.json", data=df, label="t")
print(hashlib.sha256(open("r.json", "rb").read()).hexdigest())
"""


class ResultDeterminism(unittest.TestCase):
    def run_once(self, d: str, seed: str | None) -> str:
        env = {k: v for k, v in os.environ.items() if k != "PYTHONHASHSEED"}
        env["PYTHONPATH"] = str(Path(__file__).resolve().parents[1] / "src")
        if seed is not None:
            env["PYTHONHASHSEED"] = seed
        return subprocess.run([sys.executable, "-c", SCRIPT], cwd=d, env=env, capture_output=True, text=True, check=True).stdout.strip()

    def test_fixed_hash_seed_gives_identical_bytes(self):
        with tempfile.TemporaryDirectory() as d:
            hashes = {self.run_once(d, "0") for _ in range(8)}
        self.assertEqual(len(hashes), 1, f"固定 PYTHONHASHSEED=0 后同一脚本仍得到 {len(hashes)} 种结果")


if __name__ == "__main__":
    unittest.main()
