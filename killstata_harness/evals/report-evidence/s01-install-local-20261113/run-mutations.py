"""Mutate owned copies only; the product source is hashed before and after."""
from pathlib import Path
import hashlib
import json
import shutil
import subprocess
import tempfile

root = Path(__file__).resolve().parents[3]
evidence = Path(__file__).resolve().parent
source = root / "packages/launcher/src/install.ts"
test = root / "packages/launcher/test/install.test.ts"
before = hashlib.sha256(source.read_bytes()).hexdigest()
mutations = [
    ("research-root", '  if (within(data, root) || within(root, path.join(data, "workspaces"))) throw new Error("Install root cannot occupy research data or workspace directories")', "", "安装根不能占用", True),
    ("unknown-owner", '  if (existsSync(root) && !existsSync(marker) && readdirSync(root).length) throw new Error("Install root must be empty or owned by KillStata Harness")', "", "非空未知目录", False),
    ("cached-manifest", 'return verifyRelease(dir, { expectedManifestSha256: expected })', 'return verifyRelease(dir)', "已有版本清单字节改变", False),
]
results = []
for label, old, new, pattern, reorder in mutations:
    with tempfile.TemporaryDirectory(prefix="installer-mutation-", dir=root / ".cache") as tmp:
        base = Path(tmp)
        (base / "src").mkdir()
        (base / "test").mkdir()
        text = source.read_text()
        assert text.count(old) == 1, label
        text = text.replace(old, new).replace('"../../../scripts/release-manifest"', json.dumps(str(root / "scripts/release-manifest.ts")))
        (base / "src/install.ts").write_text(text)
        tests = test.read_text().replace('path.resolve(import.meta.dir, "../../..")', json.dumps(str(root))).replace('"../../../scripts/release"', json.dumps(str(root / "scripts/release.ts")))
        if reorder:
            tests = tests.replace('[f.dataRoot, f.base, path.parse(f.base).root, path.join(f.dataRoot, "workspaces/example/outputs")]', '[path.join(f.dataRoot, "workspaces/example/outputs"), f.dataRoot, f.base, path.parse(f.base).root]')
        (base / "test/install.test.ts").write_text(tests)
        r = subprocess.run([shutil.which("bun"), "--no-env-file", "test", str(base / "test/install.test.ts"), "--test-name-pattern", pattern], cwd=root, capture_output=True, text=True)
        (evidence / f"mutation-{label}.log").write_text(r.stdout + r.stderr)
        results.append({"mutation": label, "exitCode": r.returncode, "caught": r.returncode != 0 and "1 fail" in r.stderr})
assert hashlib.sha256(source.read_bytes()).hexdigest() == before
(evidence / "mutations.json").write_text(json.dumps({"sourceSha256": before, "sourceUnchanged": True, "results": results}, indent=2) + "\n")
print(json.dumps(results))
assert all(x["caught"] for x in results)
