import unittest

import pandas as pd

from killstata_econometrics_engine.diagnosis import diagnose_dataframe


class DataReadinessCandidateNameTests(unittest.TestCase):
    def test_panel_key_name_heuristic_does_not_match_identifier_substrings(self):
        frame = pd.DataFrame({
            "省份": ["A", "A", "B", "B"],
            "地区": ["x", "x", "y", "y"],
            "省份_地区": ["A_x", "A_x", "B_y", "B_y"],
            "复合实体键": ["A_x", "A_x", "B_y", "B_y"],
            "year": [2020, 2021, 2020, 2021],
            "市场化水平": [1.1, 1.2, 2.1, 2.2],
            "did": [0, 1, 0, 1],
        })

        diagnosis = diagnose_dataframe(frame, dataset_id="ds_names", stage_id="stage_000")
        candidates = diagnosis.panel_candidates
        entity_names = {
            entity
            for candidate in candidates
            for entity in candidate.entity_vars
        }

        self.assertIn("地区", entity_names)
        self.assertIn("省份", entity_names)
        self.assertIn("省份_地区", entity_names)
        self.assertIn("复合实体键", entity_names)
        self.assertNotIn("市场化水平", entity_names)
        self.assertNotIn("did", entity_names)
        serialized_candidates = diagnosis.model_dump(mode="json", by_alias=True)["panel_candidates"]
        self.assertIn("entityVars", serialized_candidates[0])
        self.assertIn("timeVar", serialized_candidates[0])


if __name__ == "__main__":
    unittest.main()
