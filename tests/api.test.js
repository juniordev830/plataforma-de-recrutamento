const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');

const serverPath = require.resolve('../server');
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'recruitment-api-test-'));
Object.assign(process.env, {
  JWT_SECRET: 'test-only-secret-key-with-at-least-32-characters',
  DATABASE_DIR: tempDir,
  DATABASE_PATH: path.join(tempDir, 'test.sqlite'),
  RATE_LIMIT_DATABASE_PATH: path.join(tempDir, 'limits.sqlite')
});

// Load the real entry point; only test data belongs in the temporary directory.
const { app, db, initializeDatabase, provisionCompany, resetAuthAttemptBuckets } = require(serverPath);

let server;
let baseUrl;

before(async () => {
  await initializeDatabase();
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  await app.locals.rateStore.close();
  await new Promise((resolve, reject) => db.close((error) => error ? reject(error) : resolve()));
  fs.rmSync(tempDir, { recursive: true, force: true });
});

async function request(route, options = {}) {
  return fetch(`${baseUrl}${route}`, {
    ...options,
    headers: { 'content-type': 'application/json', ...(options.headers || {}) }
  });
}

async function registerCandidate() {
  const email = `candidate-${randomUUID()}@example.com`;
  const response = await request('/api/register', {
    method: 'POST',
    body: JSON.stringify({ name: 'Test Candidate', email, password: 'strong-password-123', role: 'candidate' })
  });
  assert.equal(response.status, 201);
  return response.json();
}

async function candidateFixture() {
  const email = `saved-${randomUUID()}@example.com`;
  const id = await new Promise((resolve, reject) => {
    db.run('INSERT INTO users (name, email, password, role) VALUES (?, ?, ?, ?)',
      ['Saved Jobs Candidate', email, 'fixture-hash', 'candidate'],
      function (error) { error ? reject(error) : resolve(this.lastID); });
  });
  const token = jwt.sign({ id }, process.env.JWT_SECRET,
    { expiresIn: '1h', issuer: 'plataforma-de-recrutamento', audience: 'recruitment-api' });
  return { id, token };
}

test('server rejects the published example JWT secret before opening a database', () => {
  const result = spawnSync(process.execPath, [serverPath], {
    env: { ...process.env, JWT_SECRET: 'replace-with-a-random-secret-at-least-32-characters-long' },
    encoding: 'utf8',
    timeout: 5000
  });
  assert.ifError(result.error);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /JWT_SECRET.*valor de exemplo/);
});

test('SQLite enforces foreign-key constraints for applications', async () => {
  const pragma = await new Promise((resolve, reject) => {
    db.get('PRAGMA foreign_keys', (error, row) => error ? reject(error) : resolve(row));
  });
  assert.equal(pragma.foreign_keys, 1, 'foreign-key enforcement must be enabled on the connection');

  await assert.rejects(
    new Promise((resolve, reject) => {
      db.run(
        `INSERT INTO applications (userId, jobId, jobTitle, company, name, email)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [-999, 1, 'Orphan application', 'Example Co', 'Invalid User', 'orphan@example.com'],
        function (error) { error ? reject(error) : resolve(this.lastID); }
      );
    }),
    { code: 'SQLITE_CONSTRAINT_FOREIGNKEY' }
  );
});

test('API devolve erros JSON para payload malformado ou grande demais', async () => {
  const malformed = await request('/api/login', {
    method: 'POST',
    body: '{"email":'
  });
  assert.equal(malformed.status, 400);
  assert.match(malformed.headers.get('content-type') || '', /application\/json/);
  assert.match((await malformed.json()).message, /JSON inválido/);

  const oversized = await request('/api/login', {
    method: 'POST',
    body: JSON.stringify({ note: 'x'.repeat(1_100_000) })
  });
  assert.equal(oversized.status, 413);
  assert.match(oversized.headers.get('content-type') || '', /application\/json/);
  assert.match((await oversized.json()).message, /limite/);
});

test('HTML applies a strict hash-based Content Security Policy', async () => {
  const response = await request('/');
  assert.equal(response.status, 200);
  const policy = response.headers.get('content-security-policy') || '';
  assert.match(policy, /default-src 'none'/);
  assert.match(policy, /script-src 'self' 'sha256-[A-Za-z0-9+/=]+'/);
  assert.match(policy, /style-src 'self' 'sha256-[A-Za-z0-9+/=]+'/);
  assert.match(policy, /object-src 'none'/);
  assert.doesNotMatch(policy, /unsafe-inline|unsafe-eval/);
});

test('health endpoint reports that the API is running', async () => {
  const response = await request('/api/health');
  assert.equal(response.status, 200);
  assert.equal((await response.json()).ok, true);
});

test('job page and total use the same read snapshot during publication', async () => {
  const location = 'Local fictício snapshot';
  const add = title => new Promise((resolve, reject) => {
    db.run(
      'INSERT INTO jobs (title, company, location, type, typeLabel, description, short) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [title, 'Empresa fictícia', location, 'fulltime', 'Integral', 'Descrição fictícia', 'Resumo fictício'],
      error => error ? reject(error) : resolve()
    );
  });
  await add('Vaga inicial fictícia');
  const originalGet = db.get;
  const originalAll = db.all;
  // Force publication after the old separate COUNT and before SELECT.
  // A combined read observes both the inserted row and the resulting total.
  let published;
  db.get = function (sql, params, callback) {
    if (!sql.startsWith('SELECT COUNT(*) AS total FROM jobs')) return originalGet.call(this, sql, params, callback);
    published = new Promise((resolve, reject) => {
      originalGet.call(this, sql, params, (error, row) => {
        if (error) { callback(error); reject(error); return; }
        add('Vaga concorrente fictícia').then(() => {
          callback(null, row);
          resolve();
        }, reject);
      });
    });
  };
  db.all = function (sql, params, callback) {
    if (sql.startsWith('SELECT * FROM jobs') || sql.includes('WITH page AS (SELECT * FROM jobs')) {
      published ||= add('Vaga concorrente fictícia');
      published.then(() => originalAll.call(this, sql, params, callback), callback);
      return;
    }
    return originalAll.call(this, sql, params, callback);
  };
  const endpoint = '/api/jobs?' + new URLSearchParams({ location, limit: '5' });
  try {
    const response = await request(endpoint);
    assert.equal(response.status, 200);
    const jobs = await response.json();
    assert.equal(Number(response.headers.get('x-total-count')), jobs.length);
    assert.equal(jobs.length, 2);
  } finally {
    db.get = originalGet;
    db.all = originalAll;
  }
  // An empty page still carries the actual total, without a sentinel row.
  const empty = await request(endpoint + '&offset=5');
  assert.equal(empty.status, 200);
  assert.equal(Number(empty.headers.get('x-total-count')), 2);
  assert.deepEqual(await empty.json(), []);
});

test('jobs can be filtered by search text and employment type', async () => {
  const response = await request('/api/jobs?q=remoto&type=fulltime');
  assert.equal(response.status, 200);
  const jobs = await response.json();
  assert.ok(jobs.length > 0);
  assert.ok(jobs.every(job => job.type === 'fulltime' &&
    `${job.title} ${job.company} ${job.location}`.toLowerCase().includes('remoto')));

  const missing = await request('/api/jobs?q=__no_matching_job__');
  assert.deepEqual(await missing.json(), []);
  const unknownType = await request('/api/jobs?type=unknown');
  assert.equal(unknownType.status, 400);
  const duplicateParameter = await request('/api/jobs?q=remoto&q=dev');
  assert.equal(duplicateParameter.status, 400);
  const tooLong = await request(`/api/jobs?q=${'x'.repeat(121)}`);
  assert.equal(tooLong.status, 400);
});

test('jobs support location filters and bounded pagination metadata', async () => {
  const response = await request('/api/jobs?location=remoto&limit=1&offset=0');
  assert.equal(response.status, 200);
  const jobs = await response.json();
  assert.equal(jobs.length, 1);
  assert.equal(response.headers.get('x-page-limit'), '1');
  assert.equal(response.headers.get('x-page-offset'), '0');
  assert.ok(Number(response.headers.get('x-total-count')) >= 1);
  assert.ok(jobs[0].location.toLowerCase().includes('remoto'));

  const invalidLimit = await request('/api/jobs?limit=101');
  assert.equal(invalidLimit.status, 400);
  const invalidOffset = await request('/api/jobs?offset=-1');
  assert.equal(invalidOffset.status, 400);
  const missingLocation = await request('/api/jobs?location=__no_location__');
  assert.deepEqual(await missingLocation.json(), []);
  assert.equal(missingLocation.headers.get('x-total-count'), '0');
});

test('job publication order is selectable before filtering pagination', async () => {
  for (const title of ['Primeira vaga fictícia', 'Segunda vaga fictícia', 'Terceira vaga fictícia']) {
    await new Promise((resolve, reject) => {
      db.run(
        'INSERT INTO jobs (title, company, location, type, typeLabel, description, short) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [title, 'Empresa fictícia SEO', 'Campus fictício', 'fulltime', 'Integral', 'Descrição fictícia', 'Resumo fictício'],
        error => error ? reject(error) : resolve()
      );
    });
  }

  const base = '/api/jobs?location=Campus%20fict%C3%ADcio&type=fulltime&limit=1';
  for (const [query, title] of [
    ['', 'Terceira vaga fictícia'],
    ['&sort=newest', 'Terceira vaga fictícia'],
    ['&sort=oldest', 'Primeira vaga fictícia'],
    ['&sort=oldest&offset=1', 'Segunda vaga fictícia']
  ]) {
    const response = await request(base + query);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('x-total-count'), '3');
    assert.deepEqual((await response.json()).map(job => job.title), [title]);
  }

  for (const query of ['sort=', 'sort=unknown', 'sort=oldest&sort=newest']) {
    assert.equal((await request('/api/jobs?' + query)).status, 400);
  }
});

test('jobs can be filtered by a complete published location up to 160 characters', async () => {
  const location = 'Polo regional ' + 'x'.repeat(146);
  await new Promise((resolve, reject) => {
    db.run(
      'INSERT INTO jobs (title, company, location, type, typeLabel, description, short) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ['Vaga de teste de localização', 'Empresa fictícia', location, 'fulltime', 'Integral', 'Descrição fictícia', 'Resumo fictício'],
      error => error ? reject(error) : resolve()
    );
  });

  const response = await request('/api/jobs?' + new URLSearchParams({ location }));
  assert.equal(response.status, 200);
  const jobs = await response.json();
  assert.deepEqual(jobs.map(job => job.location), [location]);

  const tooLong = await request('/api/jobs?' + new URLSearchParams({ location: location + 'x' }));
  assert.equal(tooLong.status, 400);
});

test('job pagination rejects values outside the decimal query format', async () => {
  for (const query of ['limit=1e1', 'limit=0x10', 'offset=', 'offset=%20', 'limit=1&limit=2']) {
    const response = await request(`/api/jobs?${query}`);
    assert.equal(response.status, 400, query);
  }
});

test('a permitted browser origin can read the jobs pagination headers', async () => {
  const origin = 'http://localhost:5173';
  const response = await request('/api/jobs?limit=1', { headers: { origin } });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('access-control-allow-origin'), origin);
  const exposed = response.headers.get('access-control-expose-headers') || '';
  assert.deepEqual(exposed.toLowerCase().split(',').map(value => value.trim()).sort(),
    ['ratelimit-limit', 'ratelimit-policy', 'ratelimit-remaining', 'ratelimit-reset', 'retry-after', 'x-page-limit', 'x-page-offset', 'x-total-count']);
  assert.equal(response.headers.get('x-page-limit'), '1');
});

test('saved jobs require authentication and remain isolated between candidates', async () => {
  assert.equal((await request('/api/saved-jobs')).status, 401);
  const alice = await candidateFixture();
  const bob = await candidateFixture();
  const aliceHeaders = { authorization: `Bearer ${alice.token}` };
  const bobHeaders = { authorization: `Bearer ${bob.token}` };
  const jobs = await (await request('/api/jobs')).json();
  const jobId = jobs[0].id;
  const route = `/api/saved-jobs/${jobId}`;

  const saved = await request(route, { method: 'PUT', headers: aliceHeaders });
  assert.equal(saved.status, 200);
  assert.deepEqual(await saved.json(), { jobId, saved: true });
  assert.equal((await request(route, { method: 'PUT', headers: aliceHeaders })).status, 200);
  assert.deepEqual((await (await request('/api/saved-jobs', { headers: aliceHeaders })).json()).map(job => job.id), [jobId]);
  assert.deepEqual(await (await request('/api/saved-jobs', { headers: bobHeaders })).json(), []);

  assert.equal((await request(route, { method: 'DELETE', headers: bobHeaders })).status, 204);
  assert.equal((await (await request('/api/saved-jobs', { headers: aliceHeaders })).json()).length, 1);
  assert.equal((await request(route, { method: 'PUT', headers: bobHeaders })).status, 200);
  assert.equal((await request(route, { method: 'DELETE', headers: aliceHeaders })).status, 204);
  assert.equal((await request(route, { method: 'DELETE', headers: aliceHeaders })).status, 204);
  assert.deepEqual(await (await request('/api/saved-jobs', { headers: aliceHeaders })).json(), []);
  assert.deepEqual((await (await request('/api/saved-jobs', { headers: bobHeaders })).json()).map(job => job.id), [jobId]);

  for (const id of ['0', 'abc', '1e3', '9007199254740992']) {
    assert.equal((await request(`/api/saved-jobs/${id}`, { method: 'PUT', headers: aliceHeaders })).status, 400);
  }
  assert.equal((await request('/api/saved-jobs/999999999', { method: 'PUT', headers: aliceHeaders })).status, 404);

  await new Promise((resolve, reject) => {
    db.run('UPDATE users SET role = ? WHERE id = ?', ['company', bob.id],
      error => error ? reject(error) : resolve());
  });
  assert.equal((await request('/api/saved-jobs', { headers: bobHeaders })).status, 403);
  await new Promise((resolve, reject) => {
    db.run('DELETE FROM users WHERE id = ?', [bob.id], error => error ? reject(error) : resolve());
  });
  const remaining = await new Promise((resolve, reject) => {
    db.get('SELECT COUNT(*) AS count FROM saved_jobs WHERE userId = ?', [bob.id],
      (error, row) => error ? reject(error) : resolve(row.count));
  });
  assert.equal(remaining, 0, 'saved jobs must be removed with the user');
});

test('saved jobs optional pagination is bounded, stable and private', async () => {
  const alice = await candidateFixture();
  const bob = await candidateFixture();
  const aliceHeaders = { authorization: `Bearer ${alice.token}` };
  const bobHeaders = { authorization: `Bearer ${bob.token}` };
  const jobs = await (await request('/api/jobs')).json();
  const ids = jobs.slice(0, 3).map(job => job.id).sort((a, b) => b - a);
  assert.equal(ids.length, 3);
  for (const id of ids) {
    await new Promise((resolve, reject) => db.run(
      'INSERT INTO saved_jobs (userId, jobId, createdAt) VALUES (?, ?, ?)',
      [alice.id, id, '2026-01-01 00:00:00'], error => error ? reject(error) : resolve()));
  }
  const response = await request('/api/saved-jobs?limit=2&offset=0', { headers: aliceHeaders });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('X-Total-Count'), '3');
  assert.equal(response.headers.get('X-Page-Limit'), '2');
  assert.equal(response.headers.get('X-Page-Offset'), '0');
  assert.deepEqual((await response.json()).map(job => job.id), ids.slice(0, 2));
  const second = await request('/api/saved-jobs?limit=2&offset=2', { headers: aliceHeaders });
  assert.deepEqual((await second.json()).map(job => job.id), ids.slice(2));
  const empty = await request('/api/saved-jobs?offset=3', { headers: aliceHeaders });
  assert.equal(empty.headers.get('X-Total-Count'), '3');
  assert.equal(empty.headers.get('X-Page-Limit'), '50');
  assert.deepEqual(await empty.json(), []);
  const privatePage = await request('/api/saved-jobs?limit=2', { headers: bobHeaders });
  assert.equal(privatePage.headers.get('X-Total-Count'), '0');
  assert.deepEqual(await privatePage.json(), []);
  const legacy = await request('/api/saved-jobs', { headers: aliceHeaders });
  assert.deepEqual((await legacy.json()).map(job => job.id), ids);
  for (const query of ['limit=0', 'limit=101', 'limit=2&limit=1', 'offset=-1', 'offset=100001', 'offset=1e2']) {
    assert.equal((await request('/api/saved-jobs?' + query, { headers: aliceHeaders })).status, 400, query);
  }
});

test('registration rejects weak passwords and unsupported roles', async () => {
  const weakPassword = await request('/api/register', {
    method: 'POST',
    body: JSON.stringify({ name: 'Test', email: 'weak@example.com', password: '123', role: 'candidate' })
  });
  assert.equal(weakPassword.status, 400);

  const invalidRole = await request('/api/register', {
    method: 'POST',
    body: JSON.stringify({ name: 'Test', email: 'role@example.com', password: 'strong-password-123', role: 'admin' })
  });
  assert.equal(invalidRole.status, 400);
});

test('public registration cannot grant privileged company or recruiter roles', async () => {
  for (const role of ['company', 'recruiter']) {
    const response = await request('/api/register', {
      method: 'POST',
      body: JSON.stringify({
        name: 'Untrusted User',
        email: `privileged-${role}-${randomUUID()}@example.com`,
        password: 'strong-password-123',
        role,
        companyName: 'Attacker Company'
      })
    });
    assert.equal(response.status, 400);
  }

  const candidate = await registerCandidate();
  assert.equal(candidate.user.role, 'candidate');
  assert.equal(candidate.user.companyName, '');
});

test('protected endpoints reject missing authentication', async () => {
  const response = await request('/api/applications');
  assert.equal(response.status, 401);
});

test('candidate cannot publish a job', async () => {
  const candidate = await registerCandidate();
  const response = await request('/api/jobs', {
    method: 'POST',
    headers: { authorization: `Bearer ${candidate.token}` },
    body: JSON.stringify({
      title: 'Unauthorized job',
      company: 'Spoofed company',
      location: 'Remote',
      type: 'fulltime',
      description: 'Should not be accepted'
    })
  });
  assert.equal(response.status, 403);
});

test('applications use the authenticated identity and actual job data; duplicate applications are rejected', async () => {
  const candidate = await registerCandidate();
  const jobsResponse = await request('/api/jobs');
  assert.equal(jobsResponse.status, 200);
  const jobs = await jobsResponse.json();
  assert.ok(jobs.length > 0);

  const job = jobs[0];
  const response = await request('/api/applications', {
    method: 'POST',
    headers: { authorization: `Bearer ${candidate.token}` },
    body: JSON.stringify({
      jobId: job.id,
      jobTitle: 'Forged title',
      company: 'Forged company',
      name: 'Forged name',
      email: 'forged@example.com'
    })
  });
  assert.equal(response.status, 201);
  const application = await response.json();
  assert.equal(application.jobTitle, job.title);
  assert.equal(application.company, job.company);
  assert.equal(application.name, candidate.user.name);
  assert.equal(application.email, candidate.user.email);

  const duplicate = await request('/api/applications', {
    method: 'POST',
    headers: { authorization: `Bearer ${candidate.token}` },
    body: JSON.stringify({ jobId: job.id })
  });
  assert.equal(duplicate.status, 409, 'a duplicate application must return HTTP 409 Conflict');
  const conflict = await duplicate.json();
  assert.equal(conflict.message, 'Você já se candidatou a esta vaga.');
  assert.equal(conflict.code, 'APPLICATION_ALREADY_EXISTS');
  const listed = await request('/api/applications', {
    headers: { authorization: `Bearer ${candidate.token}` }
  });
  assert.equal((await listed.json()).length, 1, 'the unique database constraint must preserve a single application');
});

test('unknown API routes return JSON 404', async () => {
  const response = await request('/api/does-not-exist');
  assert.equal(response.status, 404);
  assert.equal(response.headers.get('content-type')?.includes('application/json'), true);
});


test('login accepts a valid registered email and password', async () => {
  const candidate = await registerCandidate();
  const response = await request('/api/login', {
    method: 'POST',
    body: JSON.stringify({ email: candidate.user.email, password: 'strong-password-123' })
  });

  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.equal(payload.user.email, candidate.user.email);
  assert.equal(typeof payload.token, 'string');
});

test('login rejects malformed email addresses before authentication', async () => {
  const response = await request('/api/login', {
    method: 'POST',
    body: JSON.stringify({ email: 'not-an-email', password: 'any-password' })
  });

  assert.equal(response.status, 400);
});



test('signed token for an account absent from the database cannot submit applications', async () => {
  const token = jwt.sign(
    { id: 999, email: 'company@example.com', role: 'company', name: 'Company' },
    process.env.JWT_SECRET,
    { expiresIn: '1h', issuer: 'plataforma-de-recrutamento', audience: 'recruitment-api' }
  );

  const response = await request('/api/applications', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
    body: JSON.stringify({ jobId: 1 })
  });

  assert.equal(response.status, 401);
});


test('repository files and SQLite database are not served publicly', async () => {
  for (const route of ['/database.sqlite', '/server.js', '/package.json', '/.env.example', '/tests/api.test.js']) {
    const response = await request(route);
    assert.equal(response.status, 404, `${route} must not be exposed`);
  }
  const home = await request('/');
  assert.equal(home.status, 200);
  assert.match(await home.text(), /<!doctype html/i);
});

test('operator can provision an existing company account', async () => {
  const email = 'operator-company@example.com';
  const response = await request('/api/register', {method: 'POST', body: JSON.stringify({name: 'Company', email, password: 'strong-password-123'})});
  assert.equal(response.status, 201);
  await provisionCompany(email, 'Empresa Teste');
  const login = await request('/api/login', {method: 'POST', body: JSON.stringify({email, password: 'strong-password-123'})});
  const session = await login.json();
  assert.equal(session.user.role, 'company');
  const job = await request('/api/jobs', {method: 'POST', headers: {Authorization: 'Bearer ' + session.token}, body: JSON.stringify({title: 'Vaga teste', location: 'Remoto', type: 'fulltime', description: 'Descrição da vaga'})});
  assert.equal(job.status, 201);
  await assert.rejects(() => provisionCompany('missing@example.com', 'Empresa'));
});

async function fictionalCompanyPublisher() {
  // Local fictional company fixture; no external registration or real person.
  const candidate = await candidateFixture();
  await new Promise((resolve, reject) => {
    db.run("UPDATE users SET role = 'company', companyName = ? WHERE id = ?",
      ['Empresa fictícia', candidate.id], error => error ? reject(error) : resolve());
  });
  return body => request('/api/jobs', { method: 'POST',
    headers: { authorization: 'Bearer ' + candidate.token }, body: JSON.stringify(body) });
}

test('publication rejects malformed or invisible job text before writing', async () => {
  const post = await fictionalCompanyPublisher();
  const location = 'Local fictício unicode';
  const job = { title: 'Vaga fictícia', location, type: 'fulltime', description: 'Descrição fictícia' };
  const fixtures = [
    { title: '\u200b' }, { location: '\u0301\ufe0f' }, { description: '\u2060\u00ad' },
    { title: 'Vaga\ud800' }, { description: 'Descrição\udfff' },
    { title: 'Vaga\u202e' }, { location: 'Local fictício\u0000' },
    { typeLabel: '\u200b' }, { short: '\u0301' }, { short: 'Resumo\ud800' },
  ];
  for (const fixture of fixtures) {
    const invalid = await post({ ...job, ...fixture });
    assert.equal(invalid.status, 400, JSON.stringify(fixture));
  }
  const empty = await request('/api/jobs?' + new URLSearchParams({ location }));
  assert.equal(empty.headers.get('x-total-count'), '0');
});

test('automatic job preview does not split a surrogate pair', async () => {
  const post = await fictionalCompanyPublisher();
  const location = 'Local fictício preview';
  const job = { title: 'Vaga fictícia', location, type: 'fulltime' };
  const prefix = 'a'.repeat(119);
  const description = prefix + '👩‍💻 fictício\ntexto árabe العربية';
  const valid = await post({ ...job, title: 'Vaga fictícia A\u0301 👩‍💻', description });
  assert.equal(valid.status, 201);
  const created = await valid.json();
  assert.equal(created.description, description);
  assert.equal(created.short, prefix);
  const visible = await request('/api/jobs?' + new URLSearchParams({ location }));
  assert.equal(visible.headers.get('x-total-count'), '1');
  assert.equal((await visible.json())[0].short, prefix);
  const invisiblePrefix = '\u200b'.repeat(120) + 'Descrição fictícia';
  const fallback = await post({ ...job, description: invisiblePrefix });
  assert.equal(fallback.status, 201);
  assert.equal((await fallback.json()).short, 'Descrição fictícia');
});

test('security headers protect API responses and prevent framing of frontend', async () => {
  const api = await request('/api/health');
  assert.equal(api.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(api.headers.get('x-frame-options'), 'DENY');
  assert.equal(api.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(api.headers.get('cache-control'), 'no-store');

  const home = await request('/');
  assert.equal(home.headers.get('x-frame-options'), 'DENY');
  assert.equal(home.headers.get('x-content-type-options'), 'nosniff');

  const unauthenticated = await request('/api/applications');
  assert.equal(unauthenticated.status, 401);
  assert.equal(unauthenticated.headers.get('cache-control'), 'no-store');
});

test('all API case variants and error responses prohibit cache storage', async () => {
  const owner = await candidateFixture();
  const headers = { Authorization: 'Bearer ' + owner.token };
  for (const [endpoint, options, status] of [
    ['/API/privacy/export', { headers }, 200],
    ['/aPi/saved-jobs', { headers }, 200],
    ['/API/applications', {}, 401],
    ['/API/missing', {}, 404],
    ['/API', {}, 404],
    ['/API/register', { method: 'POST', body: '{' }, 400]
  ]) {
    const response = await request(endpoint, options);
    assert.equal(response.status, status, endpoint);
    assert.equal(response.headers.get('cache-control'), 'no-store', endpoint);
    await response.arrayBuffer();
  }
});

test('revoked company role is not retained through an older signed JWT', async () => {
  const candidate = await registerCandidate();
  await provisionCompany(candidate.user.email, 'Empresa Temporária');
  const login = await request('/api/login', {
    method: 'POST',
    body: JSON.stringify({ email: candidate.user.email, password: 'strong-password-123' })
  });
  assert.equal(login.status, 200);
  const company = await login.json();
  assert.equal(company.user.role, 'company');

  await new Promise((resolve, reject) => {
    db.run('UPDATE users SET role = ?, companyName = ? WHERE id = ?',
      ['candidate', '', candidate.user.id],
      (error) => error ? reject(error) : resolve());
  });

  const createJob = await request('/api/jobs', {
    method: 'POST',
    headers: { authorization: `Bearer ${company.token}` },
    body: JSON.stringify({
      title: 'Cargo sem autorização',
      location: 'Remoto',
      type: 'fulltime',
      description: 'Este cadastro não deve ser permitido.'
    })
  });
  assert.equal(createJob.status, 403);
});

test('deleted accounts lose access even while a signed token is unexpired', async () => {
  const candidate = await registerCandidate();
  await new Promise((resolve, reject) => {
    db.run('DELETE FROM users WHERE id = ?', [candidate.user.id],
      (error) => error ? reject(error) : resolve());
  });
  const response = await request('/api/applications', {
    headers: { authorization: `Bearer ${candidate.token}` }
  });
  assert.equal(response.status, 401);
});


test('registration rejects null JSON body instead of returning a server error', async () => {
  const response = await request('/api/register', {
    method: 'POST',
    body: JSON.stringify(null)
  });
  assert.equal(response.status, 400);
});

test('login rejects oversized credentials before password hashing', async () => {
  const response = await request('/api/login', {
    method: 'POST',
    body: JSON.stringify({
      email: 'known@example.com',
      password: 'x'.repeat(129)
    })
  });
  assert.equal(response.status, 400);
});

test('applications reject coerced job identifiers such as arrays', async () => {
  const candidate = await registerCandidate();
  const jobs = await (await request('/api/jobs')).json();
  const response = await request('/api/applications', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + candidate.token },
    body: JSON.stringify({ jobId: [jobs[0].id] })
  });
  assert.equal(response.status, 400);
});


test('password suffixes beyond bcrypt’s 72-byte boundary remain significant', async () => {
  await resetAuthAttemptBuckets();
  const email = `long-password-${randomUUID()}@example.com`;
  const prefix = 'a'.repeat(72);
  const password = prefix + '-original-suffix';
  const differentSuffix = prefix + '-different-suffix';

  const registration = await request('/api/register', {
    method: 'POST',
    body: JSON.stringify({ name: 'Long Password', email, password })
  });
  assert.equal(registration.status, 201);

  const wrongSuffix = await request('/api/login', {
    method: 'POST',
    body: JSON.stringify({ email, password: differentSuffix })
  });
  assert.equal(wrongSuffix.status, 401, 'a matching first 72 bytes must not authenticate');

  const correctPassword = await request('/api/login', {
    method: 'POST',
    body: JSON.stringify({ email, password })
  });
  assert.equal(correctPassword.status, 200);
});

test('legacy bcrypt password hashes are upgraded after successful login', async () => {
  await resetAuthAttemptBuckets();
  const email = `legacy-password-${randomUUID()}@example.com`;
  const password = 'legacy-password-123';
  const legacyHash = await bcrypt.hash(password, 12);
  await new Promise((resolve, reject) => {
    db.run('INSERT INTO users (name, email, password, role) VALUES (?, ?, ?, ?)',
      ['Legacy User', email, legacyHash, 'candidate'],
      error => error ? reject(error) : resolve());
  });

  const login = await request('/api/login', {
    method: 'POST',
    body: JSON.stringify({ email, password })
  });
  assert.equal(login.status, 200);

  const upgradedHash = await new Promise((resolve, reject) => {
    db.get('SELECT password FROM users WHERE email = ?', [email],
      (error, row) => error ? reject(error) : resolve(row.password));
  });
  assert.match(upgradedHash, /^v2\$/);
});

test('logout revoga somente o token apresentado e preserva outra sessão da conta', async () => {
  await resetAuthAttemptBuckets();
  const registration = await registerCandidate();
  const login = await request('/api/login', {
    method: 'POST',
    body: JSON.stringify({ email: registration.user.email, password: 'strong-password-123' })
  });
  assert.equal(login.status, 200);
  const { token: secondToken } = await login.json();
  assert.notEqual(registration.token, secondToken);
  assert.equal(jwt.decode(secondToken).email, undefined);

  const headers = { Authorization: 'Bearer ' + registration.token };
  assert.equal((await request('/api/logout', { method: 'POST', headers })).status, 200);
  assert.equal((await request('/api/saved-jobs', { headers })).status, 401);
  assert.equal((await request('/api/saved-jobs', {
    headers: { Authorization: 'Bearer ' + secondToken }
  })).status, 200);
});

test('privacy export contains only data owned by the authenticated candidate', async () => {
  const owner = await candidateFixture();
  const anotherCandidate = await candidateFixture();
  const ownerHeaders = { Authorization: 'Bearer ' + owner.token };
  assert.equal((await request('/api/saved-jobs/1', {
    method: 'PUT', headers: ownerHeaders
  })).status, 200);

  const endpoint = '/api/privacy/export';
  const ownerResponse = await request(endpoint, { headers: ownerHeaders });
  assert.equal(ownerResponse.status, 200);
  assert.equal(ownerResponse.headers.get('cache-control'), 'no-store');
  const data = await ownerResponse.json();
  assert.deepEqual(Object.keys(data.profile).sort(), ['email', 'name']);
  assert.deepEqual(data.savedJobs.map(job => job.jobId), [1]);
  assert.equal(data.nextOffset, null);

  const otherResponse = await request(endpoint, { headers: { Authorization: 'Bearer ' + anotherCandidate.token } });
  assert.deepEqual((await otherResponse.json()).savedJobs, []);
  assert.equal((await request(endpoint)).status, 401);
});

test('logout remains available after authenticated and write quotas are exhausted', async () => {
  await resetAuthAttemptBuckets();
  const { id, token } = await candidateFixture();
  const headers = { Authorization: 'Bearer ' + token };
  for (let i=0;i<120;i++) await app.locals.rateStore.consume('api-user',String(id),120,60000);
  for (let i=0;i<30;i++) await app.locals.rateStore.consume('write-user',String(id),30,60000);
  assert.equal((await request('/api/saved-jobs',{headers})).status,429);
  assert.equal((await request('/api/logout',{method:'POST',headers})).status,200);
  assert.equal((await request('/api/saved-jobs',{headers})).status,401);
  await resetAuthAttemptBuckets();
});

test('candidaturas podem ser paginadas sem misturar contas nem alterar a listagem original', async () => {
  const owner = await candidateFixture();
  const other = await candidateFixture();
  const headers = { Authorization: 'Bearer ' + owner.token };
  const otherHeaders = { Authorization: 'Bearer ' + other.token };
  const jobs = await (await request('/api/jobs?limit=2')).json();
  assert.equal(jobs.length,2);
  for (const job of jobs) {
    assert.equal((await request('/api/applications',{method:'POST',headers,body:JSON.stringify({jobId:job.id})})).status,201);
  }
  assert.equal((await request('/api/applications',{method:'POST',headers:otherHeaders,body:JSON.stringify({jobId:jobs[0].id})})).status,201);
  const all = await (await request('/api/applications',{headers})).json();
  assert.equal(all.length,2);
  for (let offset=0; offset<3; offset++) {
    const r = await request('/api/applications?limit=1&offset='+offset,{headers});
    assert.equal(r.status,200);
    assert.equal(r.headers.get('x-total-count'),'2');
    assert.equal(r.headers.get('x-page-offset'),String(offset));
    assert.deepEqual(await r.json(),all.slice(offset,offset+1));
  }
  const r = await request('/api/applications?limit=1',{headers:otherHeaders});
  assert.equal(r.headers.get('x-total-count'),'1');
  assert.equal((await r.json()).length,1);
  for (const query of ['limit=0','limit=101','limit[]=1','offset=-1','offset=100001']) {
    assert.equal((await request('/api/applications?'+query,{headers})).status,400);
  }
});
