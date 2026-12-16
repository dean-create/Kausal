"""方法卡与配置、标准数据集的一致性：
1. config/method-requirements.json 里每种方法的必做/建议诊断，都要出现在某张方法卡里（反引号里的名字）。
2. 方法卡里写的参考数字，必须等于“推荐的库在标准数据集上现算的结果”（卡片数字漂移了测试就失败）。
"""
import json
import unittest
import warnings
import os
from pathlib import Path

warnings.filterwarnings("ignore")
import pandas as pd

ROOT = Path(__file__).resolve().parents[2]
FIX = Path(__file__).resolve().parent / "fixtures"
REQ = json.loads((ROOT / "config" / "method-requirements.json").read_text(encoding="utf-8"))["kinds"]
CARDS = {p.parent.name: p.read_text(encoding="utf-8") for p in Path(os.environ.get("KILLSTATA_SKILLS_DIR") or ROOT / "skills").glob("*/SKILL.md") if "## 方法卡" in p.read_text(encoding="utf-8")}


def card_text(*names):
    return "\n".join(CARDS[n] for n in names)


class T(unittest.TestCase):
    def test_every_required_and_recommended_diagnostic_is_on_a_card(self):
        everything = "\n".join(CARDS.values())
        missing = [f"{k}:{d}" for k, v in REQ.items() for d in v["required"] + v["recommended"] if f"`{d}`" not in everything]
        self.assertEqual(missing, [])

    def test_every_kind_with_required_diagnostics_is_named_on_a_card(self):
        everything = "\n".join(CARDS.values())
        self.assertEqual([k for k, v in REQ.items() if v["required"] and k not in everything], [])

    def test_iv_card_numbers_match_linearmodels_on_card1995(self):
        from linearmodels.iv import IV2SLS
        d = pd.read_csv(FIX / "card1995.csv").dropna(subset=["lwage", "educ", "exper", "expersq", "black", "south", "smsa", "nearc4"])
        m = IV2SLS(d["lwage"], d[["exper", "expersq", "black", "south", "smsa"]].assign(const=1.0), d["educ"], d[["nearc4"]]).fit(cov_type="robust")
        t = card_text("iv")
        self.assertIn(f"{m.params['educ']:.6f}", t); self.assertIn(f"{m.std_errors['educ']:.6f}", t); self.assertIn(str(int(m.nobs)), t)
        self.assertIn(f"{m.first_stage.diagnostics.loc['educ', 'f.stat']:.5f}", t)

    def test_rdd_card_numbers_match_rdrobust_on_senate(self):
        import rdrobust
        s = pd.read_csv(FIX / "rdrobust_senate.csv").dropna(subset=["vote", "margin"])
        r = rdrobust.rdrobust(s["vote"], s["margin"], c=0.0); t = card_text("rdd")
        self.assertIn(f"{float(r.coef.loc['Conventional'].iloc[0]):.4f}", t); self.assertIn(f"{float(r.bws.loc['h'].iloc[0]):.4f}", t)
        self.assertIn(str(int(r.N_h[0])), t); self.assertIn(str(int(r.N_h[1])), t)

    def test_cards_do_not_promise_unavailable_tools(self):
        """卡里明确写了没装的库；如果某天装上了，这条提醒要更新卡。"""
        import importlib.util
        self.assertIn("wild_cluster_bootstrap", CARDS.get("panel-fe", ""))
        self.assertIn("callaway_santanna", CARDS.get("did", ""))
        self.assertIsNotNone(importlib.util.find_spec("statspai"))
        for lib, needle in (("wildboottest", "不依赖外部 `wildboottest` 包"), ("rddensity", "不依赖外部 `rddensity` 包")):
            if importlib.util.find_spec(lib) is None:
                self.assertIn(needle, "\n".join(CARDS.values()), lib)
            else:
                self.fail(f"{lib} 已经装上了：更新方法卡里“不可用/没装”的说法")


if __name__ == "__main__":
    unittest.main()
