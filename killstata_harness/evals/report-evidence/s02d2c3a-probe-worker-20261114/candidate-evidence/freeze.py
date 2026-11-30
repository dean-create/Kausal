import difflib,hashlib,json
from pathlib import Path
b=Path(__file__).resolve().parent;root=b.parents[1];s=b/'source';sha=lambda p:hashlib.sha256(p.read_bytes()).hexdigest()
old=json.loads((b/'baseline.json').read_text())['files'];targets=['apps/gateway/src/workspaces.ts','apps/gateway/src/codex-home.ts','apps/gateway/src/worker.ts','apps/gateway/src/runtime-identity.ts','apps/gateway/test/runtime-identity.test.ts','apps/gateway/test/probe-paths.test.ts','apps/gateway/test/probe-home.test.ts','apps/gateway/test/probe-worker.test.ts']
check={'baselineCount':len(old),'actualDrift':[p for p,v in old.items()if sha(root/p)!=v],'unmodifiedCopyDrift':[p for p,v in old.items()if p not in targets and sha(s/p)!=v],'newPathConflicts':[p for p in targets if p not in old and(root/p).exists()]}
(b/'baseline-check.json').write_text(json.dumps(check,indent=2)+'\n')
if check['actualDrift']or check['unmodifiedCopyDrift']or check['newPathConflicts']:raise SystemExit(json.dumps(check))
(b/'candidate-pin.json').write_text(json.dumps({'files':{p:sha(s/p)for p in targets}},indent=2)+'\n')
full={str(p.relative_to(s)):sha(p)for p in sorted(s.rglob('*'))if p.is_file()and not({'.cache','node_modules'}&set(p.relative_to(s).parts))};(b/'source-before.json').write_text(json.dumps({'files':full},indent=2)+'\n')
patch=''
for p in targets:
 before=(root/p).read_text().splitlines(keepends=True)if(root/p).exists()else[];patch+=''.join(difflib.unified_diff(before,(s/p).read_text().splitlines(keepends=True),fromfile='a/'+p if before else'/dev/null',tofile='b/'+p))
(b/'candidate.patch').write_text(patch);print(json.dumps({**check,'targetCount':len(targets),'candidateSourceCount':len(full),'pinSha256':sha(b/'candidate-pin.json'),'patchSha256':sha(b/'candidate.patch')}))
