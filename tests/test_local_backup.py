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
                CREATE TABLE users (value TEXT);
                CREATE TABLE jobs (value TEXT);
                CREATE TABLE applications (value TEXT);
                CREATE TABLE saved_jobs (value TEXT);
                CREATE TABLE registration_requests (value TEXT);
                CREATE TABLE revoked_tokens (value TEXT);
            """)
            db.execute("INSERT INTO users VALUES ('fictional')")
        with sqlite3.connect(self.limits) as db:
            db.execute("CREATE TABLE request_limits (value TEXT)")
            db.execute("INSERT INTO request_limits VALUES ('fictional')")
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
