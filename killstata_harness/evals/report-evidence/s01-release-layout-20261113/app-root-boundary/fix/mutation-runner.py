"""短暂撤销应用根 deny，运行真实回归，并在 finally 恢复产品文件原字节。"""
# 历史不合规流程仅供审计；禁止再在共享源码上运行变异。
raise SystemExit("Retired shared-source mutation; use isolated-config-mutation.ts instead")

import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess

evidence = Path(__file__).resolve().parent
root = evidence.parents[4]
source = root / "apps/gateway/src/codex-home.ts"
before = source.read_bytes()
needle = b"deniedRoots: [paths.data, paths.harnessRoot]"
assert before.count(needle) == 2
mutated = before.replace(needle, b"deniedRoots: [paths.data]")
target = evidence / "mutation"
target.mkdir(exist_ok=True)
summary = {"beforeSha256": hashlib.sha256(before).hexdigest(), "mutatedSha256": hashlib.sha256(mutated).hexdigest()}
try:
    source.write_bytes(mutated)
    env = dict(os.environ, KILLSTATA_APP_BOUNDARY_EVIDENCE_DIR=str(target))
    with (evidence / "mutation.log").open("wb") as log:
        run = subprocess.run([shutil.which("bun"), "--no-env-file", "test", "./packages/codex-client/test/tmp-app-boundary.test.ts"], cwd=root, env=env, stdout=log, stderr=subprocess.STDOUT, timeout=90)
    summary["exitCode"] = run.returncode
finally:
    assert source.read_bytes() == mutated, "Concurrent change detected; do not overwrite another owner"
    source.write_bytes(before)
    summary["restoredSha256"] = hashlib.sha256(source.read_bytes()).hexdigest()
    summary["restoredOriginalBytes"] = source.read_bytes() == before
    (evidence / "mutation-summary.json").write_text(json.dumps(summary, indent=2) + "\n")
assert summary["exitCode"] == 1
log = (evidence / "mutation.log").read_text()
assert "8 pass" in log and "4 fail" in log
assert summary["restoredOriginalBytes"]
print(json.dumps(summary))
