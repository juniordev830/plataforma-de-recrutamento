"""Offline local SQLite snapshot/restore; never replace an existing directory."""
import argparse
from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import shutil
import sqlite3
import stat
import sys

TABLES = {
    "database.sqlite": {"users", "jobs", "applications", "saved_jobs",
                        "registration_requests", "revoked_tokens"},
    "limits.sqlite": {"request_limits"},
}
# Required columns used by the current application, not an exact schema dump.
# Allow additional columns for compatible local migrations.
COLUMNS = {
    "users": "id name email password role companyName createdAt",
    "jobs": "id title company location type typeLabel description short createdAt",
    "applications": "id userId jobId jobTitle company name email status createdAt",
    "saved_jobs": "userId jobId createdAt",
    "registration_requests": "email nonce expiresAt nextAttempt attempts sent",
    "revoked_tokens": "digest expiresAt",
    "request_limits": "key attempts expires",
}
MANIFEST = "manifest.json"


def checksum(path):
    with path.open("rb") as handle:
        return hashlib.file_digest(handle, "sha256").hexdigest()


def regular_unaliased(path):
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise ValueError("Arquivo deve ser regular e sem links físicos ou simbólicos.")
    return info


def validate(path, name):
    regular_unaliased(path)
    if any(os.path.lexists(str(path) + suffix) for suffix in ("-wal", "-shm", "-journal")):
        raise ValueError("SQLite com arquivos auxiliares: encerre a aplicação corretamente.")
    # Only use immutable mode after confirming no sidecars, and only offline.
    uri = path.resolve().as_uri() + "?mode=ro&immutable=1"
    with closing(sqlite3.connect(uri, uri=True)) as db:
        if db.execute("PRAGMA quick_check").fetchall() != [("ok",)]:
            raise ValueError("Integridade SQLite inválida.")
        if db.execute("PRAGMA foreign_key_check").fetchone() is not None:
            raise ValueError("Referências SQLite inválidas.")
        tables = {row[0] for row in db.execute(
            "SELECT name FROM sqlite_master WHERE type='table'")}
        if not TABLES[name] <= tables or TABLES[("limits.sqlite" if name == "database.sqlite"
                                                else "database.sqlite")] & tables:
            raise ValueError("Banco não corresponde ao tipo esperado.")
        for table in TABLES[name]:
            # Bind table names even though the current allowlist is constant.
            actual = {row[0].casefold() for row in db.execute("SELECT name FROM pragma_table_info(?)", (table,))}
            required = {column.casefold() for column in COLUMNS[table].split()}
            if not required <= actual:
                raise ValueError("Banco não possui as colunas mínimas exigidas.")


def copy_private(source, dest):
    # O_EXCL rejects an existing file including symlinks. The output directory
    # was exclusively created by this process inside a trusted private parent.
    fd = os.open(dest, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "wb") as out, source.open("rb") as src:
        shutil.copyfileobj(src, out)
        out.flush()
        os.fsync(out.fileno())


def originals(sources):
    if sources["database.sqlite"].resolve() == sources["limits.sqlite"].resolve():
        raise ValueError("Informe dois bancos distintos.")
    for name, path in sources.items():
        validate(path, name)
    return {name: checksum(path) for name, path in sources.items()}


def publish(sources, expected, destination, *, manifest):
    destination.mkdir(mode=0o700)  # exclusive; never replace existing paths
    try:
        for name, path in sources.items():
            copy_private(path, destination / name)
            validate(destination / name, name)
            if checksum(destination / name) != expected[name]:
                raise ValueError("Cópia divergente.")
        if originals(sources) != expected:
            raise ValueError("Origem alterada durante a operação.")
        if manifest:
            data = json.dumps({"version": 1, "sha256": expected},
                              sort_keys=True, indent=2).encode() + b"\n"
            fd = os.open(destination / MANIFEST, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(fd, "wb") as out:
                out.write(data)
                out.flush()
                os.fsync(out.fileno())
    except BaseException:
        shutil.rmtree(destination)
        raise


def unique_fields(pairs):
    record = {}
    for key, value in pairs:
        if key in record:
            raise ValueError("Manifesto contém chaves repetidas.")
        record[key] = value
    return record


def verify_backup(folder):
    if folder.is_symlink() or not folder.is_dir() or set(p.name for p in folder.iterdir()) != set(TABLES) | {MANIFEST}:
        raise ValueError("Backup incompleto ou com arquivos inesperados.")
    meta = folder / MANIFEST
    if regular_unaliased(meta).st_size > 2048:
        raise ValueError("Manifesto inválido.")
    with meta.open("rb") as stream:
        raw = stream.read(2049)
    if len(raw) > 2048:
        raise ValueError("Manifesto inválido.")
    record = json.loads(raw.decode("utf-8"), object_pairs_hook=unique_fields)
    if not isinstance(record, dict) or type(record.get("version")) is not int:
        raise ValueError("Versão do manifesto inválida.")
    sources = {name: folder / name for name in TABLES}
    expected = originals(sources)
    if record != {"version": 1, "sha256": expected}:
        raise ValueError("Manifesto ou hashes divergentes.")
    return sources, expected


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="operation", required=True)
    backup = sub.add_parser("backup")
    for arg in ("database", "limits", "destination"):
        backup.add_argument(arg, type=Path)
    restore = sub.add_parser("restore")
    for arg in ("backup", "destination"):
        restore.add_argument(arg, type=Path)
    verify = sub.add_parser("verify")
    verify.add_argument("backup", type=Path)
    args = parser.parse_args()
    if os.name == "posix":
        previous = os.umask(0o777)
        os.umask(previous | 0o077)
    if args.operation == "backup":
        sources = dict(zip(TABLES, (args.database, args.limits)))
        expected = originals(sources)
    else:
        sources, expected = verify_backup(args.backup)
        if args.operation == "verify":
            print("Backup verificado; nenhum arquivo criado ou alterado.")
            return
    if args.operation == "restore":
        # Restoring inside the source would invalidate the strict member set.
        # Resolve parent aliases too; the backup and new output must be separate.
        if args.destination.resolve().is_relative_to(args.backup.resolve()):
            raise ValueError("Restauração deve ficar fora do diretório de backup.")
    publish(sources, expected, args.destination, manifest=args.operation == "backup")
    print("Operação concluída em diretório novo; bancos originais preservados.")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, RecursionError, sqlite3.Error):
        # Never emit absolute paths, SQL or personal data from exceptions.
        sys.exit("Operação recusada. Confira caminhos, integridade, manifesto e permissões.")
