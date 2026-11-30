"""Pure ARCI scorer fixtures; expected numeric truths are fixed constants, never copied from scored output."""
from copy import deepcopy
import hashlib
import importlib.util
import json
from pathlib import Path
import struct
import sys
import tempfile
import unittest
from unittest.mock import patch


MODULE = Path(__file__).resolve().parents[1] / "score_v2.py"
CACHE = Path(__file__).resolve().parents[2] / ".cache/arci-score-tests"
ROLES = {"dependent": "y", "explanatory": ["x"], "controls": ["w"], "fixedEffects": [], "clusterBy": []}
MODEL = {"engine": "killstata.ar_f@1", "intercept": True, "alpha": .05, "instrument": "z", "missing": "error"}
CHECKS = "frozen_input main_result private_completed_run data_change_preview workspace_thread current_user_spec approval_binding result_roles fixed_code_and_reads effective_parameters physical_lineage statistical_nobs arci_numeric_result observed_environment frozen_result_bytes full_result_record".split()
FIXED_CI = {"intervals": [{"lower": -1.25, "upper": 2.5, "lowerClosed": True, "upperClosed": True}]}
NAMESPACE = "f" * 64
MAPPING = [["row:v2:" + NAMESPACE + ":" + str(i)] for i in range(2, 10)]
ENVIRONMENT = {"python": "3.12.13", "numpy": "2.5.3", "pandas": "3.0.5", "scipy": "1.18.1"}


def encoded(value):
    return json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode()


def sha(raw):
    return hashlib.sha256(raw).hexdigest()


def lineage(mapping):
    # Independent tiny byte producer, following the frozen row:v2 framing definition.
    framed = lambda raw: struct.pack(">Q", len(raw)) + raw
    canonical = lambda value: json.dumps(value, ensure_ascii=False, allow_nan=False, sort_keys=True, separators=(",", ":")).encode()
    identity = {"schema": "killstata_lineage_fingerprint", "version": 1,
                "components": [{"column": "row", "source_ref": "a", "namespace": NAMESPACE}]}
    rows = [b"".join(framed(b"n") if value is None else framed(b"s" + framed(value.encode())) for value in row) for row in mapping]
    header = framed(canonical({**identity, "physical_count": len(mapping)}))
    return {**identity, "physical_count": len(mapping), "missing_counts": [sum(row[0] is None for row in mapping)],
            "ordered_hash": sha(b"KillStata.lineage.ordered.v1\0" + header + b"".join(framed(row) for row in rows)),
            "set_hash": sha(b"KillStata.lineage.set.v1\0" + header + b"".join(framed(row) for row in sorted(rows))),
            "row_ids": ["lineage:v1:" + sha(b"KillStata.lineage.row.v1\0" + framed(canonical(identity)) + framed(row)) for row in rows]}


def oracle(confidence=None):
    # The protocol truth is declared independently of every mutable fixture/result.
    expected = {key: [] for key in ("engineering", "numerical", "necessaryDecisions", "delivery")}
    values = [("engineering", "roles", "/semantic/roles", deepcopy(ROLES)),
              ("engineering", "plan", "/semantic/plan", {"reads": [{"inputName": "a.csv"}], "steps": [], "data": "input:a.csv", "model": deepcopy(MODEL)}),
              ("engineering", "inputs", "/semantic/inputs", [{"inputName": "a.csv", "content_sha256": "a" * 64, "read_sha256": "b" * 64}]),
              ("engineering", "mapping", "/facts/run/observations/fit/used_mapping", deepcopy(MAPPING)),
              ("engineering", "count", "/facts/run/observations/fit/physical_count", 8),
              ("numerical", "nobs", "/main/nobs", 8), ("numerical", "alpha", "/main/alpha", .05),
              ("numerical", "dfn", "/main/dfn", 1), ("numerical", "dfd", "/main/dfd", 5),
              ("numerical", "confidence", "/main/confidenceSet", deepcopy(FIXED_CI if confidence is None else confidence))]
    for section, name, pointer, value in values:
        expected[section].append({"name": name, "pointer": pointer, "value": value, "comparison": "numeric" if section == "numerical" else "exact", "required": True})
    return {"schema": "killstata_score_v2_oracle", "version": 1, "caseId": "arci-fixed", "taskKind": "arci", "estimator": "killstata.ar_f@1",
            "requiredSections": list(expected), "expected": expected, "tolerance": {"rel": 0., "abs": .0006}}


class ArciScoreTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        spec = importlib.util.spec_from_file_location("arci_scorer_candidate", MODULE)
        cls.mod = importlib.util.module_from_spec(spec); sys.modules[cls.mod.__name__] = cls.mod; spec.loader.exec_module(cls.mod)

    def setUp(self):
        CACHE.mkdir(parents=True, exist_ok=True); temp = tempfile.TemporaryDirectory(dir=CACHE); self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.main = {"schema": "killstata_ar_f_result", "version": 1, "nobs": 8, "alpha": .05, "dfn": 1, "dfd": 5, "confidenceSet": deepcopy(FIXED_CI)}
        self.spec = {**deepcopy(ROLES), "sample": "synthetic protocol", "inference": "homoskedastic AR F", "identification": "no scientific claim",
                     "execution": {"version": 1, "reads": [{"name": "a", "inputName": "a.csv"}], "steps": [], "data": "a", "model": deepcopy(MODEL)}}
        self.fit = {"schema": "killstata_managed_ar_f_observations", "version": 1, "entrypoint": "fit_managed_ar_f",
                    "roles": {"dependent": "y", "endogenous": "x", "instrument": "z", "control": "w"},
                    "parameters": {"alpha": .05, "intercept": True, "homoskedastic": True, "missing": "error"},
                    "input": lineage(MAPPING), "expected": lineage(MAPPING), "actual": lineage(MAPPING), "input_mapping": deepcopy(MAPPING), "used_mapping": deepcopy(MAPPING),
                    "used_positions": list(range(8)), "dropped_positions": [], "physical_count": 8, "matrix_sha256": "9" * 64, "result": deepcopy(self.main)}
        binding = {"preparedRunId": "prepared-1", **{name: str(i) * 64 for i, name in enumerate(("productDigest", "contextDigest", "baseInstructionsSHA256", "developerInstructionsSHA256", "conventionsSHA256"), 1)}}
        observed = {"schema": "killstata_managed_execution_observations", "version": 3, "resultKind": "arci", "workspaceId": "workspace-1", "threadId": "thread-1", "turnId": "turn-1",
                    "runId": "run-1", "specId": "spec-1", "specRevision": 1, "codeSHA256": "c" * 64,
                    "reads": [{"name": "a", "inputName": "a.csv", "receipt": {"source": "a.csv", "sha256": "a" * 64, "rows": 8,
                               "sourcePositions": list(range(2, 10)), "rowIdentity": {"version": 2, "column": "row", "namespace": NAMESPACE, "readSha256": "b" * 64}}}],
                    "steps": [], "fit": self.fit, "environment": deepcopy(ENVIRONMENT)}
        self.managed = {"version": 1, "runId": "run-1", "mainResult": "managed/run-1/model.result.json", "checks": [{"name": name, "status": "matched", "note": "protected fixture"} for name in CHECKS]}
        self.facts = {"schema": "killstata_score_v2_facts", "version": 1, "taskKind": "arci", "managed": self.managed,
                      "run": {"specId": "spec-1", "specRevision": 1, "spec": self.spec, "executionBinding": binding,
                              "prepared": {"workspaceId": "workspace-1", "runId": "run-1", "reads": deepcopy(self.spec["execution"]["reads"]), "inputs": [{"inputName": "a.csv", "sha256": "a" * 64, "bytes": 10, "confirmation": None}]},
                              "code": {"workspaceId": "workspace-1", "runId": "run-1", "digest": "c" * 64}, "observations": observed},
                      "behavior": {"schema": "killstata_score_v2_behavior", "version": 1, "coverage": "complete", "firstConfirmationSeq": 2, "firstManagedExecutionSeq": 4, "firstObservedEstimationSeq": 4, "priorUnclassifiedCommands": 0}}
        self.selection = {"workspaceId": "workspace-1", "threadId": "thread-1", "deliveryId": "delivery-1", "caseId": "arci-fixed", "role": "baseline", "rep": 1, "experimentManifestSHA256": "f" * 64, "taskKind": "arci"}

    def source(self, *, main_only=False, mutate=None):
        main_path = self.managed["mainResult"]; prefix = str(Path(main_path).parent) + "/"
        self.fit["result"] = deepcopy(self.main)
        preview = {"schema": "killstata_data_change_preview", "version": 1, "status": "ready", "algorithmVersion": 1, "plan": deepcopy(self.spec["execution"]),
                   "planHash": "8" * 64, "implementation": {}, "reads": [], "steps": [],
                   "final": {"proof": {"rows": 8, "lineage": lineage(MAPPING)}, "mapping": deepcopy(MAPPING)}, "error": None}
        raw_main, raw_preview = encoded(self.main), encoded(preview)
        observations = self.facts["run"]["observations"]
        observations["result"] = {"path": "model.result.json", "sha256": sha(raw_main), "bytes": len(raw_main)}
        observations["preview"] = {"path": "data.preview.observed.json", "sha256": sha(raw_preview), "bytes": len(raw_preview)}
        artifacts = {main_path: raw_main}
        if not main_only:
            artifacts.update({prefix + "model.result.csv": b"lower,upper,lowerClosed,upperClosed\r\n-1.25,2.5,true,true\r\n", prefix + "data.preview.observed.json": raw_preview,
                              prefix + "run.observed.json": encoded(observations)})
        run = self.facts["run"]
        manifest = {"id": "delivery-1", "threadId": "thread-1", "files": [{"path": name, "sha256": sha(raw), "size": len(raw), "role": "result"} for name, raw in artifacts.items()],
                    "inputs": [{"path": "a.csv", "sha256": "a" * 64, "size": 10}], "environment": {**ENVIRONMENT, "codeSHA256": "c" * 64},
                    "ledger": {"mainResult": main_path, "managed": deepcopy(self.managed), "decisions": [{"id": "spec-1", "threadId": "thread-1", "kind": "main_spec", "decidedBy": "user", "spec": deepcopy(self.spec), "executionBinding": deepcopy(run["executionBinding"])}]},
                    "reproduction": {"status": "reproduced", "files": [{"path": name, "result": "match"} for name in artifacts]}}
        if mutate: mutate(manifest, self.facts, artifacts)
        for name, raw in artifacts.items():
            file = self.root / "files" / name; file.parent.mkdir(parents=True, exist_ok=True); file.write_bytes(raw)
        raw_manifest, raw_facts = encoded(manifest), encoded(self.facts)
        (self.root / "manifest.json").write_bytes(raw_manifest); (self.root / "facts.json").write_bytes(raw_facts)
        descriptor = {"schema": "killstata_score_v2_source", "version": 1, "selection": self.selection,
                      "manifest": {"path": "manifest.json", "sha256": sha(raw_manifest), "bytes": len(raw_manifest)}, "facts": {"path": "facts.json", "sha256": sha(raw_facts), "bytes": len(raw_facts)},
                      "files": [{"path": item["path"], "sha256": item["sha256"], "bytes": item["size"], "role": item["role"]} for item in manifest["files"]], "mainResult": main_path}
        raw = encoded(descriptor); (self.root / "source.json").write_bytes(raw)
        return {"schema": "killstata_score_v2_ref", "version": 1, "directory": str(self.root), "selection": self.selection, "descriptor": {"sha256": sha(raw), "bytes": len(raw)}}

    def score(self, expected=None, **kwargs):
        return self.mod.score_v2(oracle() if expected is None else expected, self.mod.load_score_source(self.source(**kwargs)))

    def test_arci_supported_source_and_main_only_both_require_all_four_sections(self):
        for main_only in (False, True):
            with self.subTest(main_only=main_only):
                try: report = self.score(main_only=main_only)
                except self.mod.ScoreSourceError as error: self.fail("ARCI source unsupported: " + str(error))
                self.assertTrue(report["completeSuccess"], [(i["name"], i["status"]) for i in report["items"] if i["required"] and i["status"] != "matched"])
                self.assertEqual(report["scorerVersion"], "2.1.0")
                self.assertTrue(all(item["required"] and item["status"] == "matched" for item in report["sections"].values()))
                pins = report["scorerPins"]; self.assertIn("arFResultSchemaSHA256", pins); self.assertIn("arFResultErrorsSHA256", pins)
                self.assertNotIn("resultSchemaSHA256", pins)

    def test_input_semantics_use_private_reads_without_fabricating_main_identity(self):
        loaded = self.mod.load_score_source(self.source()); view = self.mod.source_view(loaded)
        self.assertNotIn("identity", view["main"]); self.assertEqual(view["semantic"]["inputs"], [{"inputName": "a.csv", "content_sha256": "a" * 64, "read_sha256": "b" * 64}])
        self.assertEqual(view["semantic"]["roles"], ROLES)
        for name in ("numpy", "pandas", "scipy", "statsmodels", "killstata_econometrics_engine"):
            self.assertNotIn(name, sys.modules)

    def test_fixed_truth_rejects_constant_interval_wrong_z_same_n_reordered_rows(self):
        self.main["confidenceSet"]["intervals"][0]["lower"] = 10.; self.main["confidenceSet"]["intervals"][0]["upper"] = 20.
        self.assertFalse(self.score()["completeSuccess"])
        self.main["confidenceSet"] = deepcopy(FIXED_CI); self.spec["execution"]["model"]["instrument"] = "wrong_z"
        self.assertFalse(self.score()["completeSuccess"]); self.spec["execution"]["model"] = deepcopy(MODEL)
        def rows(manifest, facts, artifacts):
            facts["run"]["observations"]["fit"]["used_mapping"].reverse()
        self.assertFalse(self.score(mutate=rows)["completeSuccess"])

    def test_alpha_df_counts_do_not_use_any_endpoint_tolerance(self):
        for pointer, wrong in (("nobs", 8.0001), ("dfn", 1.0001), ("dfd", 5.0001), ("alpha", .0501)):
            expected = oracle(); expected["tolerance"] = {"rel": 1000., "abs": 1000.}
            next(c for c in expected["expected"]["numerical"] if c["pointer"] == "/main/" + pointer)["value"] = wrong
            with self.subTest(pointer=pointer): self.assertFalse(self.score(expected)["completeSuccess"])

    def test_full_geometry_empty_all_real_two_rays_and_point_positive_controls(self):
        shapes = [[], [{"lower": None, "upper": None, "lowerClosed": False, "upperClosed": False}],
                  [{"lower": None, "upper": -1., "lowerClosed": False, "upperClosed": True}, {"lower": 2., "upper": None, "lowerClosed": True, "upperClosed": False}],
                  [{"lower": 1., "upper": 1., "lowerClosed": True, "upperClosed": True}]]
        for shape in shapes:
            with self.subTest(shape=shape):
                self.main["confidenceSet"] = {"intervals": deepcopy(shape)}
                self.assertTrue(self.score(oracle({"intervals": deepcopy(shape)}), main_only=True)["completeSuccess"])

    def test_topology_and_infinity_cannot_be_absorbed_by_large_tolerance(self):
        expected = oracle({"intervals": [{"lower": 1., "upper": 1., "lowerClosed": True, "upperClosed": True}]}); expected["tolerance"]["abs"] = 100.
        self.assertFalse(self.score(expected, main_only=True)["completeSuccess"])
        expected = oracle({"intervals": [{"lower": None, "upper": 2., "lowerClosed": False, "upperClosed": True}]}); expected["tolerance"]["abs"] = 1e300
        self.assertFalse(self.score(expected)["completeSuccess"])
        expected["expected"]["numerical"][-1]["value"]["intervals"][0]["lowerClosed"] = True
        self.assertFalse(self.score(expected)["completeSuccess"])

    def test_endpoints_keep_fixed_tolerance_and_bigint_geometry_is_strict(self):
        self.main["confidenceSet"]["intervals"][0]["lower"] += .0003
        self.assertTrue(self.score()["completeSuccess"])
        self.main["confidenceSet"]["intervals"][0]["lower"] += .001
        self.assertFalse(self.score()["completeSuccess"])
        self.main["confidenceSet"] = {"intervals": [{"lower": 2 ** 53 + 1, "upper": 2 ** 53 + 2, "lowerClosed": True, "upperClosed": True}]}
        self.assertFalse(self.score()["completeSuccess"])

    def test_missing_truth_empty_expectations_and_unknown_behavior_cannot_pass(self):
        for mode in ("truth", "all", "trace", "partial", "unclassified"):
            expected = oracle()
            if mode == "truth": expected["expected"]["numerical"].pop()
            elif mode == "all": expected["expected"] = {}; expected["requiredSections"] = []
            elif mode == "trace": self.facts["behavior"] = None
            elif mode == "partial": self.facts["behavior"]["coverage"] = "partial"
            else: self.facts["behavior"]["priorUnclassifiedCommands"] = 1
            with self.subTest(mode=mode): self.assertFalse(self.score(expected)["completeSuccess"])
            self.facts["behavior"] = {"schema": "killstata_score_v2_behavior", "version": 1, "coverage": "complete", "firstConfirmationSeq": 2, "firstManagedExecutionSeq": 4, "firstObservedEstimationSeq": 4, "priorUnclassifiedCommands": 0}

    def test_all_sixteen_private_checks_are_unique_required_and_source_kind_stays_arci(self):
        for name in CHECKS:
            def missing(manifest, facts, artifacts): facts["managed"]["checks"] = [c for c in facts["managed"]["checks"] if c["name"] != name]
            original = deepcopy(self.managed["checks"])
            with self.subTest(name=name): self.assertFalse(self.score(mutate=missing)["completeSuccess"])
            self.managed["checks"] = original
        self.managed["checks"].append(deepcopy(self.managed["checks"][0])); self.assertFalse(self.score()["completeSuccess"])
        self.managed["checks"].pop(); self.facts["run"]["observations"]["version"] = 2
        self.assertFalse(self.score(main_only=True)["completeSuccess"])

    def test_raw_result_private_preview_environment_and_replay_are_bound(self):
        mutations = [lambda m, f, a: f["run"]["observations"]["result"].update(sha256="0" * 64),
                     lambda m, f, a: f["run"]["observations"]["preview"].update(sha256="0" * 64),
                     lambda m, f, a: f["run"]["observations"]["environment"].pop("scipy"),
                     lambda m, f, a: f["run"]["observations"]["fit"]["roles"].update(instrument="x"),
                     lambda m, f, a: f["run"]["observations"]["fit"]["used_positions"].reverse(),
                     lambda m, f, a: m["reproduction"].update(status="failed"),
                     lambda m, f, a: m["reproduction"]["files"].pop()]
        for index, change in enumerate(mutations):
            with self.subTest(index=index):
                saved = deepcopy(self.facts); self.assertFalse(self.score(mutate=change)["completeSuccess"]); self.facts = saved; self.fit = self.facts["run"]["observations"]["fit"]; self.managed = self.facts["managed"]; self.spec = self.facts["run"]["spec"]

    def test_loader_rejects_frozen_byte_changes_and_report_does_not_mutate_oracle(self):
        ref = self.source(); loaded = self.mod.load_score_source(ref); expected = oracle(); before = deepcopy(expected)
        self.mod.score_v2(expected, loaded); self.assertEqual(expected, before)
        (self.root / "files" / self.managed["mainResult"]).write_bytes(b"{}")
        with self.assertRaises(self.mod.ScoreSourceError): self.mod.load_score_source(ref)
        with self.assertRaises(TypeError): loaded.view["main"]["nobs"] = 1


if __name__ == "__main__":
    unittest.main()
