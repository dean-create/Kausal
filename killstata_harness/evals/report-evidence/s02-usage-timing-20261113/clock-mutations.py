"""Only owned copies are mutated; the real clock source is hashed before/after."""
from pathlib import Path
import hashlib
import json
import shutil
import subprocess
import tempfile

root = Path(__file__).resolve().parents[3]
evidence = Path(__file__).resolve().parent
source = root / "apps/gateway/src/circuit.ts"
test = root / "apps/gateway/test/usage-timing.test.ts"
original = source.read_text()
digest = hashlib.sha256(source.read_bytes()).hexdigest()
cases = [
    ("tail", "    this.advance(st)\n    return { turnId: st.turnId", "    return { turnId: st.turnId", "结束前不足tick"),
    ("duplicate-begin", "    if (prev?.turnId === turnId) return\n", "", "重复turn.started"),
]
results = []
for name, old, new, pattern in cases:
    assert original.count(old) == 1
    with tempfile.TemporaryDirectory(prefix="clock-mutation-", dir=root / ".cache") as tmp:
        base = Path(tmp)
        (base / "src").mkdir(); (base / "test").mkdir()
        (base / "src/circuit.ts").write_text(original.replace(old, new).replace('"../../../packages/contract/src"', json.dumps(str(root / "packages/contract/src"))))
        shutil.copyfile(test, base / "test/usage-timing.test.ts")
        r = subprocess.run([shutil.which("bun"), "--no-env-file", "test", str(base / "test/usage-timing.test.ts"), "--test-name-pattern", pattern], capture_output=True, text=True, cwd=root)
        (evidence / f"mutation-{name}.log").write_text(r.stdout + r.stderr)
        results.append({"mutation": name, "exitCode": r.returncode, "caught": r.returncode != 0 and "1 fail" in r.stderr})
assert hashlib.sha256(source.read_bytes()).hexdigest() == digest
(evidence / "clock-mutations.json").write_text(json.dumps({"sourceSha256": digest, "sourceUnchanged": True, "results": results}, indent=2) + "\n")
print(json.dumps(results))
assert all(r["caught"] for r in results)
