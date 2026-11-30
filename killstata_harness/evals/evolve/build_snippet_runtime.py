"""Export only the fixed public dependencies needed by the S12 merge example.

Run inside the operator-selected, pinned local base image. The archive is fed
to the operator's Docker import outside this process.
"""
import gzip
import io
import pathlib
import posixpath
import re
import subprocess
import sys
import sysconfig
import tarfile

ROOT = "opt/killstata/runtime/venv"
DISTRIBUTIONS = ("numpy", "pandas", "python_dateutil", "tzdata")
PACKAGES = ("numpy", "numpy.libs", "pandas", "dateutil", "tzdata")


def tree(source, target, *, skip=()):
    root = source.resolve()
    for file in sorted(source.rglob("*")):
        relative = file.relative_to(source)
        if file.is_file() and not any(part in ("__pycache__", *skip) for part in relative.parts):
            if not file.resolve().is_relative_to(root):
                raise ValueError("public package contains an external link")
            yield target + "/" + relative.as_posix(), file


def public_files():
    version = f"python{sys.version_info.major}.{sys.version_info.minor}"
    stdlib = pathlib.Path(sysconfig.get_path("stdlib"))
    site = pathlib.Path(sysconfig.get_path("purelib"))
    if not (sys.platform == "linux" and sys.prefix == "/" + ROOT and stdlib.is_dir() and site.is_dir()):
        raise ValueError("unsupported runtime source")
    files = {ROOT + "/bin/python": pathlib.Path(sys.executable), "usr/bin/env": pathlib.Path("/usr/bin/env")}
    files.update((name, file) for name, file in tree(stdlib, ROOT + "/lib/" + version, skip=("site-packages", "tkinter"))
                 if not file.name.startswith("_tkinter."))
    original = pathlib.Path(sys.base_prefix) / "lib"
    for lib in original.glob(f"lib{version}.so*"):
        files[ROOT + "/lib/" + lib.name] = lib
    for name in PACKAGES:
        directory = site / name
        if not directory.is_dir() or directory.is_symlink():
            raise ValueError("missing public runtime package")
        files.update(tree(directory, ROOT + "/lib/" + version + "/site-packages/" + name))
    for name in DISTRIBUTIONS:
        matches = sorted(site.glob(name + "-*.dist-info"))
        if len(matches) != 1:
            raise ValueError("ambiguous public distribution")
        files.update(tree(matches[0], ROOT + "/lib/" + version + "/site-packages/" + matches[0].name))

    for location in sorted({file.resolve() for name, file in files.items() if name.endswith(("/python", "/env")) or re.search(r"\.so(?:\.|$)", file.name)}):
        linked = subprocess.run(["/usr/bin/ldd", str(location)], capture_output=True, text=True, timeout=5, check=True)
        if "not found" in linked.stdout:
            raise ValueError("missing linked dependency: " + location.name + " " + ",".join(line.split()[0] for line in linked.stdout.splitlines() if "not found" in line))
        for line in linked.stdout.splitlines():
            values = line.split("=>", 1)[-1].strip().split()
            if not values or not values[0].startswith("/"):
                continue
            lib = pathlib.Path(posixpath.normpath(values[0]))
            if lib.is_relative_to(stdlib.parent.parent):
                relative = lib.relative_to(stdlib.parent.parent)
                if relative.parts[0] != "lib" or not lib.resolve().is_relative_to(stdlib.parent.parent.resolve()):
                    raise ValueError("unexpected Python runtime dependency")
                files[ROOT + "/" + relative.as_posix()] = lib
                continue
            if lib.is_relative_to(site):
                if ROOT + "/lib/" + version + "/site-packages/" + lib.relative_to(site).as_posix() not in files:
                    raise ValueError("unexpected package dependency: " + lib.relative_to(site).as_posix())
                continue
            if not any(lib.is_relative_to(folder) for folder in ("/lib", "/lib64", "/usr/lib")) or not any(lib.resolve().is_relative_to(folder) for folder in ("/lib", "/lib64", "/usr/lib")):
                raise ValueError("unexpected linked dependency")
            files[lib.as_posix().lstrip("/")] = lib
    return files


def export(destination):
    files = public_files()
    generated = {"etc/passwd": b"worker:x:1000:1000:S12 worker:/work:/usr/bin/env\n", "etc/group": b"worker:x:1000:\n"}
    directories = {"app", "work", "tmp", "proc", "sys", "dev"}
    for name in (*files, *generated):
        directories.update(parent.as_posix() for parent in pathlib.PurePosixPath(name).parents if parent.as_posix() != ".")
    with gzip.GzipFile(fileobj=destination, mode="wb", mtime=0) as compressed, tarfile.open(fileobj=compressed, mode="w|") as archive:
        for name in sorted(directories):
            entry = tarfile.TarInfo(name); entry.type = tarfile.DIRTYPE; entry.mode = 0o755
            archive.addfile(entry)
        for name in sorted(set(files) | set(generated)):
            raw = generated[name] if name in generated else files[name].read_bytes()
            entry = tarfile.TarInfo(name); entry.size = len(raw)
            entry.mode = 0o755 if name in files and files[name].stat().st_mode & 0o111 else 0o644
            archive.addfile(entry, io.BytesIO(raw))


if __name__ == "__main__":
    export(sys.stdout.buffer)
