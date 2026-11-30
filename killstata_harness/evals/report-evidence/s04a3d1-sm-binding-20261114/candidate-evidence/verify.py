"""Owned offline source-pinned verification; never loads CLI or Provider."""
import ast
import difflib
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess

owned = Path(__file__).resolve().parents[1]
source = owned.parents[1] / 'engine'
engine = owned / 'engine'
python = '/Users/cw/.killstata-harness/runtime/venv/bin/python'
env = {'HOME':str(owned/'home'), 'TMPDIR':str(owned/'tmp'), 'XDG_CACHE_HOME':str(owned/'cache'),
       'PATH':'/usr/bin:/bin', 'PYTHONPATH':str(engine/'src'), 'PYTHONDONTWRITEBYTECODE':'1'}
base = [python, '-m', 'pytest', '-q', '-p', 'no:cacheprovider']

def run(name, args, root=owned, process_env=env):
    result = subprocess.run(base+args, cwd=root, env=process_env, capture_output=True, text=True)
    (owned/'evidence'/f'{name}.log').write_text(result.stdout+result.stderr)
    return {'name':name,'command':base+args,'cwd':str(root),'env':process_env,'exit_code':result.returncode}

results = []
# Preserve a fully source-identical preimplementation API-missing failure with the same first test.
baseline = owned/'baseline-engine'
if not baseline.exists():
    shutil.copytree(source, baseline, ignore=shutil.ignore_patterns('__pycache__','*.pyc','.pytest_cache'))
    shutil.copy2(engine/'tests/test_research_fit_statsmodels.py', baseline/'tests/test_research_fit_statsmodels.py')
baseline_env = dict(env, PYTHONPATH=str(baseline/'src'))
results.append(run('api-red-verified', ['baseline-engine/tests/test_research_fit_statsmodels.py::StatsmodelsFitBindingTests::test_native_math_and_duplicate_index_missing_oracle'], process_env=baseline_env))
results.append(run('targeted-verified', ['engine/tests/test_research_fit_statsmodels.py']))
results.append(run('related-verified', ['engine/tests/test_research_fit_statsmodels.py',
  'engine/tests/test_research_identity.py','engine/tests/test_research_fingerprints.py',
  'engine/tests/test_result_metadata_statsmodels.py','engine/tests/test_result_metadata_statsmodels_groups.py',
  'engine/tests/test_result_v2_writer.py','engine/tests/test_save_result.py','engine/tests/test_research_api.py']))

candidate = engine/'src/killstata_econometrics_engine/research_fit.py'
good = candidate.read_text()
mutations = {
 'missing-position-removed': ('used_ids = tuple(row for i, row in enumerate(input_ids) if i not in missing_set)', 'used_ids = input_ids'),
 'index-membership': ('used_ids = tuple(row for i, row in enumerate(input_ids) if i not in missing_set)', 'used_ids = tuple(row for row, flag in zip(input_ids, private_data.index.isin(model.data.row_labels)) if flag)'),
 'nobs-only-lookup': (
        'binding = _BINDINGS.get(result)\n        if binding is None:\n            return None\n        model = binding.model()\n        if (binding.formula_engine != "patsy" or binding.result() is not result\n                or binding.raw() is not result._results\n                or model is None or not _supported(result, model)\n                or _missing_positions(model, len(binding.input_ids)) != binding.missing):',
        'binding = next((item for item in _BINDINGS.values() if len(item.used_ids) == result.nobs), None)\n        if binding is None:\n            return None\n        model = result.model\n        if (not _supported(result, model)\n                or _missing_positions(model, len(binding.input_ids)) != binding.missing):'),
 'math-guard-removed': ('if _mathematics(result) != binding.mathematics:', 'if False:'),
 'design-guard-removed': ('if any(current.dtype != frozen.dtype or not np.array_equal(current, frozen, equal_nan=True)\n               for current, frozen in ((endog, binding.endog), (exog, binding.exog))):', 'if False:'),
}
targets = {'missing-position-removed':'test_native_math_and_duplicate_index_missing_oracle',
           'index-membership':'test_native_math_and_duplicate_index_missing_oracle',
           'nobs-only-lookup':'test_lookup_returns_fresh_projection_and_no_caller_registration',
           'math-guard-removed':'test_saved_mathematics_mutations_invalidate',
           'design-guard-removed':'test_design_mask_and_nobs_mutations_invalidate'}
for name, (before, after) in mutations.items():
    assert good.count(before)==1, name
    try:
        mutant = good.replace(before,after)
        (owned/'evidence'/f'mutation-{name}.patch').write_text(''.join(difflib.unified_diff(good.splitlines(keepends=True),mutant.splitlines(keepends=True),fromfile='research_fit.py',tofile='research_fit.py')))
        candidate.write_text(mutant)
        results.append(run('mutation-'+name, ['engine/tests/test_research_fit_statsmodels.py::StatsmodelsFitBindingTests::'+targets[name]]))
    finally:
        candidate.write_text(good)
results.append(run('post-mutation-green', ['engine/tests/test_research_fit_statsmodels.py']))

before=json.loads((owned/'evidence/source-before.json').read_text())
after={key:hashlib.sha256((source.parent/key).read_bytes()).hexdigest() for key in before}
(owned/'evidence/source-after.json').write_text(json.dumps(after,indent=2,sort_keys=True)+'\n')
changed=[key for key in before if before[key]!=after[key]]
assert not changed, changed
scope=[]
for path in sorted(engine.rglob('*.py')):
    relative=path.relative_to(engine)
    original=source/relative
    if not original.exists(): scope.append({'file':str(relative),'status':'new'})
    elif original.read_bytes()!=path.read_bytes():
        old=ast.parse(original.read_text());new=ast.parse(path.read_text())
        olddefs={node.name:ast.dump(node,include_attributes=False) for node in old.body if isinstance(node,(ast.FunctionDef,ast.ClassDef))}
        newdefs={node.name:ast.dump(node,include_attributes=False) for node in new.body if isinstance(node,(ast.FunctionDef,ast.ClassDef))}
        scope.append({'file':str(relative),'status':'changed','changed_definitions':[key for key in olddefs.keys()|newdefs.keys() if olddefs.get(key)!=newdefs.get(key)]})
(owned/'evidence/ast-scope.json').write_text(json.dumps(scope,indent=2)+'\n')
(owned/'evidence/verification.json').write_text(json.dumps({'runs':results,'source_count':len(before),'source_drift':changed,'scope':scope},indent=2)+'\n')
print(json.dumps({'runs':[{k:v for k,v in r.items() if k in ('name','exit_code')} for r in results], 'source_count':len(before),'source_drift':changed,'scope':scope},indent=2))
