const express = require('express');
const cors = require('cors');
const sqlite3 = require('@vscode/sqlite3').verbose();
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { readBearerToken } = require('./bearer-auth');
const path = require('path');
const os = require('node:os');
const fs = require('node:fs');
const { createHash, randomUUID } = require('node:crypto');
const { createRateStore, createLimiter } = require('./rate-limits');
const { validateDatabasePaths } = require('./database-paths');
const { requireSecureTransport } = require('./transport-security');
const { createVerifiedRegistration, validDeliveryAddress } = require('./registration');
require('dotenv').config();

const app = express();
const PORT = Number(process.env.PORT || 3001);
const HOST = process.env.HOST || '127.0.0.1';
const JOB_LOCATION_MAX_LENGTH = 160;
const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET || JWT_SECRET.trim().length < 32 ||
    JWT_SECRET === 'replace-with-a-random-secret-at-least-32-characters-long') {
  throw new Error('JWT_SECRET deve ser um segredo aleatório de pelo menos 32 caracteres, diferente do valor de exemplo. Configure-o no arquivo .env.');
}
// Synthetic vacancies are useful locally but must never be created by production startup.
const seedOption = process.env.SEED_DEMO_JOBS;
if (seedOption !== undefined && seedOption !== 'true' && seedOption !== 'false') {
  throw new Error('SEED_DEMO_JOBS deve ser true ou false.');
}
if (process.env.NODE_ENV === 'production' && seedOption === 'true') {
  throw new Error('SEED_DEMO_JOBS não pode ser habilitado em produção.');
}
const seedDemoJobs = process.env.NODE_ENV !== 'production' && seedOption !== 'false';

// Restrict new personal data, SQLite journals and quota files before opening databases.
// Existing permissions are not changed; Windows requires account-specific ACLs.
if (process.platform !== 'win32') process.umask(process.umask() | 0o077);

// Keep personal data outside the directory served by Express.
const DB_DIR = process.env.DATABASE_DIR || path.join(os.homedir(), '.plataforma-de-recrutamento');
fs.mkdirSync(DB_DIR, { recursive: true, mode: 0o700 });
const configuredDatabasePath = process.env.DATABASE_PATH || path.join(DB_DIR, 'database.sqlite');
const [DB_PATH, RATE_DB_PATH] = validateDatabasePaths(
  configuredDatabasePath, process.env.RATE_LIMIT_DATABASE_PATH || `${configuredDatabasePath}.limits`);

// O proxy é desabilitado por padrão; nunca aceite X-Forwarded-For de clientes.
const trustedProxy = process.env.TRUSTED_PROXY_CIDRS?.split(',').map(x=>x.trim()).filter(Boolean);
if (trustedProxy?.length) app.set('trust proxy', trustedProxy);
const rateStore = createRateStore(RATE_DB_PATH, JWT_SECRET);
app.locals.rateStore = rateStore;
const limit = (scope, count, window, identity) => createLimiter(rateStore, scope, count, window, identity);
const publicLimiter = limit('api-ip', 600, 60_000);
const authAttemptLimiter = limit('auth-ip', 20, 15*60_000);
const accountIdentity = req => typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase().slice(0,254) : 'invalid-account';
const loginAccountLimiter = limit('login-account', 10, 15*60_000, accountIdentity);
const registerAccountLimiter = limit('register-account', 8, 15*60_000, accountIdentity);
const userLimiter = limit('api-user',120,60_000,req=>String(req.user.id));
const writeLimiter = limit('write-user',30,60_000,req=>String(req.user.id));
const exportLimiter = limit('export-user',3,15*60_000,req=>String(req.user.id));

app.disable('x-powered-by');
// Baseline response hardening; CSP requires a separate review of inline frontend assets.
app.use((req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('X-Frame-Options', 'DENY');
  res.set('Referrer-Policy', 'no-referrer');
  next();
});
// Match the same case-insensitive namespace as the Express API routes.
app.use('/api', (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});
app.use(requireSecureTransport);
app.use(cors({
  exposedHeaders: ['X-Total-Count', 'X-Page-Limit', 'X-Page-Offset', 'RateLimit-Limit', 'RateLimit-Remaining', 'RateLimit-Reset', 'RateLimit-Policy', 'Retry-After'],
  origin(origin, callback) {
    if (!origin) return callback(null, true);
    const allowed = (process.env.CORS_ORIGIN || 'http://localhost:3001,http://127.0.0.1:3001,http://localhost:5173,http://127.0.0.1:5173')
      .split(',').map((value) => value.trim()).filter(Boolean);
    return callback(null, allowed.includes(origin));
  }
}));
app.use('/api',publicLimiter);
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));

// Return predictable JSON errors for malformed or oversized requests.
// Without this handler, Express sends its default HTML error page to API clients.
app.use((error, req, res, next) => {
  if (error?.type === 'entity.parse.failed') {
    return res.status(400).json({ message: 'JSON inválido no corpo da requisição.' });
  }
  if (error?.type === 'entity.too.large') {
    return res.status(413).json({ message: 'Corpo da requisição excede o limite permitido.' });
  }
  return next(error);
});

const db = new sqlite3.Database(DB_PATH, (err) => {
  if (err) {
    console.error('Erro ao abrir banco SQLite:', err.message);
  } else {
    console.log('Banco SQLite conectado em:', DB_PATH);
  }
});

function run(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.run(sql, params, function (err) {
      if (err) return reject(err);
      resolve({ id: this.lastID, changes: this.changes });
    });
  });
}

function get(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => {
      if (err) return reject(err);
      resolve(row);
    });
  });
}

function all(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => {
      if (err) return reject(err);
      resolve(rows);
    });
  });
}

async function initializeDatabase() {
  // SQLite does not enforce declared foreign keys unless enabled per connection.
  await run('PRAGMA foreign_keys = ON');
  await run(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE,
      password TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'candidate',
      companyName TEXT,
      createdAt TEXT DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await run(`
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
    )
  `);

  await run(`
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
    )
  `);

  await run(`CREATE TABLE IF NOT EXISTS registration_requests (
    email TEXT PRIMARY KEY,
    nonce TEXT NOT NULL,
    expiresAt INTEGER NOT NULL,
    nextAttempt INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    sent INTEGER NOT NULL DEFAULT 0
  )`);
  await run('CREATE INDEX IF NOT EXISTS idx_registration_expiry ON registration_requests(expiresAt)');
  await run(`CREATE TABLE IF NOT EXISTS revoked_tokens (
    digest TEXT PRIMARY KEY,
    expiresAt INTEGER NOT NULL
  )`);
  await run('CREATE INDEX IF NOT EXISTS idx_revoked_tokens_expiry ON revoked_tokens(expiresAt)');
  await run('CREATE INDEX IF NOT EXISTS idx_applications_user_id ON applications(userId)');
  await run('CREATE UNIQUE INDEX IF NOT EXISTS idx_applications_user_job ON applications(userId, jobId)');

  await run(`
    CREATE TABLE IF NOT EXISTS saved_jobs (
      userId INTEGER NOT NULL,
      jobId INTEGER NOT NULL,
      createdAt TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (userId, jobId),
      FOREIGN KEY (userId) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (jobId) REFERENCES jobs(id) ON DELETE CASCADE
    )
  `);

  if (seedDemoJobs) {
    const defaultJobs = [
      {
        title: 'Desenvolvedor Front-end',
        company: 'NovaTech',
        location: 'Remoto',
        type: 'fulltime',
        typeLabel: 'Tempo integral',
        description: 'Responsável por desenvolver interfaces modernas, acessíveis e responsivas para produtos digitais.',
        short: 'React, CSS, UX e boas práticas de front-end.'
      },
      {
        title: 'Analista de Dados',
        company: 'DataCore',
        location: 'São Paulo',
        type: 'fulltime',
        typeLabel: 'Tempo integral',
        description: 'Atuação com análise de indicadores, dashboards e desenvolvimento de relatórios para tomada de decisão.',
        short: 'SQL, Power BI e storytelling com dados.'
      },
      {
        title: 'Especialista em Recrutamento',
        company: 'GreenFlow',
        location: 'Belo Horizonte',
        type: 'contract',
        typeLabel: 'Contrato',
        description: 'Acompanhamento de vagas, triagem de candidatos, entrevistas e gestão de processo seletivo.',
        short: 'Relacionamento, triagem e processo seletivo.'
      },
      {
        title: 'Designer UX/UI',
        company: 'NovaTech',
        location: 'Rio de Janeiro',
        type: 'parttime',
        typeLabel: 'Meio período',
        description: 'Criação de fluxos, protótipos e componentes visuais seguindo conceitos de usabilidade e experiência.',
        short: 'Prototipação, Figma e design system.'
      }
    ];

    // A single SQLite statement makes the empty check and all four inserts atomic.
    const values = defaultJobs.map(job => [
      job.title, job.company, job.location, job.type, job.typeLabel, job.description, job.short
    ]);
    await run(`
      WITH demo(title, company, location, type, typeLabel, description, short)
      AS (VALUES ${values.map(() => '(?, ?, ?, ?, ?, ?, ?)').join(', ')})
      INSERT INTO jobs (title, company, location, type, typeLabel, description, short)
      SELECT * FROM demo WHERE NOT EXISTS (SELECT 1 FROM jobs)
    `, values.flat());
  }
}

function createToken(user) {
  return jwt.sign(
    { id: user.id },
    JWT_SECRET,
    { jwtid: randomUUID(), expiresIn: '2h', issuer: 'plataforma-de-recrutamento', audience: 'recruitment-api' }
  );
}

const BCRYPT_COST = 12;
const PASSWORD_HASH_PREFIX = "v2" + String.fromCharCode(36);
const MAX_PASSWORD_BYTES = 1024;
const legacyPaddingHashes = new Map();
function dummyHashForCost(cost) {
  if (!legacyPaddingHashes.has(cost)) {
    legacyPaddingHashes.set(cost, bcrypt.hashSync(passwordMaterial('absent-account'), cost));
  }
  return legacyPaddingHashes.get(cost);
}
// Public fixture hash for timing equalization. An absent account cannot authenticate.
const DUMMY_PASSWORD_HASH = PASSWORD_HASH_PREFIX + dummyHashForCost(BCRYPT_COST);
for (let cost = 4; cost < BCRYPT_COST; cost++) dummyHashForCost(cost);

function passwordMaterial(password) {
  return 'sha256:' + createHash('sha256').update(password, 'utf8').digest('hex');
}

async function hashPassword(password) {
  return PASSWORD_HASH_PREFIX + await bcrypt.hash(passwordMaterial(password), BCRYPT_COST);
}

async function verifyPassword(password, storedHash) {
  const wellFormed = typeof storedHash === 'string';
  const current = wellFormed && storedHash.startsWith(PASSWORD_HASH_PREFIX);
  const legacyEligible = wellFormed && Buffer.byteLength(password, 'utf8') <= 72;
  const hash = current ? storedHash.slice(PASSWORD_HASH_PREFIX.length) : storedHash;
  if ((!current && !legacyEligible) || typeof hash !== 'string' ||
      !/^\$2[aby]\$[0-9]{2}\$[./A-Za-z0-9]{53}$/.test(hash)) {
    await bcrypt.compare(passwordMaterial(password), dummyHashForCost(BCRYPT_COST));
    return false;
  }

  const rounds = bcrypt.getRounds(hash);
  if (rounds < 4 || rounds > 16) {
    await bcrypt.compare(passwordMaterial(password), dummyHashForCost(BCRYPT_COST));
    return false;
  }
  const material = passwordMaterial(password);
  const match = await bcrypt.compare(current ? material : password, hash);
  // The summed work of costs [rounds, BCRYPT_COST) makes up the difference.
  for (let round = rounds; round < BCRYPT_COST; round++) {
    await bcrypt.compare(material, dummyHashForCost(round));
  }
  return match;
}

function resetAuthAttemptBuckets() {
  return rateStore.clear();
}

async function authenticate(req, res, next) {
  const token = readBearerToken(req.rawHeaders);
  if (!token) {
    return res.status(401).json({ message: 'Token ausente ou inválido.' });
  }

  let decoded;
  try {
    decoded = jwt.verify(token, JWT_SECRET, {
      algorithms: ['HS256'],
      issuer: 'plataforma-de-recrutamento',
      audience: 'recruitment-api'
    });
  } catch {
    return res.status(401).json({ message: 'Token inválido ou expirado.' });
  }

  if (!Number.isSafeInteger(decoded.id) || decoded.id <= 0 || !Number.isSafeInteger(decoded.exp)) {
    return res.status(401).json({ message: 'Token inválido ou expirado.' });
  }

  try {
    const tokenDigest = createHash('sha256').update(token).digest('hex');
    const user = await get(
      `SELECT id, name, email, role, companyName FROM users
       WHERE id = ? AND NOT EXISTS (SELECT 1 FROM revoked_tokens WHERE digest = ?)`,
      [decoded.id, tokenDigest]
    );
    if (!user) {
      return res.status(401).json({ message: 'Conta não encontrada ou desativada.' });
    }
    req.user = user;
    req.session = { digest: tokenDigest, expiresAt: decoded.exp };
    return next();
  } catch (error) {
    console.error('Erro ao validar conta:', error.message);
    return res.status(500).json({ message: 'Não foi possível validar a sessão.' });
  }
}

function authMiddleware(req, res, next) {
  return authenticate(req, res, () => userLimiter(req, res, next));
}

// Revocation must not depend on the account's ordinary request or write budget.
app.post('/api/logout', authenticate, async (req, res) => {
  try {
    await run('INSERT OR IGNORE INTO revoked_tokens (digest, expiresAt) VALUES (?, ?)',
      [req.session.digest, req.session.expiresAt]);
    return res.json({ ok: true });
  } catch (error) {
    console.error('Erro ao revogar sessão:', error.code);
    return res.status(500).json({ message: 'Não foi possível encerrar a sessão.' });
  }
});

app.get('/api/health', (req, res) => {
  res.json({ ok: true, message: 'API funcionando', timestamp: new Date().toISOString() });
});

const verifyRegistration = process.env.NODE_ENV === 'production' ||
  !['127.0.0.1', '::1', 'localhost'].includes(HOST.toLowerCase()) ||
  process.env.REGISTRATION_MODE === 'verified';
const registration = createVerifiedRegistration({
  run, get, hashPassword, secret: JWT_SECRET, enabled: verifyRegistration, env: process.env
});

app.post('/api/register', authAttemptLimiter, registerAccountLimiter, async (req, res) => {
  try {
    const { name, email, password } = req.body && typeof req.body === 'object' && !Array.isArray(req.body)
      ? req.body : {};
    // Public registration must never grant privileged roles. Provision company/recruiter accounts out of band.
    if (req.body?.role !== undefined && req.body.role !== 'candidate') {
      return res.status(400).json({ message: 'Tipo de conta não permitido no cadastro público.' });
    }
    const role = 'candidate';

    const normalizedName = typeof name === 'string' ? name.trim() : '';
    const normalizedEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
    const validEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail) && normalizedEmail.length <= 254;
    if (!normalizedName || normalizedName.length > 120 || !validEmail || typeof password !== 'string' || password.length < 8 || password.length > 128 ||
        Buffer.byteLength(password, 'utf8') > MAX_PASSWORD_BYTES) {
      return res.status(400).json({ message: 'Informe nome (até 120 caracteres), e-mail válido e senha entre 8 e 128 caracteres e 1024 bytes.' });
    }
    let userId;
    if (registration.enabled) {
      if (!validDeliveryAddress(normalizedEmail)) {
        return res.status(400).json({ message: 'Informe um e-mail válido.' });
      }
      if (!registration.canDeliver) {
        return res.status(503).json({ message: 'Cadastro temporariamente indisponível.' });
      }
      if (req.body.code === undefined) {
        await registration.enqueue(normalizedEmail);
        return res.status(202).json({
          confirmationRequired: true,
          message: 'Se este endereço puder ser cadastrado, você receberá um código por e-mail.'
        });
      }
      userId = await registration.createAccount({
        email: normalizedEmail, name: normalizedName, password, code: req.body.code
      });
      if (!userId) return res.status(400).json({ message: 'Código de confirmação inválido ou expirado.' });
    } else {
      const hashedPassword = await hashPassword(password);
      const inserted = await run(
        `INSERT OR IGNORE INTO users (name, email, password, role, companyName)
         VALUES (?, ?, ?, ?, '')`,
        [normalizedName, normalizedEmail, hashedPassword, role]
      );
      if (inserted.changes !== 1) return res.status(409).json({ message: 'E-mail já cadastrado.' });
      userId = inserted.id;
    }

    const user = await get('SELECT id, name, email, role, companyName FROM users WHERE id = ?', [userId]);
    const token = createToken(user);

    return res.status(201).json({
      token,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
        companyName: user.companyName || ''
      }
    });
  } catch (error) {
    console.error('Erro no registro:', error);
    return res.status(500).json({ message: 'Erro interno ao registrar usuário.' });
  }
});

app.post('/api/login', authAttemptLimiter, loginAccountLimiter, async (req, res) => {
  try {
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const password = req.body?.password;
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254 ||
        typeof password !== 'string' || password.length < 1 || password.length > 128 ||
        Buffer.byteLength(password, 'utf8') > MAX_PASSWORD_BYTES) {
      return res.status(400).json({ message: 'Informe um e-mail válido e uma senha de até 128 caracteres e 1024 bytes.' });
    }

    const user = await get('SELECT * FROM users WHERE email = ?', [email]);
    const storedHash = user?.password || DUMMY_PASSWORD_HASH;
    const wasLegacyHash = !storedHash.startsWith(PASSWORD_HASH_PREFIX);
    const match = await verifyPassword(password, storedHash);
    if (!user || !match) {
      return res.status(401).json({ message: 'Credenciais inválidas.' });
    }
    if (wasLegacyHash) {
      const upgradedHash = await hashPassword(password);
      await run('UPDATE users SET password = ? WHERE id = ?', [upgradedHash, user.id]);
    }

    await run('DELETE FROM revoked_tokens WHERE expiresAt <= ?', [Math.floor(Date.now() / 1000)]);
    const token = createToken(user);

    return res.json({
      token,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
        companyName: user.companyName || ''
      }
    });
  } catch (error) {
    console.error('Erro no login:', error);
    return res.status(500).json({ message: 'Erro interno ao autenticar usuário.' });
  }
});

function parsePageParameter(value, fallback) {
  if (value === undefined) return fallback;
  return typeof value === 'string' && /^[0-9]+$/.test(value) ? Number(value) : NaN;
}

app.get('/api/jobs', limit('jobs-ip',120,60_000), async (req, res) => {
  try {
    const { q, type, location, limit, offset, sort = 'newest' } = req.query;
    const supportedTypes = ['fulltime', 'parttime', 'contract', 'internship', 'temporary'];
    const selectedLimit = parsePageParameter(limit, 50);
    const selectedOffset = parsePageParameter(offset, 0);
    if ((q !== undefined && (typeof q !== 'string' || q.length > 120)) ||
        (type !== undefined && (typeof type !== 'string' || !supportedTypes.includes(type))) ||
        (location !== undefined && (typeof location !== 'string' || location.length > JOB_LOCATION_MAX_LENGTH)) ||
        !(sort === 'newest' || sort === 'oldest') ||
        !Number.isSafeInteger(selectedLimit) || selectedLimit < 1 || selectedLimit > 100 ||
        !Number.isSafeInteger(selectedOffset) || selectedOffset < 0 || selectedOffset > 100000) {
      return res.status(400).json({ message: 'Filtros ou paginação de vagas inválidos.' });
    }

    const conditions = [];
    const parameters = [];
    if (q && q.trim()) {
      conditions.push("instr(lower(title || ' ' || company || ' ' || location), lower(?)) > 0");
      parameters.push(q.trim());
    }
    if (type) {
      conditions.push('type = ?');
      parameters.push(type);
    }
    if (location && location.trim()) {
      conditions.push("instr(lower(location), lower(?)) > 0");
      parameters.push(location.trim());
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const direction = sort === 'oldest' ? 'ASC' : 'DESC';
    // Count and page share one SQLite statement/read snapshot, including
    // an empty page after the last matching row.
    const rows = await all(
      `WITH page AS (SELECT * FROM jobs ${where} ORDER BY id ${direction} LIMIT ? OFFSET ?),
            total AS (SELECT COUNT(*) AS count FROM jobs ${where})
       SELECT total.count AS __total, page.* FROM total LEFT JOIN page ON 1=1 ORDER BY page.id ${direction}`,
      [...parameters, selectedLimit, selectedOffset, ...parameters]
    );
    res.set('X-Total-Count', String(rows[0].__total));
    res.set('X-Page-Limit', String(selectedLimit));
    res.set('X-Page-Offset', String(selectedOffset));
    return res.json(rows.filter(row => row.id !== null).map(({ __total, ...row }) => row));
  } catch (error) {
    console.error('Erro ao listar vagas:', error);
    return res.status(500).json({ message: 'Erro ao listar vagas.' });
  }
});

// Validate text before SQLite encodes it: lone UTF-16 surrogates otherwise
// become replacement characters, and format-only titles look like blank jobs.
const jobGraphic = /[\p{L}\p{N}\p{P}\p{S}]/u;
function validJobText(value, multiline = false) {
  const controls = multiline
    ? /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/u
    : /[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/u;
  return typeof value === 'string' && value.isWellFormed() &&
    jobGraphic.test(value) && !controls.test(value);
}

function jobPreview(description) {
  // Keep the historical 120 UTF-16 unit limit without splitting a pair.
  const truncate = text => {
    const first = text.slice(0, 120);
    return first.isWellFormed() ? first : first.slice(0, -1);
  };
  const preview = truncate(description);
  // An invisible prefix must not make an otherwise valid description blank.
  return jobGraphic.test(preview) ? preview : truncate(description.slice(description.search(jobGraphic)));
}

app.post('/api/jobs', authMiddleware, writeLimiter, async (req, res) => {
  try {
    const user = req.user;
    const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
    const location = typeof req.body?.location === 'string' ? req.body.location.trim() : '';
    const type = typeof req.body?.type === 'string' ? req.body.type.trim() : '';
    const typeLabel = typeof req.body?.typeLabel === 'string' ? req.body.typeLabel.trim() : type;
    const description = typeof req.body?.description === 'string' ? req.body.description.trim() : '';
    const short = typeof req.body?.short === 'string' && req.body.short.trim() ? req.body.short.trim() : jobPreview(description);
    const company = typeof user.companyName === 'string' ? user.companyName.trim() : '';

    if (!['company', 'recruiter'].includes(user.role)) {
      return res.status(403).json({ message: 'Apenas empresas e recrutadores podem publicar vagas.' });
    }
    if (!validJobText(user.companyName)) return res.status(400).json({ message: 'O cadastro da empresa precisa ser atualizado antes de publicar vagas.' });
    if (!validJobText(req.body?.title) || title.length > 160 ||
        !validJobText(req.body?.location) || location.length > JOB_LOCATION_MAX_LENGTH ||
        !['fulltime', 'parttime', 'contract', 'internship', 'temporary'].includes(type) ||
        !validJobText(req.body?.description, true) || description.length > 10000 ||
        (typeof req.body?.typeLabel === 'string' && req.body.typeLabel.trim() && !validJobText(req.body.typeLabel)) ||
        (typeof req.body?.short === 'string' && req.body.short.trim() && !validJobText(req.body.short, true)) ||
        typeLabel.length > 80 || short.length > 300) {
      return res.status(400).json({ message: 'Dados da vaga inválidos ou incompletos.' });
    }

    const result = await run(
      `INSERT INTO jobs (title, company, location, type, typeLabel, description, short)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [title, company, location, type, typeLabel || type, description, short]
    );

    const created = await get('SELECT * FROM jobs WHERE id = ?', [result.id]);
    return res.status(201).json(created);
  } catch (error) {
    console.error('Erro ao criar vaga:', error);
    return res.status(500).json({ message: 'Erro ao criar vaga.' });
  }
});

function parseJobId(value) {
  if (typeof value !== 'string' || !/^[1-9][0-9]*$/.test(value)) return null;
  const id = Number(value);
  return Number.isSafeInteger(id) ? id : null;
}

function requireCandidate(req, res, next) {
  if (req.user.role !== 'candidate') {
    return res.status(403).json({ message: 'Acesso permitido apenas para candidatos.' });
  }
  next();
}

app.get('/api/saved-jobs', authMiddleware, requireCandidate, async (req, res) => {
  try {
    const { limit, offset } = req.query;
    if (limit !== undefined || offset !== undefined) {
      const pageLimit = parsePageParameter(limit, 50);
      const pageOffset = parsePageParameter(offset, 0);
      if (!Number.isSafeInteger(pageLimit) || pageLimit < 1 || pageLimit > 100 ||
          !Number.isSafeInteger(pageOffset) || pageOffset < 0 || pageOffset > 100000) {
        return res.status(400).json({ message: 'Paginação inválida.' });
      }
      // Both page and count use the same read snapshot, including empty pages.
      const rows = await all(`
        WITH page AS (
          SELECT jobs.*, saved_jobs.createdAt AS savedAt
          FROM saved_jobs JOIN jobs ON jobs.id = saved_jobs.jobId
          WHERE saved_jobs.userId = ?
          ORDER BY saved_jobs.createdAt DESC, jobs.id DESC LIMIT ? OFFSET ?
        ), total AS (
          SELECT COUNT(*) AS count FROM saved_jobs
          JOIN jobs ON jobs.id = saved_jobs.jobId WHERE saved_jobs.userId = ?
        )
        SELECT total.count AS __total, page.*
        FROM total LEFT JOIN page ON 1=1 ORDER BY page.savedAt DESC, page.id DESC
      `, [req.user.id, pageLimit, pageOffset, req.user.id]);
      res.set('X-Total-Count', String(rows[0].__total));
      res.set('X-Page-Limit', String(pageLimit));
      res.set('X-Page-Offset', String(pageOffset));
      return res.json(rows.filter(row => row.id !== null).map(({ __total, ...row }) => row));
    }
    // Preserve the legacy unpaged response for the existing interface.
    const jobs = await all(`
      SELECT jobs.*, saved_jobs.createdAt AS savedAt
      FROM saved_jobs JOIN jobs ON jobs.id = saved_jobs.jobId
      WHERE saved_jobs.userId = ?
      ORDER BY saved_jobs.createdAt DESC, jobs.id DESC
    `, [req.user.id]);
    return res.json(jobs);
  } catch (error) {
    console.error('Erro ao listar vagas salvas:', error.message);
    return res.status(500).json({ message: 'Não foi possível listar as vagas salvas.' });
  }
});

app.put('/api/saved-jobs/:jobId', authMiddleware, requireCandidate, writeLimiter, async (req, res) => {
  const jobId = parseJobId(req.params.jobId);
  if (jobId === null) return res.status(400).json({ message: 'Informe uma vaga válida.' });
  try {
    const job = await get('SELECT id FROM jobs WHERE id = ?', [jobId]);
    if (!job) return res.status(404).json({ message: 'Vaga não encontrada.' });
    await run(`
      INSERT INTO saved_jobs (userId, jobId) VALUES (?, ?)
      ON CONFLICT(userId, jobId) DO NOTHING
    `, [req.user.id, jobId]);
    return res.json({ jobId, saved: true });
  } catch (error) {
    if (error.code === 'SQLITE_CONSTRAINT_FOREIGNKEY' ||
        (error.code === 'SQLITE_CONSTRAINT' && /FOREIGN KEY constraint failed/.test(error.message))) {
      return res.status(404).json({ message: 'Vaga não encontrada.' });
    }
    console.error('Erro ao salvar vaga:', error.message);
    return res.status(500).json({ message: 'Não foi possível salvar a vaga.' });
  }
});

app.delete('/api/saved-jobs/:jobId', authMiddleware, requireCandidate, writeLimiter, async (req, res) => {
  const jobId = parseJobId(req.params.jobId);
  if (jobId === null) return res.status(400).json({ message: 'Informe uma vaga válida.' });
  try {
    await run('DELETE FROM saved_jobs WHERE userId = ? AND jobId = ?', [req.user.id, jobId]);
    return res.status(204).end();
  } catch (error) {
    console.error('Erro ao remover vaga salva:', error.message);
    return res.status(500).json({ message: 'Não foi possível remover a vaga salva.' });
  }
});

app.post('/api/applications', authMiddleware, writeLimiter, async (req, res) => {
  try {
    if (req.user.role !== 'candidate') {
      return res.status(403).json({ message: 'Apenas candidatos podem se candidatar a vagas.' });
    }

    // Do not let JavaScript coerce arrays/objects into valid IDs (e.g. [1] -> 1).
    const submittedJobId = req.body?.jobId;
    const validIdType = (typeof submittedJobId === 'number' && Number.isSafeInteger(submittedJobId)) ||
      (typeof submittedJobId === 'string' && /^[1-9][0-9]*$/.test(submittedJobId));
    const jobId = validIdType ? Number(submittedJobId) : NaN;
    if (!Number.isSafeInteger(jobId) || jobId <= 0) {
      return res.status(400).json({ message: 'Informe uma vaga válida.' });
    }
    const job = await get('SELECT id, title, company FROM jobs WHERE id = ?', [jobId]);
    if (!job) return res.status(404).json({ message: 'Vaga não encontrada.' });

    const result = await run(
      `INSERT INTO applications (userId, jobId, jobTitle, company, name, email)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [req.user.id, job.id, job.title, job.company, req.user.name, req.user.email]
    );

    const created = await get('SELECT * FROM applications WHERE id = ?', [result.id]);
    return res.status(201).json(created);
  } catch (error) {
    if (error.code === 'SQLITE_CONSTRAINT_UNIQUE' ||
        (error.code === 'SQLITE_CONSTRAINT' && /UNIQUE constraint failed/.test(error.message))) {
      const duplicateApplication = error.message.endsWith(
        'UNIQUE constraint failed: applications.userId, applications.jobId'
      );
      return res.status(409).json({
        message: 'Você já se candidatou a esta vaga.',
        ...(duplicateApplication ? { code: 'APPLICATION_ALREADY_EXISTS' } : {}),
      });
    }
    console.error('Erro ao salvar candidatura:', error.message);
    return res.status(500).json({ message: 'Não foi possível registrar a candidatura.' });
  }
});

app.get('/api/applications', authMiddleware, async (req, res) => {
  try {
    const user = req.user;

    if (user.role !== 'candidate') {
      return res.status(403).json({ message: 'Acesso permitido apenas para candidatos.' });
    }

    const { limit, offset } = req.query;
    if (limit === undefined && offset === undefined) {
      // Preserve the original unpaged API for existing clients.
      return res.json(await all('SELECT * FROM applications WHERE userId = ? ORDER BY id DESC', [user.id]));
    }
    const pageLimit = parsePageParameter(limit, 50);
    const pageOffset = parsePageParameter(offset, 0);
    if (!Number.isSafeInteger(pageLimit) || pageLimit < 1 || pageLimit > 100 ||
        !Number.isSafeInteger(pageOffset) || pageOffset < 0 || pageOffset > 100000) {
      return res.status(400).json({ message: 'Paginação inválida.' });
    }
    // One SQLite statement gives the page and count from the same read snapshot,
    // including an empty page after the last row.
    const rows = await all(
      `WITH page AS (SELECT * FROM applications WHERE userId = ? ORDER BY id DESC LIMIT ? OFFSET ?),
            total AS (SELECT COUNT(*) AS count FROM applications WHERE userId = ?)
       SELECT total.count AS __total, page.* FROM total LEFT JOIN page ON 1=1 ORDER BY page.id DESC`,
      [user.id, pageLimit, pageOffset, user.id]
    );
    res.set('X-Total-Count', String(rows[0].__total));
    res.set('X-Page-Limit', String(pageLimit));
    res.set('X-Page-Offset', String(pageOffset));
    return res.json(rows.filter(row => row.id !== null).map(({ __total, ...row }) => row));
  } catch (error) {
    console.error('Erro ao listar candidaturas:', error);
    return res.status(500).json({ message: 'Erro ao listar candidaturas.' });
  }
});

app.get('/api/privacy/export', authMiddleware, requireCandidate, exportLimiter, async (req, res) => {
  const limit = parsePageParameter(req.query.limit, 100);
  const offset = parsePageParameter(req.query.offset, 0);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
      !Number.isSafeInteger(offset) || offset < 0) {
    return res.status(400).json({ message: 'Paginação inválida.' });
  }
  try {
    const [applications, savedJobs] = await Promise.all([
      all(`SELECT jobId, jobTitle, company, name, email, status, createdAt FROM applications
           WHERE userId = ? ORDER BY id LIMIT ? OFFSET ?`, [req.user.id, limit + 1, offset]),
      all(`SELECT jobId, createdAt FROM saved_jobs
           WHERE userId = ? ORDER BY jobId LIMIT ? OFFSET ?`, [req.user.id, limit + 1, offset])
    ]);
    return res.json({
      profile: { name: req.user.name, email: req.user.email },
      applications: applications.slice(0, limit),
      savedJobs: savedJobs.slice(0, limit),
      nextOffset: applications.length > limit || savedJobs.length > limit ? offset + limit : null
    });
  } catch (error) {
    console.error('Erro ao exportar dados da conta:', error.code);
    return res.status(500).json({ message: 'Não foi possível exportar os dados.' });
  }
});

app.use('/api', (req, res) => res.status(404).json({ message: 'Endpoint da API não encontrado.' }));

// Keep the page self-contained while allowing only its exact inline script/style.
// No wildcard or 'unsafe-inline': injected markup cannot run arbitrary scripts.
const indexPath = path.join(__dirname, 'index.html');
const indexSource = fs.readFileSync(indexPath, 'utf8');
function inlineBlockHashes(tag) {
  const tagRegex = new RegExp('<' + tag + '(?:\\s[^>]*)?>([\\s\\S]*?)<\\/' + tag + '>', 'gi');
  return [...indexSource.matchAll(tagRegex)].map((match) =>
    "'sha256-" + createHash('sha256').update(match[1], 'utf8').digest('base64') + "'"
  );
}
const pageCsp = [
  "default-src 'none'",
  "script-src 'self' " + inlineBlockHashes('script').join(' '),
  "style-src 'self' " + inlineBlockHashes('style').join(' '),
  "connect-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "object-src 'none'"
].join('; ');

// Never mount the repository root: it contains source code and configuration.
app.get('/', (req, res) => {
  res.set('Content-Security-Policy', pageCsp);
  res.sendFile(indexPath);
});

app.use((req, res) => res.status(404).json({ message: 'Recurso não encontrado.' }));


async function provisionCompany(email, companyName) {
  const normalizedEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
  const company = typeof companyName === 'string' ? companyName.trim() : '';
  if (!normalizedEmail || !company || company.length > 160) throw new Error('Informe e-mail existente e empresa com 1 a 160 caracteres.');
  const result = await run('UPDATE users SET role = ?, companyName = ? WHERE email = ?', ['company', company, normalizedEmail]);
  if (result.changes !== 1) throw new Error('Conta não encontrada. Cadastre a conta antes do provisionamento.');
}
function start() {
  return Promise.all([initializeDatabase(), rateStore.ready]).then(() => {
    const server = app.listen(PORT, HOST, () => {
      console.log(`Servidor iniciado em http://${HOST}:${PORT}`);
    });
    registration.startWorker(server);
    return server;
  });
}

if (require.main === module) {
  const operation = process.argv[2] === '--provision-company'
    ? initializeDatabase().then(() => provisionCompany(process.argv[3], process.argv[4])).finally(() => db.close())
    : start();
  operation.catch((error) => {
    console.error('Erro na inicialização do banco:', error.message);
    process.exitCode = 1;
  });
}

module.exports = { app, db, initializeDatabase, start, provisionCompany, resetAuthAttemptBuckets, registration };
