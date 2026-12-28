# 职责：在本目录独占封存法律出题与独审规则，重跑只校验，不改工作区或已发布版本。
import hashlib
import os
import tarfile
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
PROJECT = HERE.parent
ROOT = PROJECT.parents[1]
AUTHOR = PROJECT / "skills/legal"


def inputs():
    for folder in (AUTHOR, ROOT / "toolSkills/ale-legal-pre-submit-audit"):
        if not folder.is_dir() or folder.is_symlink():
            raise ValueError(folder)
        for item in folder.rglob("*"):
            if item.is_symlink():
                raise ValueError(item)
            if item.is_file():
                yield item
    for name in ("AGENTS.md", "README.md"):
        yield PROJECT / name
    for optional in ("Agent精简操作与实验指南.md", "GOAL.md"):
        path = PROJECT / optional
        if path.is_file() and not path.is_symlink():
            yield path


def verify(path, files):
    with tarfile.open(path, "r:gz") as archive:
        if archive.getnames() != list(files):
            raise ValueError("归档文件集与工作区不同，请检查版本")
        for name, source in files.items():
            if archive.extractfile(name).read() != source.read_bytes():
                raise ValueError(f"同版内容有变，请另立版本：{name}")
    return hashlib.sha256(path.read_bytes()).hexdigest()


def main():
    lines = (AUTHOR / "SKILL.md").read_text(encoding="utf-8").splitlines()
    version, = [line.split('"')[1] for line in lines if line.startswith("  version:")]
    if not all(part.isdecimal() for part in version.split(".")):
        raise ValueError(version)
    files = {str(p.relative_to(ROOT)): p for p in sorted(inputs())}
    if any(p.is_symlink() or not p.is_file() for p in files.values()):
        raise ValueError("仅能归档普通文件")
    target = HERE / f"legal-{version}.tar.gz"
    manifest = HERE / (target.name + ".sha256")
    if not target.exists() and not manifest.exists():
        with tempfile.TemporaryDirectory(dir=HERE) as staging:
            temp = Path(staging) / target.name
            with tarfile.open(temp, "x:gz") as archive:
                for name, source in files.items():
                    archive.add(source, arcname=name, recursive=False)
            digest = verify(temp, files)
            check = Path(staging) / manifest.name
            check.write_text(f"{digest}  {target.name}\n", encoding="ascii")
            os.link(temp, target)
            try:
                os.link(check, manifest)
            except OSError:
                target.unlink()
                raise
    digest = verify(target, files)
    if manifest.read_text(encoding="ascii") != f"{digest}  {target.name}\n":
        raise ValueError("归档校验和不符")
    print(digest, target.name)


if __name__ == "__main__":
    main()
