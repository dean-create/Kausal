"""S3 基准复现：gf.xlsx × test_datasets.xlsx，DIF ~ GF，地区与年份双向固定效应，地区聚类。
这是数值实现的复现，不证明研究识别成立。"""
import hashlib
import unittest
import warnings
from pathlib import Path

import pandas as pd

DATA = Path(__file__).parent / "data"
KEYS = ["省份", "地区", "年份"]
# 输入文件哈希：数据被改动时测试必须失败，而不是悄悄换口径。
SHA256_PREFIX = {"gf.xlsx": "1267c12c512cdf0d", "test_datasets.xlsx": "a001c91e746b69d3"}


def load_panel() -> pd.DataFrame:
    gf = pd.read_excel(DATA / "gf.xlsx")
    dif = pd.read_excel(DATA / "test_datasets.xlsx")
    # 严格一对一：键重复或两侧不一致都会抛错，不静默去重。
    panel = gf.merge(dif, on=KEYS, how="inner", validate="one_to_one")
    panel = panel.rename(columns={"数字普惠金融指数": "DIF", "绿色金融指数": "GF"})
    panel["unit"] = panel["省份"].astype(str) + "|" + panel["地区"].astype(str)
    return panel


class BaselineTwfeTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        warnings.filterwarnings("ignore")
        cls.panel = load_panel()

    def test_input_files_unchanged(self):
        for name, prefix in SHA256_PREFIX.items():
            digest = hashlib.sha256((DATA / name).read_bytes()).hexdigest()
            self.assertTrue(digest.startswith(prefix), f"{name} 内容已变化")

    def test_duplicate_key_is_rejected_not_deduplicated(self):
        gf = pd.read_excel(DATA / "gf.xlsx")
        dif = pd.read_excel(DATA / "test_datasets.xlsx")
        dup = pd.concat([gf, gf.iloc[[0]]], ignore_index=True)
        with self.assertRaises(pd.errors.MergeError):
            dup.merge(dif, on=KEYS, how="inner", validate="one_to_one")

    def test_sample_counts(self):
        p = self.panel
        self.assertEqual(len(p), 9545)
        self.assertEqual(p["unit"].nunique(), 415)
        self.assertEqual(p["年份"].nunique(), 23)
        self.assertFalse(p.duplicated(["unit", "年份"]).any())

    def test_exclusions_are_explicit(self):
        # 数字普惠金融表有 138 行“其他”未匹配；必须显式排除，而不是被静默丢掉。
        gf = pd.read_excel(DATA / "gf.xlsx")
        dif = pd.read_excel(DATA / "test_datasets.xlsx")
        self.assertEqual(len(gf), 9545)
        unmatched = dif.merge(gf[KEYS], on=KEYS, how="left", indicator=True)
        unmatched = unmatched[unmatched["_merge"] == "left_only"]
        self.assertEqual(len(unmatched), 138)
        self.assertEqual(set(unmatched["地区"]), {"其他"})

    def test_pyfixest_main_specification(self):
        import pyfixest as pf

        m = pf.feols("DIF ~ GF | unit + 年份", self.panel, vcov={"CRV1": "unit"})
        t = m.tidy().loc["GF"]
        self.assertEqual(m._N, 9545)
        self.assertAlmostEqual(float(t["Estimate"]), 752.907379, places=5)
        # pyfixest 的 CRV1 标准误；不同的小样本修正会给出不同数值，见 PROGRESS.md S3。
        self.assertAlmostEqual(float(t["Std. Error"]), 24.917907, places=4)

    def test_linearmodels_independent_crosscheck(self):
        from linearmodels.panel import PanelOLS

        d = self.panel.copy()
        d["year"] = d["年份"].astype(int)
        d = d.set_index(["unit", "year"])
        res = PanelOLS(d["DIF"], d[["GF"]], entity_effects=True, time_effects=True).fit(
            cov_type="clustered", cluster_entity=True
        )
        self.assertEqual(int(res.nobs), 9545)
        self.assertAlmostEqual(float(res.params["GF"]), 752.907379, places=5)


if __name__ == "__main__":
    unittest.main()
