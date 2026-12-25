const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'recruitment-seed-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function initialize(dir, mode, seed, overrides = {}) {
  const env = {
    ...process.env, NODE_ENV: mode, JWT_SECRET: 'synthetic-fixture-only-secret-0123456789',
    DATABASE_DIR: dir, DATABASE_PATH: path.join(dir, 'test.sqlite'),
    RATE_LIMIT_DATABASE_PATH: path.join(dir, 'limits.sqlite'), ...overrides
  };
  delete env.SEED_DEMO_JOBS;
  if (seed !== undefined) env.SEED_DEMO_JOBS = seed;
  return spawnSync(process.execPath, ['-e', `
    if (process.platform !== 'win32') process.umask(0);
    const { app, db, initializeDatabase } = require('./server');
    (async () => {
      await initializeDatabase();
      const jobs = await new Promise((resolve, reject) =>
        db.all('SELECT title FROM jobs ORDER BY id', (error, rows) => error ? reject(error) : resolve(rows)));
      if (process.env.NODE_ENV !== 'production') {
        const server = app.listen(0, '127.0.0.1');
        await new Promise((resolve, reject) => {
          server.once('listening', resolve);
          server.once('error', reject);
        });
        const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/jobs');
        require('node:assert/strict').equal(response.status, 200);
        const publicJobs = await response.json();
        require('node:assert/strict').deepEqual(publicJobs.map(job => job.title).sort(), jobs.map(job => job.title).sort());
        await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      }
      console.log('SEED_RESULT:' + JSON.stringify(jobs));
      await app.locals.rateStore.close();
      await new Promise((resolve, reject) => db.close(error => error ? reject(error) : resolve()));
    })().catch(error => { console.error(error.message); process.exitCode = 1; });
  `], { env, cwd: path.join(__dirname, '..'), encoding: 'utf8', timeout: 20000 });
}

function jobs(result) {
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout.split('\n').find(line => line.startsWith('SEED_RESULT:')).slice(12));
}

test('production starts with empty catalog, never with fictional jobs', t => {
  assert.deepEqual(jobs(initialize(fixture(t), 'production')), []);
});

test('local operator can start without illustrative vacancies', t => {
  assert.deepEqual(jobs(initialize(fixture(t), 'development', 'false')), []);
});

test('local demo default is preserved on restart and disabling never deletes data', t => {
  const dir = fixture(t);
  const before = jobs(initialize(dir, 'development'));
  assert.equal(before.length, 4);
  assert.deepEqual(jobs(initialize(dir, 'development', 'true')), before);
  assert.deepEqual(jobs(initialize(dir, 'development', 'false')), before);
});

test('invalid option and production demo opt-in fail before creating database', t => {
  for (const [mode, value] of [['production', 'true'], ['development', 'typo']]) {
    const dir = fixture(t);
    const result = initialize(dir, mode, value);
    assert.ifError(result.error);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /SEED_DEMO_JOBS/);
    assert.deepEqual(fs.readdirSync(dir), []);
  }
});

test('new personal and rate-limit databases are private even with a permissive inherited umask', { skip: process.platform === 'win32' }, t => {
  const dir = fixture(t);
  jobs(initialize(dir, 'development'));
  for (const name of ['test.sqlite', 'limits.sqlite']) {
    assert.equal(fs.statSync(path.join(dir, name)).mode & 0o077, 0, name);
  }
});

test('offline snapshot of actual app databases restores the catalog without modifying source', t => {
  const dir = fixture(t);
  const before = jobs(initialize(dir, 'development'));
  const db = path.join(dir, 'test.sqlite');
  const quotas = path.join(dir, 'limits.sqlite');
  const source = [fs.readFileSync(db), fs.readFileSync(quotas)];
  const backup = path.join(dir, 'backup');
  const restored = path.join(dir, 'restored');
  const script = path.join(__dirname, '..', 'scripts', 'local_backup.py');
  for (const args of [['backup', db, quotas, backup], ['restore', backup, restored]]) {
    const result = spawnSync(process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3'), [script, ...args], { encoding: 'utf8', timeout: 20000 });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
  }
  assert.deepEqual(fs.readFileSync(db), source[0]);
  assert.deepEqual(fs.readFileSync(quotas), source[1]);
  assert.deepEqual(fs.readFileSync(path.join(restored, 'database.sqlite')), source[0]);
  assert.deepEqual(fs.readFileSync(path.join(restored, 'limits.sqlite')), source[1]);
  // Reopen the restored data using the actual server's custom fixture paths.
  fs.renameSync(path.join(restored, 'database.sqlite'), path.join(restored, 'test.sqlite'));
  assert.deepEqual(jobs(initialize(restored, 'development', 'false')), before);
});

test('startup rejects shared data/rate paths and SQLite sidecar names before writing', t => {
  for (const name of ['test.sqlite', 'test.sqlite-journal', 'test.sqlite-wal', 'test.sqlite-shm']) {
    const dir = fixture(t);
    const result = initialize(dir, 'development', 'false', {
      RATE_LIMIT_DATABASE_PATH: path.join(dir, name)
    });
    assert.ifError(result.error);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /bancos SQLite distintos|destinos SQLite/);
    assert.deepEqual(fs.readdirSync(dir), []);
  }
});

test('startup refuses linked SQLite files and sidecars without changing their targets', { skip: process.platform === 'win32' }, t => {
  for (const name of ['test.sqlite', 'limits.sqlite', 'test.sqlite-journal', 'limits.sqlite-wal']) {
    for (const link of [fs.symlinkSync, fs.linkSync]) {
      const dir = fixture(t);
      const original = path.join(dir, 'original.sqlite');
      // A valid synthetic database, never a real personal file.
      jobs(initialize(dir, 'development', 'false'));
      fs.renameSync(path.join(dir, 'test.sqlite'), original);
      const target = path.join(dir, name);
      fs.rmSync(target, { force: true });
      link(original, target);
      const before = fs.readFileSync(original);
      const entries = fs.readdirSync(dir).sort();
      const result = initialize(dir, 'development', 'false');
      assert.ifError(result.error);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /destinos SQLite/);
      assert.deepEqual(fs.readFileSync(original), before);
      assert.deepEqual(fs.readdirSync(dir).sort(), entries);
      assert.equal(fs.statSync(original).ino, fs.statSync(target).ino);
    }
  }
});

test('memory-only SQLite sentinel is not normalized into an on-disk database', t => {
  for (const field of ['DATABASE_PATH', 'RATE_LIMIT_DATABASE_PATH']) {
    const dir = fixture(t);
    const result = initialize(dir, 'development', 'false', { [field]: ':memory:' });
    assert.ifError(result.error);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /destinos SQLite/);
    assert.deepEqual(fs.readdirSync(dir), []);
  }
});
