import difflib,hashlib,json
from pathlib import Path
base=Path(__file__).resolve().parent;root=base.parents[1];source=base/'source'
sha=lambda p:hashlib.sha256(p.read_bytes()).hexdigest()
baseline=json.loads((base/'baseline.json').read_text())['files'];targets=['packages/model-adapter/src/server.ts','packages/model-adapter/test/request-guard.test.ts']
check={'baselineCount':len(baseline),'actualDrift':[p for p,h in baseline.items() if sha(root/p)!=h],'unmodifiedCopyDrift':[p for p,h in baseline.items() if p not in targets and sha(source/p)!=h],'newPathConflicts':[p for p in targets if p not in baseline and (root/p).exists()]}
(base/'baseline-check.json').write_text(json.dumps(check,indent=2)+'\n')
if check['actualDrift'] or check['unmodifiedCopyDrift'] or check['newPathConflicts']:raise SystemExit(json.dumps(check))
(base/'candidate-pin.json').write_text(json.dumps({'files':{p:sha(source/p)for p in targets}},indent=2)+'\n')
full={str(p.relative_to(source)):sha(p)for p in sorted(source.rglob('*'))if p.is_file()and'.cache'not in p.relative_to(source).parts}
(base/'source-pin.json').write_text(json.dumps({'files':full},indent=2)+'\n')
patch=''
for p in targets:
    old=(root/p).read_text().splitlines(keepends=True)if(root/p).exists()else[]
    patch+=''.join(difflib.unified_diff(old,(source/p).read_text().splitlines(keepends=True),fromfile='a/'+p if old else'/dev/null',tofile='b/'+p))
(base/'candidate.patch').write_text(patch)
logs=['green-promise.log','related-final.log'];secret='synthetic-guard-error-secret'
scan={'logs':logs,'secretHits':[p for p in logs if secret in(base/p).read_text()],'unhandledHits':[p for p in logs if'Unhandled error'in(base/p).read_text()]}
(base/'finite-error-scan.json').write_text(json.dumps(scan,indent=2)+'\n')
print(json.dumps({**check,'targets':len(targets),'fullSource':len(full),'patchSha256':sha(base/'candidate.patch'),'candidatePinSha256':sha(base/'candidate-pin.json'),'finiteErrorScan':scan}))
