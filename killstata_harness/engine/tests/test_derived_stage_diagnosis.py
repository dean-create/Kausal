import sys
import tempfile
import unittest
from pathlib import Path

import pandas as pd

ENGINE_ROOT = Path(__file__).resolve().parents[1]
PYTHON_ROOT = ENGINE_ROOT / "python"
if str(PYTHON_ROOT) not in sys.path:
    sys.path.insert(0, str(PYTHON_ROOT))

from data_import.runner import execute as execute_data_import  # noqa: E402
from mcda.runner import build_result as build_composite_result  # noqa: E402
from preprocess.runner import execute as execute_preprocess  # noqa: E402
from killstata_econometrics_engine.diagnosis import content_fingerprint  # noqa: E402


class DerivedStageDiagnosisTests(unittest.TestCase):
    def assert_diagnosis(self, report, frame, dataset_id, stage_id):
        self.assertIsInstance(report, dict)
        self.assertEqual(report["dataset_id"], dataset_id)
        self.assertEqual(report["stage_id"], stage_id)
        self.assertEqual(report["data_fingerprint"], content_fingerprint(frame))
        self.assertTrue(report["column_facts"])

    def test_mutating_preprocess_returns_diagnosis_for_the_child_stage(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / "source.csv"
            output = root / "child.parquet"
            frame = pd.DataFrame({
                "entity": ["a", "a", "b", "b"],
                "year": [2020, 2021, 2020, 2021],
                "x": [1, 2, 3, 4],
            })
            frame.to_csv(source, index=False)

            result = execute_preprocess({
                "datasetId": "dataset_preprocess",
                "stageId": "stage_000",
                "targetStageId": "stage_001",
                "method": "combine_columns",
                "dataPath": str(source),
                "outputPath": str(output),
                "columns": ["entity", "year"],
                "options": {"output_column": "entity_year", "separator": "_"},
            })

            diagnosed = pd.read_parquet(output)
            self.assert_diagnosis(result.get("diagnosis"), diagnosed, "dataset_preprocess", "stage_001")

    def test_rollback_returns_diagnosis_bound_to_the_new_stage_not_the_source(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / "source.csv"
            output = root / "rollback.parquet"
            frame = pd.DataFrame({"id": ["a", "b", "c"], "y": [1.0, 2.5, 4.0]})
            frame.to_csv(source, index=False)

            result = execute_data_import({
                "action": "rollback",
                "dataPath": str(source),
                "outputPath": str(output),
                "outputDir": str(root / "rollback"),
                "datasetId": "dataset_rollback",
                "stageId": "stage_002",
            })

            diagnosed = pd.read_parquet(output)
            self.assert_diagnosis(result.get("diagnosis"), diagnosed, "dataset_rollback", "stage_002")

    def test_composite_evaluation_returns_diagnosis_for_its_scored_stage(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / "source.csv"
            output = root / "mcda"
            frame = pd.DataFrame({
                "id": ["a", "b", "c", "d"],
                "benefit": [1.0, 2.0, 4.0, 7.0],
                "cost": [7.0, 5.0, 3.0, 1.0],
            })
            frame.to_csv(source, index=False)

            result = build_composite_result({
                "method": "topsis",
                "dataPath": str(source),
                "expectedDataFingerprint": content_fingerprint(frame),
                "outputDir": str(output),
                "datasetId": "dataset_mcda",
                "stageId": "stage_000",
                "targetStageId": "stage_001",
                "idColumns": ["id"],
                "indicators": [
                    {"column": "benefit", "direction": "benefit"},
                    {"column": "cost", "direction": "cost"},
                ],
                "scope": "global",
                "weightSource": "equal",
            })

            diagnosed = pd.read_parquet(result["scoresPath"])
            self.assert_diagnosis(result.get("diagnosis"), diagnosed, "dataset_mcda", "stage_001")


if __name__ == "__main__":
    unittest.main()
