"""Create an exact-commit, allowlisted, offline source archive (not npm publication)."""
import argparse
import json
from pathlib import Path
import re
import subprocess

ROOT = Path(__file__).resolve().parent.parent
FILES = (
    ".env.example", ".gitignore", ".github/workflows/ci.yml",
    ".github/workflows/interface-chrome.yml", ".github/workflows/security.yml",
    ".vscode/tasks.json", ".vscode/mcp.json", "README.md", "VSCODE_SETUP.md", "package.json", "package-lock.json",
    "server.js", "index.html", "bearer-auth.js", "rate-limits.js", "registration.js",
    "transport-security.js", "database-paths.js", "playwright.config.cjs",
    "docs/AUDITORIA_E_PLANO_DE_MELHORIAS.md", "docs/BACKUP_LOCAL.md",
    "docs/BANCO_DE_DADOS.md", "docs/ENGENHARIA_REVERSA.md", "docs/GUIA_DE_VALIDACAO.md",
    "docs/PROVISIONAMENTO.md", "docs/RATE_LIMITING.md", "docs/TECNICO.md",
    "docs/arquitetura.md", "docs/guia-de-uso.md",
    "docs/specs/evitar-envio-duplicado.md", "docs/specs/recuperar-confirmacao-candidatura.md",
    "scripts/local_backup.py", "scripts/package_source.py",
    "e2e/recruitment.spec.js", "tests/api.test.js", "tests/bearer-auth.test.js",
    "tests/demo-seed.test.js", "tests/documentation.test.js", "tests/frontend.test.js",
    "tests/rate-limits.test.js", "tests/test_local_backup.py",
    "tests/transport-security.test.js", "tests/verified-registration.test.js",
)


def git(*args):
    return subprocess.check_output(["git", "-C", str(ROOT), *args])


def package(output_dir):
    commit = git("rev-parse", "HEAD").decode().strip()
    version = json.loads(git("show", f"{commit}:package.json"))["version"]
    if not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", version):
        raise ValueError("Expected numeric release version")
    # Disallow symlinks, submodules, directories and missing paths in the manifest.
    entries = git("ls-tree", "-z", commit, "--", *FILES).split(b"\0")
    paths = {}
    for entry in filter(None, entries):
        metadata, name = entry.split(b"\t", 1)
        mode, kind, _ = metadata.split()
        paths[name.decode()] = (mode, kind)
    if set(paths) != set(FILES) or any(mode not in (b"100644", b"100755") or kind != b"blob"
                                      for mode, kind in paths.values()):
        raise ValueError("Source manifest does not match regular tracked files")
    prefix = f"plataforma-de-recrutamento-{version}-{commit[:12]}"
    data = git("archive", "--format=tar.gz", f"--prefix={prefix}/", commit, "--", *FILES)
    target = Path(output_dir) / f"{prefix}.tar.gz"
    with target.open("xb") as stream:
        stream.write(data)
    return target


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output_dir", help="Existing directory outside the source checkout")
    print(package(parser.parse_args().output_dir))
