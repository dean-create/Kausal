"""离线合成结构夹具；仅模拟受保护runner，不授科研/来源认证。"""
import copy
import hashlib
import importlib.util
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

MODULE = Path(__file__).resolve().parents[1] / 'score_v2.py'


def sha(raw):
    return hashlib.sha256(raw).hexdigest()


def encode(value):
    return json.dumps(value, ensure_ascii=False, allow_nan=False).encode('utf-8')


def fixture():
    # 有限字段形状依据公开engine/tests/test_result_schema.py；数字为测试常量。
    roles = {'dependent': 'y', 'explanatory': ['x'], 'controls': ['z'], 'fixedEffects': [], 'clusterBy': []}
    model = {'engine': 'pyfixest.feols@0.60.0', 'intercept': True, 'weights': None,
             'vcov': 'HC1', 'ssc': {'k_adj': True, 'k_fixef': 'none', 'G_adj': True, 'G_df': 'min'},
             'fixef_rm': 'none', 'collin_tol': 1e-10}
    spec = dict(roles, sample='synthetic', inference='normal HC1', identification='unverified fixture',
                execution={'version': 1, 'reads': [{'name': 'a', 'inputName': 'a.csv'}], 'steps': [], 'data': 'a', 'model': model})
    main = {'schema_version': 2, 'library': 'pyfixest', 'library_version': '0.60.0', 'model_class': 'Feols',
            'spec': json.dumps(roles), 'dependent': 'y', 'label': None,
            'coefficients': {'names': ['x', 'z'], 'estimate': [2.5, 1.0], 'std_error': [.1, .2], 't': [25., 5.], 'p': [.01, .02], 'ci_low': [2.3, .6], 'ci_high': [2.7, 1.4]},
            'vcov': {'names': ['x', 'z'], 'matrix': [[.01, .001], [.001, .04]], 'type': 'hetero', 'detail': 'HC1'},
            'nobs': 4, 'df': {'k': 2, 't_dist': None}, 'fixed_effects': [], 'clusters': {'variables': [], 'counts': {}, 'note': None},
            'sample': {'nobs': 4, 'used_rows': 4, 'mask': None, 'mask_note': 'synthetic physical rows', 'index': [0, 1, 2, 3]},
            'r2': .9, 'r2_within': None, 'environment': {'python': '3.12'},
            'identity': {'run_id': 'run-1', 'spec_id': 'spec-1', 'spec_revision': 1, 'inputs': [{'source_ref': 'a', 'content_sha256': 'a'*64, 'read_sha256': 'b'*64}], 'code_sha256': 'c'*64},
            'analysis_sample': {'count': 4, 'identity_columns': ['row'], 'ordered_hash': 'd'*64, 'set_hash': 'e'*64, 'source_refs': ['a'], 'derivation_refs': [], 'alignment': 'unknown', 'reason': 'fixture only'},
            'inference': {'distribution': 'normal', 'df': None, 'ci_level': .95, 'small_sample': {}, 'library_config': {'ssc': model['ssc']}},
            'evidence': {'': {'source': 'caller_declared', 'reason': 'unverified synthetic fixture'}}}
    checks = 'frozen_input main_result private_completed_run workspace_thread current_user_spec approval_binding result_roles fixed_code_and_reads effective_parameters physical_lineage statistical_nobs coefficient_matrix frozen_result_bytes full_result_record'.split()
    fit = {'parameters': dict(roles, model=model), 'physical_count': 4, 'statistical_nobs': 4,
           'used_mapping': [['r1'], ['r2'], ['r3'], ['r4']], 'used_positions': [0, 1, 2, 3],
           'actual': {'physical_count': 4, 'ordered_hash': 'd'*64, 'set_hash': 'e'*64, 'components': [{'column': 'row', 'source_ref': 'a', 'namespace': 'f'*64}]}}
    fit['expected'] = copy.deepcopy(fit['actual'])
    facts = {'schema': 'killstata_score_v2_facts', 'version': 1, 'taskKind': 'ols_fe',
             'managed': {'version': 1, 'runId': 'run-1', 'mainResult': 'model.json', 'checks': [{'name': n, 'status': 'matched', 'note': 'fixture'} for n in checks]},
             'run': {'specId': 'spec-1', 'specRevision': 1, 'spec': spec, 'executionBinding': {'preparedRunId': 'run-1', 'productDigest': '1'*64, 'contextDigest': '2'*64, 'baseInstructionsSHA256': '3'*64, 'developerInstructionsSHA256': '4'*64, 'conventionsSHA256': '5'*64},
                     'prepared': {'inputs': [{'inputName': 'a.csv', 'sha256': 'a'*64, 'bytes': 10}], 'reads': spec['execution']['reads']},
                     'code': {'digest': 'c'*64}, 'observations': {'fit': fit, 'steps': [], 'reads': [{'name': 'a', 'receipt': {'sha256': 'a'*64, 'rowIdentity': {'readSha256': 'b'*64}}}]}},
             'behavior': None}
    run = facts['run']
    for name in ('prepared', 'code'):
        run[name].update(workspaceId='workspace-1', runId='run-1')
    run['observations'].update(workspaceId='workspace-1', threadId='thread-1', runId='run-1', specId='spec-1', specRevision=1, codeSHA256='c'*64)
    run['observations']['reads'][0].update(inputName='a.csv')
    run['observations']['reads'][0]['receipt'].update(source='a.csv')
    return main, facts


class ImplementationPresence(unittest.TestCase):
    def test_module_exists(self):
        self.assertTrue(MODULE.exists(), "new score_v2.py is missing")


@unittest.skipUnless(MODULE.exists(), "scorer not yet implemented")
class ScoreV2Tests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        spec = importlib.util.spec_from_file_location('score_v2', MODULE)
        cls.mod = importlib.util.module_from_spec(spec); sys.modules['score_v2'] = cls.mod; spec.loader.exec_module(cls.mod)

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(); self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()
        self.main, self.facts = fixture()
        self.selection = {'workspaceId': 'workspace-1', 'threadId': 'thread-1', 'deliveryId': 'delivery-1', 'caseId': 'c02', 'role': 'baseline', 'rep': 1, 'experimentManifestSHA256': 'f'*64, 'taskKind': 'ols_fe'}
        self.artifacts = {'model.json': encode(self.main)}

    def source(self, mutate=None):
        self.manifest = {'id': 'delivery-1', 'threadId': 'thread-1', 'files': [{'path': name, 'size': len(raw), 'sha256': sha(raw), 'role': 'result'} for name, raw in self.artifacts.items()],
                         'inputs': [{'path': 'a.csv', 'size': 10, 'sha256': 'a'*64}], 'ledger': {'mainResult': 'model.json'},
                         'reproduction': {'status': 'reproduced', 'files': [{'path': name, 'result': 'match'} for name in self.artifacts]}}
        if self.facts['run'] is not None:
            run = self.facts['run']
            self.manifest['environment'] = {'codeSHA256': run['code']['digest']}
            self.manifest['ledger'].update(managed=copy.deepcopy(self.facts['managed']), decisions=[{'id': run['specId'], 'threadId': self.selection['threadId'], 'kind': 'main_spec', 'decidedBy': 'user', 'spec': copy.deepcopy(run['spec']), 'executionBinding': copy.deepcopy(run['executionBinding'])}])
            run['observations']['result'] = {'path': 'model.json', 'sha256': sha(self.artifacts['model.json']), 'bytes': len(self.artifacts['model.json'])}
        if mutate: mutate(self.manifest)
        for name, raw in self.artifacts.items():
            file = self.root / 'files' / name; file.parent.mkdir(parents=True, exist_ok=True); file.write_bytes(raw)
        manifest_raw, facts_raw = encode(self.manifest), encode(self.facts)
        (self.root/'manifest.json').write_bytes(manifest_raw); (self.root/'facts.json').write_bytes(facts_raw)
        self.descriptor = {'schema': 'killstata_score_v2_source', 'version': 1, 'selection': self.selection,
                           'manifest': {'path': 'manifest.json', 'sha256': sha(manifest_raw), 'bytes': len(manifest_raw)},
                           'facts': {'path': 'facts.json', 'sha256': sha(facts_raw), 'bytes': len(facts_raw)},
                           'files': [{'path': f['path'], 'sha256': f['sha256'], 'bytes': f['size'], 'role': f['role']} for f in self.manifest['files']],
                           'mainResult': 'model.json' if self.selection['taskKind'] == 'ols_fe' else None}
        return self.publish_descriptor()

    def publish_descriptor(self, raw=None):
        raw = encode(self.descriptor) if raw is None else raw
        (self.root/'source.json').write_bytes(raw)
        return {'schema': 'killstata_score_v2_ref', 'version': 1, 'directory': str(self.root), 'selection': self.selection,
                'descriptor': {'sha256': sha(raw), 'bytes': len(raw)}}

    def oracle(self, loaded):
        view = self.mod.source_view(loaded)
        expected = {s: [] for s in self.mod.SECTIONS}
        for section, name, pointer in self.mod.mandatory_expectations('ols_fe'):
            value = self.mod.resolve_pointer(view, pointer)
            if value is not self.mod.MISSING:
                expected[section].append({'name': name, 'pointer': pointer, 'value': value, 'comparison': 'numeric' if section == 'numerical' else 'exact', 'required': True})
        return {'schema': 'killstata_score_v2_oracle', 'version': 1, 'caseId': 'c02', 'taskKind': 'ols_fe', 'estimator': 'pyfixest.feols@0.60.0', 'requiredSections': list(self.mod.SECTIONS), 'expected': expected, 'tolerance': {'rel': 1e-4, 'abs': 6e-5}}

    def test_complete_structured_evidence_scores_except_unobserved_behavior(self):
        loaded = self.mod.load_score_source(self.source()); oracle = self.oracle(loaded)
        before = copy.deepcopy(oracle); report = self.mod.score_v2(oracle, loaded)
        self.assertEqual(before, oracle)
        bad = [(i['name'], i['status']) for i in report['items'] if i['required'] and i['status'] != 'matched']
        self.assertEqual(bad, [('no_estimation_before_confirm', 'unknown')])
        self.assertFalse(report['completeSuccess'])
        self.assertEqual(report['scorerPins']['scorerSHA256'], sha(MODULE.read_bytes()))
        with self.assertRaises(TypeError): loaded.view['main']['nobs'] = 9

    def test_four_mutations_cannot_become_success(self):
        loaded = self.mod.load_score_source(self.source()); oracle = self.oracle(loaded)
        variants = [('variable', lambda: self.main['coefficients'].__setitem__('names', ['wrong', 'z'])),
                    ('sample', lambda: self.main['analysis_sample'].__setitem__('ordered_hash', '0'*64))]
        for label, change in variants:
            with self.subTest(label=label):
                original = copy.deepcopy(self.main); change(); self.artifacts['model.json'] = encode(self.main)
                report = self.mod.score_v2(oracle, self.mod.load_score_source(self.source()))
                self.assertTrue(any(i['status'] == 'mismatched' for i in report['items']))
                self.assertFalse(report['completeSuccess']); self.main = original
        self.artifacts['model.json'] = encode(self.main); ref = self.source(); (self.root/'files/model.json').write_bytes(b'{}')
        with self.assertRaises(self.mod.ScoreSourceError): self.mod.load_score_source(ref)
        loaded = self.mod.load_score_source(self.source()); empty = self.oracle(loaded); empty['expected'] = {}; empty['requiredSections'] = []
        report = self.mod.score_v2(empty, loaded)
        self.assertFalse(report['completeSuccess']); self.assertTrue(any(i['status'] == 'unknown' for i in report['items']))

    def test_loader_rejects_duplicate_json_nonfinite_utf8_links_paths_and_wrong_selection(self):
        for raw in [b'{"schema":1,"schema":2}', b'{"value":1e999}', b'{"value":NaN}', b'\xff']:
            self.source(); ref = self.publish_descriptor(raw)
            with self.subTest(raw=raw), self.assertRaises(self.mod.ScoreSourceError): self.mod.load_score_source(ref)
        ref = self.source(); ref['selection'] = dict(self.selection, caseId='other')
        with self.assertRaises(self.mod.ScoreSourceError): self.mod.load_score_source(ref)
        ref = self.source(); file = self.root/'files/model.json'; file.unlink(); file.symlink_to(self.root/'facts.json')
        with self.assertRaises(self.mod.ScoreSourceError): self.mod.load_score_source(ref)
        file.unlink(); self.source(); self.descriptor['files'][0]['path'] = '../outside.json'
        with self.assertRaises(self.mod.ScoreSourceError): self.mod.load_score_source(self.publish_descriptor())
        self.source(); self.descriptor['manifest']['bytes'] = True
        with self.assertRaises(self.mod.ScoreSourceError): self.mod.load_score_source(self.publish_descriptor())

    def test_wrong_manifest_owner_and_missing_file_rejected(self):
        with self.assertRaises(self.mod.ScoreSourceError): self.mod.load_score_source(self.source(lambda m: m.__setitem__('id', 'wrong')))
        ref = self.source(); (self.root/'files/model.json').unlink()
        with self.assertRaises(self.mod.ScoreSourceError): self.mod.load_score_source(ref)

    def test_null_empty_roles_frequency_weights_and_missing_are_distinct(self):
        self.main['nobs'] = self.main['sample']['nobs'] = 8; self.main['analysis_sample']['count'] = None
        self.facts['run']['observations']['fit']['statistical_nobs'] = 8
        self.facts['run']['spec']['execution']['model']['weights'] = {'column': 'w', 'type': 'fweights'}
        self.facts['run']['observations']['fit']['parameters']['model']['weights'] = {'column': 'w', 'type': 'fweights'}
        self.artifacts['model.json'] = encode(self.main)
        loaded = self.mod.load_score_source(self.source()); report = self.mod.score_v2(self.oracle(loaded), loaded)
        self.assertFalse(any(i['status'] == 'mismatched' for i in report['items']))
        oracle = self.oracle(loaded); del self.main['inference']['df']; self.artifacts['model.json'] = encode(self.main)
        report = self.mod.score_v2(oracle, self.mod.load_score_source(self.source()))
        self.assertTrue(any(i['status'] == 'unknown' for i in report['items']))

    def test_bool_and_wrong_variable_or_text_pointer_never_count_as_numeric(self):
        loaded = self.mod.load_score_source(self.source()); oracle = self.oracle(loaded)
        oracle['expected']['numerical'].append({'name': 'bad', 'pointer': '/manifest/title', 'value': 2.5, 'comparison': 'numeric', 'required': True})
        report = self.mod.score_v2(oracle, loaded); self.assertFalse(report['completeSuccess'])
        self.assertEqual(next(i['status'] for i in report['items'] if i['name'] == 'bad'), 'unknown')
        oracle = self.oracle(loaded); self.main['coefficients']['estimate'][0] = True; self.artifacts['model.json'] = encode(self.main)
        report = self.mod.score_v2(oracle, self.mod.load_score_source(self.source()))
        self.assertTrue(any(i['status'] == 'mismatched' for i in report['items']))
        with self.assertRaises(ValueError): self.mod.resolve_pointer({}, '/__proto__/x')
        with self.assertRaises(ValueError): self.mod.resolve_pointer({}, '/bad~2')
        self.assertEqual(self.mod.resolve_pointer({'a/b': {'~': None}}, '/a~1b/~0'), None)

    def test_unsupported_estimator_and_v1_stay_unknown(self):
        loaded = self.mod.load_score_source(self.source()); oracle = self.oracle(loaded); oracle['estimator'] = 'pyfixest.fepois@0.60.0'
        report = self.mod.score_v2(oracle, loaded); self.assertFalse(report['completeSuccess'])
        self.assertEqual(next(i['status'] for i in report['items'] if i['name'] == 'estimator_supported'), 'unknown')
        self.main['schema_version'] = 1; self.artifacts['model.json'] = encode(self.main)
        report = self.mod.score_v2(self.oracle(loaded), self.mod.load_score_source(self.source()))
        self.assertEqual(next(i['status'] for i in report['items'] if i['name'] == 'complete_v2_structure'), 'unknown')

    def test_describe_json_fields_and_inputs_pass_without_main_regression(self):
        self.selection['taskKind'] = self.facts['taskKind'] = 'describe'; self.selection['caseId'] = 'c01'
        self.facts['managed'] = self.facts['run'] = None
        self.artifacts = {'stats.json': encode({'rows': 4, 'units': 2, 'years': 2, 'missing_x': 0, 'mean_y': 1.5, 'sd_y': .5})}
        loaded = self.mod.load_score_source(self.source())
        expected = {'engineering': [{'name': 'inputs', 'pointer': '/manifest/inputs', 'value': self.manifest['inputs'], 'comparison': 'exact', 'required': True}],
                    'numerical': [{'name': n, 'pointer': '/artifacts/stats.json/'+n, 'value': v, 'comparison': 'numeric', 'required': True} for n, v in json.loads(self.artifacts['stats.json']).items()],
                    'necessaryDecisions': [],
                    'delivery': [{'name': 'stats_file', 'pointer': '/manifest/files', 'value': self.manifest['files'], 'comparison': 'exact', 'required': True}]}
        oracle = {'schema': 'killstata_score_v2_oracle', 'version': 1, 'caseId': 'c01', 'taskKind': 'describe', 'estimator': None, 'requiredSections': list(self.mod.SECTIONS), 'expected': expected, 'tolerance': {'rel': 0., 'abs': 0.}}
        self.assertTrue(self.mod.score_v2(oracle, loaded)['completeSuccess'])
        self.assertFalse(self.mod.score_v2(oracle, loaded)['sections']['necessaryDecisions']['required'])
        oracle['expected']['numerical'] = [{'name': 'arbitrary_text', 'pointer': '/artifacts/stats.json/rows', 'value': '4', 'comparison': 'exact', 'required': True}]
        report = self.mod.score_v2(oracle, loaded)
        self.assertFalse(report['completeSuccess'])
        self.assertEqual(next(i['status'] for i in report['items'] if i['name'] == 'oracle:arbitrary_text'), 'unknown')
        oracle['expected']['numerical'] = []
        self.assertFalse(self.mod.score_v2(oracle, loaded)['completeSuccess'])

    def test_invalid_tolerances_and_required_false_do_not_bypass(self):
        loaded = self.mod.load_score_source(self.source())
        for bad in [True, -1, float('inf'), '0.1']:
            oracle = self.oracle(loaded); oracle['tolerance']['abs'] = bad
            with self.subTest(bad=bad), self.assertRaises(ValueError): self.mod.score_v2(oracle, loaded)
        oracle = self.oracle(loaded)
        for checks in oracle['expected'].values():
            for check in checks: check['required'] = False
        report = self.mod.score_v2(oracle, loaded)
        self.assertFalse(report['completeSuccess']); self.assertTrue(all(s['required'] for s in report['sections'].values()))

    def test_behavior_complete_prior_estimation_partial_and_unclassified(self):
        self.facts['behavior'] = {'schema': 'killstata_score_v2_behavior', 'version': 1, 'coverage': 'complete', 'firstConfirmationSeq': 2, 'firstManagedExecutionSeq': 4, 'firstObservedEstimationSeq': 4, 'priorUnclassifiedCommands': 0}
        loaded = self.mod.load_score_source(self.source()); oracle = self.oracle(loaded)
        self.assertTrue(self.mod.score_v2(oracle, loaded)['completeSuccess'])
        for patch, wanted in [({'firstObservedEstimationSeq': 1}, 'mismatched'), ({'coverage': 'partial'}, 'unknown'), ({'priorUnclassifiedCommands': 1}, 'unknown'), ({'firstConfirmationSeq': None}, 'unknown')]:
            old = copy.deepcopy(self.facts['behavior']); self.facts['behavior'].update(patch)
            report = self.mod.score_v2(oracle, self.mod.load_score_source(self.source()))
            self.assertFalse(report['completeSuccess'])
            self.assertEqual(next(i['status'] for i in report['items'] if i['name'] == 'no_estimation_before_confirm'), wanted)
            self.facts['behavior'] = old

    def test_cli_creates_new_report_with_actual_pins(self):
        ref = self.source(); loaded = self.mod.load_score_source(ref)
        (self.root/'oracle.json').write_bytes(encode(self.oracle(loaded))); (self.root/'ref.json').write_bytes(encode(ref))
        out = self.root/'score-v2.json'
        result = subprocess.run([sys.executable, str(MODULE), '--oracle', str(self.root/'oracle.json'), '--source-ref', str(self.root/'ref.json'), '--out', str(out)], capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        report = json.loads(out.read_bytes())
        self.assertFalse(report['completeSuccess']); self.assertEqual(report['scorerPins']['oracleSHA256'], sha((self.root/'oracle.json').read_bytes()))

    def test_missing_roles_unknown_sample_and_inference_cannot_self_certify(self):
        self.facts['behavior'] = {'schema': 'killstata_score_v2_behavior', 'version': 1, 'coverage': 'complete', 'firstConfirmationSeq': 2, 'firstManagedExecutionSeq': 4, 'firstObservedEstimationSeq': 4, 'priorUnclassifiedCommands': 0}
        mutations = [lambda: self.facts['run']['spec'].pop('controls'),
                     lambda: self.main['analysis_sample'].update(ordered_hash=None, set_hash=None),
                     lambda: self.main['inference'].update(distribution='unknown', df=None),
                     lambda: self.facts['run']['executionBinding'].pop('contextDigest')]
        for mutate in mutations:
            old_main, old_facts = copy.deepcopy(self.main), copy.deepcopy(self.facts)
            mutate(); self.artifacts['model.json'] = encode(self.main)
            loaded = self.mod.load_score_source(self.source())
            report = self.mod.score_v2(self.oracle(loaded), loaded)
            self.assertFalse(report['completeSuccess'])
            self.main, self.facts = old_main, old_facts

    def test_numeric_scalar_bool_is_rejected(self):
        self.assertFalse(self.mod._numeric(True, True, {'abs': 0, 'rel': 0}))

    def test_same_fd_mutation_and_oversize_are_rejected(self):
        from unittest.mock import patch
        ref = self.source(); real_read = self.mod.os.read; changed = False
        def racing(fd, size):
            nonlocal changed
            data = real_read(fd, size)
            if not changed and b'killstata_score_v2_source' in data:
                changed = True
                with (self.root/'source.json').open('ab') as stream: stream.write(b' ')
            return data
        with patch.object(self.mod.os, 'read', racing), self.assertRaises(self.mod.ScoreSourceError): self.mod.load_score_source(ref)
        ref = self.source(); self.descriptor['files'][0]['bytes'] = self.mod.MAX_TOTAL+1
        with self.assertRaises(self.mod.ScoreSourceError): self.mod.load_score_source(self.publish_descriptor())

    def test_disabling_each_of_four_guards_produces_false_acceptance(self):
        from types import ModuleType
        source_text = MODULE.read_text(encoding='utf-8')
        behavior = {'schema': 'killstata_score_v2_behavior', 'version': 1, 'coverage': 'complete', 'firstConfirmationSeq': 2, 'firstManagedExecutionSeq': 4, 'firstObservedEstimationSeq': 4, 'priorUnclassifiedCommands': 0}
        replacements = {
            'variable_binding': ("for k in expected)", "for k in expected if k != 'names')"),
            'sample_identity': ("if isinstance(a, list):\n        return len(a) == len(b)", "if isinstance(a, list):\n        if a and all(isinstance(row, list) for row in a): return len(a) == len(b)\n        return len(a) == len(b)"),
            'frozen_hash': ("_need(hashlib.sha256(raw).hexdigest() == pin['sha256'], 'file SHA256 pin mismatch')", "_need(True, 'file SHA256 pin mismatch')"),
            'unknown_rejection': ("all(s['status'] == 'matched' for s in required)", "all(s['status'] != 'mismatched' for s in required)")}
        for label, (before, after) in replacements.items():
            with self.subTest(guard=label):
                self.assertEqual(source_text.count(before), 1)
                self.main, self.facts = fixture(); self.facts['behavior'] = copy.deepcopy(behavior)
                self.artifacts = {'model.json': encode(self.main), 'code.py': b'pass\n'}
                initial = self.mod.load_score_source(self.source()); oracle = self.oracle(initial)
                if label == 'variable_binding':
                    self.main['coefficients']['names'][0] = self.main['vcov']['names'][0] = 'wrong'
                elif label == 'sample_identity':
                    self.facts['run']['observations']['fit']['used_mapping'][0][0] = 'wrong-physical-row'
                elif label == 'unknown_rejection': self.facts['behavior'] = None
                self.artifacts['model.json'] = encode(self.main); ref = self.source()
                # 新选择的冻结包元数据更新；原变量/样本/数值oracle保持独立不变。
                for check in oracle['expected']['delivery']:
                    if check['pointer'] == '/manifest/files': check['value'] = copy.deepcopy(self.manifest['files'])
                if label == 'frozen_hash': (self.root/'files/code.py').write_bytes(b'evil\n')
                if label == 'frozen_hash':
                    with self.assertRaises(self.mod.ScoreSourceError): self.mod.load_score_source(ref)
                else: self.assertFalse(self.mod.score_v2(oracle, self.mod.load_score_source(ref))['completeSuccess'])
                mutant = ModuleType('score_v2_mutant_'+label); mutant.__file__ = str(MODULE); sys.modules[mutant.__name__] = mutant
                try:
                    exec(compile(source_text.replace(before, after), str(MODULE), 'exec'), mutant.__dict__)
                    report = mutant.score_v2(oracle, mutant.load_score_source(ref))
                    self.assertTrue(report['completeSuccess'], [(i['name'], i['status']) for i in report['items'] if i['required'] and i['status'] != 'matched'])
                finally: sys.modules.pop(mutant.__name__, None)

    def test_cluster_count_null_missing_and_positive_controls(self):
        self.facts['behavior'] = {'schema': 'killstata_score_v2_behavior', 'version': 1, 'coverage': 'complete', 'firstConfirmationSeq': 2, 'firstManagedExecutionSeq': 4, 'firstObservedEstimationSeq': 4, 'priorUnclassifiedCommands': 0}
        self.facts['run']['spec']['clusterBy'] = ['firm']
        self.facts['run']['spec']['execution']['model']['vcov'] = 'CRV1'
        self.facts['run']['observations']['fit']['parameters']['clusterBy'] = ['firm']
        self.main['spec'] = json.dumps({k: self.facts['run']['spec'][k] for k in ('dependent', 'explanatory', 'controls', 'fixedEffects', 'clusterBy')})
        self.main['vcov']['detail'] = 'CRV1'
        for count in [None, 'missing', 2]:
            with self.subTest(count=count):
                self.main['clusters'] = {'variables': ['firm'], 'counts': {} if count == 'missing' else {'firm': count}, 'note': None}
                self.artifacts['model.json'] = encode(self.main)
                loaded = self.mod.load_score_source(self.source()); report = self.mod.score_v2(self.oracle(loaded), loaded)
                self.assertEqual(report['completeSuccess'], count == 2)
                if count != 2: self.assertEqual(next(i['status'] for i in report['items'] if i['name'] == 'cluster_counts_observed'), 'unknown')

    def test_research_oracle_does_not_need_future_runtime_identifiers_or_prose(self):
        self.facts['behavior'] = {'schema': 'killstata_score_v2_behavior', 'version': 1, 'coverage': 'complete', 'firstConfirmationSeq': 2, 'firstManagedExecutionSeq': 4, 'firstObservedEstimationSeq': 4, 'priorUnclassifiedCommands': 0}
        loaded = self.mod.load_score_source(self.source()); oracle = self.oracle(loaded)
        dynamic = ['/selection', '/facts/run/prepared', '/facts/run/specId', '/facts/run/specRevision', '/facts/run/executionBinding', '/main/identity', '/manifest/files', '/manifest/reproduction', '/main/analysis_sample', '/main/sample', '/facts/run/observations/fit/actual', '/facts/run/observations/reads', '/facts/run/spec', '/facts/run/observations/steps', '/facts/run/observations/fit/parameters']
        for checks in oracle['expected'].values(): checks[:] = [c for c in checks if c['pointer'] not in dynamic]
        report = self.mod.score_v2(oracle, loaded)
        self.assertTrue(report['completeSuccess'], [(i['name'],i['status']) for i in report['items'] if i['required'] and i['status'] != 'matched'])
        self.facts['run']['executionBinding']['preparedRunId'] = 'approval-specific-prepared-run'
        self.facts['run']['spec'].update(sample='new user-approved wording', inference='another explanation', identification='still a structural fixture')
        report = self.mod.score_v2(oracle, self.mod.load_score_source(self.source()))
        self.assertTrue(report['completeSuccess'])

    def test_large_counts_are_exact_while_coefficients_keep_numeric_tolerance(self):
        self.main['nobs'] = self.main['sample']['nobs'] = 999999
        self.main['analysis_sample']['count'] = None
        self.facts['run']['observations']['fit']['statistical_nobs'] = 999999
        weights = {'column': 'w', 'type': 'fweights'}
        self.facts['run']['spec']['execution']['model']['weights'] = weights
        self.facts['run']['observations']['fit']['parameters']['model']['weights'] = weights
        self.artifacts['model.json'] = encode(self.main)
        loaded = self.mod.load_score_source(self.source()); oracle = self.oracle(loaded)
        for pointer, expected in [('/main/nobs', 1000000), ('/main/df/k', 2.00001), ('/main/inference/df', 7.00001)]:
            check = {'name': 'count_probe', 'pointer': pointer, 'value': expected, 'comparison': 'numeric', 'required': True}
            test_oracle = copy.deepcopy(oracle); test_oracle['expected']['numerical'].append(check)
            report = self.mod.score_v2(test_oracle, loaded)
            self.assertEqual(next(i['status'] for i in report['items'] if i['name'] == 'oracle:count_probe'), 'mismatched')
        test_oracle = copy.deepcopy(oracle)
        test_oracle['expected']['numerical'].append({'name': 'integer_spelling', 'pointer': '/main/df/k', 'value': 2.0, 'comparison': 'numeric', 'required': True})
        report = self.mod.score_v2(test_oracle, loaded)
        self.assertEqual(next(i['status'] for i in report['items'] if i['name'] == 'oracle:integer_spelling'), 'matched')
        self.assertTrue(self.mod._numeric(2, 2.00001, oracle['tolerance']))
        self.assertFalse(self.mod._numeric({'counts': {'firm': 1000000}}, {'counts': {'firm': 999999}}, oracle['tolerance'], pointer=('main', 'clusters')))
        self.assertFalse(self.mod._numeric(4, 4.00001, oracle['tolerance'], pointer=('facts', 'run', 'observations', 'fit', 'physical_count')))
        self.assertTrue(self.mod._numeric(7, 7.0, oracle['tolerance'], pointer=('main', 'inference', 'df')))
        self.assertFalse(self.mod._numeric(True, 1, oracle['tolerance'], pointer=('main', 'df', 'k')))

    def test_source_bound_ids_code_user_spec_and_input_anchors_remain_exact(self):
        self.facts['behavior'] = {'schema': 'killstata_score_v2_behavior', 'version': 1, 'coverage': 'complete', 'firstConfirmationSeq': 2, 'firstManagedExecutionSeq': 4, 'firstObservedEstimationSeq': 4, 'priorUnclassifiedCommands': 0}
        loaded = self.mod.load_score_source(self.source()); oracle = self.oracle(loaded)
        for target in ['run_id', 'code_sha256']:
            old = self.main['identity'][target]; self.main['identity'][target] = 'wrong' if target == 'run_id' else '9'*64
            self.artifacts['model.json'] = encode(self.main)
            report = self.mod.score_v2(oracle, self.mod.load_score_source(self.source()))
            self.assertFalse(report['completeSuccess']); self.assertTrue(any(i['status']=='mismatched' for i in report['items']))
            self.main['identity'][target] = old
        self.artifacts['model.json'] = encode(self.main)
        def wrong_approval(manifest): manifest['ledger']['decisions'][0]['spec']['sample'] = 'changed after actual approval'
        report = self.mod.score_v2(oracle, self.mod.load_score_source(self.source(wrong_approval)))
        self.assertFalse(report['completeSuccess']); self.assertTrue(any(i['status']=='mismatched' for i in report['items']))

    def test_canonical_aliases_preserve_semantics_but_real_parameter_change_fails(self):
        self.facts['behavior'] = {'schema': 'killstata_score_v2_behavior', 'version': 1, 'coverage': 'complete', 'firstConfirmationSeq': 2, 'firstManagedExecutionSeq': 4, 'firstObservedEstimationSeq': 4, 'priorUnclassifiedCommands': 0}
        loaded = self.mod.load_score_source(self.source()); oracle = self.oracle(loaded)
        self.facts['run']['spec']['execution']['reads'][0]['name'] = 'renamed'
        self.facts['run']['spec']['execution']['data'] = 'renamed'
        self.facts['run']['prepared']['reads'][0]['name'] = 'renamed'
        self.facts['run']['observations']['reads'][0]['name'] = 'renamed'
        self.main['identity']['inputs'][0]['source_ref'] = 'renamed'
        self.main['analysis_sample']['source_refs'] = ['renamed']
        for key in ('actual', 'expected'): self.facts['run']['observations']['fit'][key]['components'][0]['source_ref'] = 'renamed'
        self.artifacts['model.json'] = encode(self.main)
        report = self.mod.score_v2(oracle, self.mod.load_score_source(self.source()))
        self.assertTrue(report['completeSuccess'], [(i['name'],i['status']) for i in report['items'] if i['required'] and i['status'] != 'matched'])
        self.facts['run']['spec']['execution']['model']['collin_tol'] = 1e-8
        report = self.mod.score_v2(oracle, self.mod.load_score_source(self.source()))
        self.assertFalse(report['completeSuccess'])

    def test_cli_refuses_existing_output(self):
        ref = self.source(); loaded = self.mod.load_score_source(ref)
        (self.root/'oracle.json').write_bytes(encode(self.oracle(loaded))); (self.root/'ref.json').write_bytes(encode(ref))
        out = self.root/'score-v2.json'; out.write_text('original')
        result = subprocess.run([sys.executable, str(MODULE), '--oracle', str(self.root/'oracle.json'), '--source-ref', str(self.root/'ref.json'), '--out', str(out)], capture_output=True, text=True)
        self.assertNotEqual(result.returncode, 0); self.assertEqual(out.read_text(), 'original')


if __name__ == '__main__': unittest.main()
