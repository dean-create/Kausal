"""Run an authorized offline test command and retain its exact command/source pins."""
from pathlib import Path
import hashlib
import json
import subprocess
import sys
import time

root = Path(__file__).resolve().parent.parent
label, tree, *selection = sys.argv[1:]
directory = root / tree


def sources():
    return {str(p.relative_to(directory)): hashlib.sha256(p.read_bytes()).hexdigest()
            for p in sorted(directory.rglob("*"))
            if p.is_file() and "__pycache__" not in p.parts and p.suffix != ".pyc"}


before = sources()
command = ["/Users/cw/.killstata-harness/runtime/venv/bin/python", "-B", "-m", "pytest",
           *selection, "-q", "-p", "no:cacheprovider"]
environment = {"HOME": str(root / "home"), "TMPDIR": str(root / "tmp"), "PATH": "/usr/bin:/bin",
               "PYTHONPATH": str(directory / "engine/src"), "PYTHONDONTWRITEBYTECODE": "1"}
start = time.monotonic()
with (root / "evidence" / (label + ".log")).open("w") as output:
    run = subprocess.run(command, cwd=directory / "engine", env=environment,
                         stdout=output, stderr=subprocess.STDOUT)
after = sources()
evidence = root / "evidence"
for suffix, value in (("before", before), ("after", after)):
    (evidence / (label + "-" + suffix + "-sources.json")).write_text(json.dumps(value, indent=2) + "\n")
record = {"command": command, "cwd": str(directory / "engine"), "env": environment,
          "exit": run.returncode, "processElapsedSeconds": time.monotonic() - start,
          "sourceCount": len(before),
          "sourceDrift": sorted(k for k in before.keys() | after.keys() if before.get(k) != after.get(k))}
(evidence / (label + "-command.json")).write_text(json.dumps(record, indent=2) + "\n")
print(json.dumps(record))
sys.exit(run.returncode)
