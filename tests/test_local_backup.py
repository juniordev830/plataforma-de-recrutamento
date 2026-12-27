import hashlib
import json
import os
import pathlib
import sqlite3
import subprocess
import tempfile
import unittest

SCRIPT = pathlib.Path(__file__).resolve().parents[1] / "scripts" / "local_backup.py"


class LocalBackup(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = pathlib.Path(self.temp.name)
        self.data = self.root / "data.sqlite"
        self.limits = self.root / "limits.sqlite"
        with sqlite3.connect(self.data) as db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE,
      password TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'candidate',
      companyName TEXT,
      createdAt TEXT DEFAULT CURRENT_TIMESTAMP
    );
                CREATE TABLE IF NOT EXISTS jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      company TEXT NOT NULL,
      location TEXT NOT NULL,
      type TEXT NOT NULL,
      typeLabel TEXT NOT NULL,
      description TEXT NOT NULL,
      short TEXT,
      createdAt TEXT DEFAULT CURRENT_TIMESTAMP
    );
                CREATE TABLE IF NOT EXISTS applications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      userId INTEGER NOT NULL,
      jobId INTEGER NOT NULL,
      jobTitle TEXT NOT NULL,
      company TEXT NOT NULL,
      name TEXT NOT NULL,
      email TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'em_analise',
      createdAt TEXT DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (userId) REFERENCES users(id)
    );
                CREATE TABLE IF NOT EXISTS registration_requests (
    email TEXT PRIMARY KEY,
    nonce TEXT NOT NULL,
    expiresAt INTEGER NOT NULL,
    nextAttempt INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    sent INTEGER NOT NULL DEFAULT 0
  );
                CREATE TABLE IF NOT EXISTS revoked_tokens (
    digest TEXT PRIMARY KEY,
    expiresAt INTEGER NOT NULL
  );
                CREATE TABLE IF NOT EXISTS saved_jobs (
      userId INTEGER NOT NULL,
      jobId INTEGER NOT NULL,
      createdAt TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (userId, jobId),
      FOREIGN KEY (userId) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (jobId) REFERENCES jobs(id) ON DELETE CASCADE
    );
            """)
            db.execute("INSERT INTO users (name,email,password) VALUES ('fictional','fixture@example.invalid','placeholder')")
        with sqlite3.connect(self.limits) as db:
            db.execute("CREATE TABLE request_limits (key TEXT PRIMARY KEY, attempts INTEGER NOT NULL, expires INTEGER NOT NULL)")
            db.execute("INSERT INTO request_limits VALUES ('fictional',1,123)")
        self.before = [p.read_bytes() for p in (self.data, self.limits)]

    def run_cli(self, *args, success=True):
        result = subprocess.run(
            ["python3", str(SCRIPT), *map(str, args)], capture_output=True, text=True)
        self.assertEqual(result.returncode == 0, success, result.stderr)
        self.assertEqual([p.read_bytes() for p in (self.data, self.limits)], self.before)
        return result

    def test_backup_restore_and_no_overwrite(self):
        backup, restored = self.root / "backup", self.root / "restored"
        self.run_cli("backup", self.data, self.limits, backup)
        self.run_cli("restore", backup, restored)
        for name, expected in zip(("database.sqlite", "limits.sqlite"), self.before):
            self.assertEqual((restored / name).read_bytes(), expected)
            if os.name == "posix":
                self.assertEqual((restored / name).stat().st_mode & 0o077, 0)
        self.run_cli("backup", self.data, self.limits, backup, success=False)
        self.run_cli("restore", backup, restored, success=False)
        self.assertEqual((restored / "database.sqlite").read_bytes(), self.before[0])

    def test_restore_cannot_change_backup_directory_structure(self):
        backup = self.root / "backup"
        self.run_cli("backup", self.data, self.limits, backup)
        before = {p.name: p.read_bytes() for p in backup.iterdir()}
        # A restore inside the source would invalidate its strict member set.
        self.run_cli("restore", backup, backup / "restored", success=False)
        self.assertEqual({p.name: p.read_bytes() for p in backup.iterdir()}, before)
        if os.name == "posix":
            alias = self.root / "backup-alias"
            alias.symlink_to(backup, target_is_directory=True)
            self.run_cli("restore", backup, alias / "restored", success=False)
            self.assertEqual({p.name: p.read_bytes() for p in backup.iterdir()}, before)
        self.run_cli("verify", backup)
        self.run_cli("restore", backup, self.root / "restored")

    def test_verify_backup_without_writes(self):
        backup = self.root / "backup"
        self.run_cli("backup", self.data, self.limits, backup)
        before = {p.name: (p.read_bytes(), p.stat().st_mtime_ns) for p in backup.iterdir()}
        root_contents = set(self.root.iterdir())
        self.run_cli("verify", backup)
        self.assertEqual(set(self.root.iterdir()), root_contents)
        self.assertEqual({p.name: (p.read_bytes(), p.stat().st_mtime_ns) for p in backup.iterdir()}, before)
        # Tampering, even with a structurally valid database, must be rejected.
        with sqlite3.connect(backup / "limits.sqlite") as db:
            db.execute("UPDATE request_limits SET attempts = 2")
        self.run_cli("verify", backup, success=False)
        self.assertEqual(set(self.root.iterdir()), root_contents)

    def test_manifest_rejects_ambiguous_version_and_duplicate_fields(self):
        backup, restored = self.root / "backup", self.root / "restored"
        self.run_cli("backup", self.data, self.limits, backup)
        manifest = backup / "manifest.json"
        original = json.loads(manifest.read_text())
        hashes = json.dumps(original["sha256"])
        for index, content in enumerate((
            json.dumps({"version": True, "sha256": original["sha256"]}),
            json.dumps({"version": 1.0, "sha256": original["sha256"]}),
            '{"version":1,"sha256":{"database.sqlite":"ignored",' + hashes[1:] + '}',
            '{"version":2,"version":1,"sha256":' + hashes + '}',
            '{"version":1,"sha256":' + hashes + ',"sha256":' + hashes + '}',
        )):
            with self.subTest(index=index):
                manifest.write_text(content)
                destination = restored.with_name(f"restored-{index}")
                self.run_cli("restore", backup, destination, success=False)
                self.assertFalse(destination.exists())
                self.run_cli("verify", backup, success=False)

    def test_rejects_database_with_expected_tables_but_missing_columns(self):
        with sqlite3.connect(self.data) as db:
            db.execute("ALTER TABLE jobs RENAME COLUMN title TO unrelated")
        self.before = [p.read_bytes() for p in (self.data, self.limits)]
        destination = self.root / "backup"
        result = self.run_cli("backup", self.data, self.limits, destination, success=False)
        self.assertFalse(destination.exists())
        self.assertNotIn("unrelated", result.stderr)

    def test_rejects_checksum_valid_restore_missing_limits_column(self):
        backup, restored = self.root / "backup", self.root / "restored"
        self.run_cli("backup", self.data, self.limits, backup)
        altered = backup / "limits.sqlite"
        with sqlite3.connect(altered) as db:
            db.execute("ALTER TABLE request_limits RENAME COLUMN expires TO unrelated")
        manifest = backup / "manifest.json"
        meta = json.loads(manifest.read_text())
        meta["sha256"]["limits.sqlite"] = hashlib.sha256(altered.read_bytes()).hexdigest()
        manifest.write_text(json.dumps(meta))
        self.run_cli("restore", backup, restored, success=False)
        self.assertFalse(restored.exists())

    def test_tampered_backup_never_restored(self):
        backup, restored = self.root / "backup", self.root / "restored"
        self.run_cli("backup", self.data, self.limits, backup)
        with (backup / "database.sqlite").open("ab") as handle:
            handle.write(b"tampered")
        self.run_cli("restore", backup, restored, success=False)
        self.assertFalse(restored.exists())

    @unittest.skipUnless(os.name == "posix", "requires POSIX hard links")
    def test_reject_hard_linked_database_and_manifest(self):
        backup, restored = self.root / "backup", self.root / "restored"
        alias = self.root / "alias.sqlite"
        for source in (self.data, self.limits):
            with self.subTest(source=source.name):
                os.link(source, alias)
                self.run_cli("backup", self.data, self.limits, backup, success=False)
                self.assertFalse(backup.exists())
                alias.unlink()
        self.run_cli("backup", self.data, self.limits, backup)
        # Even a checksum-valid backup must not come from an aliased file.
        for name in ("database.sqlite", "limits.sqlite", "manifest.json"):
            with self.subTest(name=name):
                os.link(backup / name, alias)
                self.run_cli("restore", backup, restored, success=False)
                self.assertFalse(restored.exists())
                alias.unlink()
        self.run_cli("restore", backup, restored)

    def test_reject_unclean_and_link_sources(self):
        journal = self.root / "data.sqlite-wal"
        journal.write_bytes(b"unclean")
        dest = self.root / "backup"
        self.run_cli("backup", self.data, self.limits, dest, success=False)
        self.assertFalse(dest.exists())
        journal.unlink()
        if os.name == "posix":
            link = self.root / "link.sqlite"
            link.symlink_to(self.data)
            self.run_cli("backup", link, self.limits, dest, success=False)
            self.assertFalse(dest.exists())


if __name__ == "__main__":
    unittest.main()
