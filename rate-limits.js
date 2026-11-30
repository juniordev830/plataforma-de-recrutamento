const sqlite3 = require('@vscode/sqlite3');
const { createHmac } = require('node:crypto');
const { isIP } = require('node:net');

function normalizeIP(value) {
  const ip = String(value || '').replace(/^::ffff:(?=\d+\.)/i, '');
  if (isIP(ip) === 4) return ip;
  if (isIP(ip) !== 6) return 'unknown';
  const parts = ip.toLowerCase().split('::');
  const left = parts[0].split(':').filter(Boolean);
  const right = (parts[1] || '').split(':').filter(Boolean);
  const groups = parts.length === 2 ? [...left, ...Array(Math.max(0, 8-left.length-right.length)).fill('0'), ...right] : left;
  return groups.slice(0,4).map(g=>Number.parseInt(g,16).toString(16)).join(':') + '::/64';
}

function createRateStore(filename, secret, { now = Date.now } = {}) {
  let db;
  const opened = new Promise((resolve,reject) => {
    db = new sqlite3.Database(filename,error=>error?reject(error):resolve());
  });
  const execute = (sql, values=[]) => new Promise((resolve,reject) => db.run(sql,values,error=>error?reject(error):resolve()));
  const query = (sql, values) => new Promise((resolve,reject) => db.get(sql,values,(error,row)=>error?reject(error):resolve(row)));
  const ready = opened.then(async () => {
    db.configure('busyTimeout',5000);
    db.serialize();
    await execute('CREATE TABLE IF NOT EXISTS request_limits (key TEXT PRIMARY KEY, attempts INTEGER NOT NULL, expires INTEGER NOT NULL)');
    await execute('CREATE INDEX IF NOT EXISTS request_limits_expiry ON request_limits(expires)');
  });
  let nextCleanup=0;
  async function consume(scope, identity, limit, windowMs) {
    await ready;
    const timestamp=now();
    if (timestamp >= nextCleanup) {
      await execute('DELETE FROM request_limits WHERE expires <= ?', [timestamp]);
      nextCleanup=timestamp+60000;
    }
    const window=Math.floor(timestamp/windowMs), expires=(window+1)*windowMs;
    const key=createHmac('sha256',secret).update(`${scope}:${window}:${identity}`).digest('hex');
    const row=await query(`INSERT INTO request_limits(key,attempts,expires) VALUES (?,1,?)
      ON CONFLICT(key) DO UPDATE SET attempts=attempts+1 RETURNING attempts`,[key,expires]);
    return { allowed:row.attempts<=limit, limit, remaining:Math.max(0,limit-row.attempts), reset:Math.max(1,Math.ceil((expires-timestamp)/1000)) };
  }
  return {consume, async clear(){await ready;await execute('DELETE FROM request_limits');},
    close(){return new Promise((resolve,reject)=>db.close(e=>e?reject(e):resolve()));}, ready};
}

function createLimiter(store, scope, limit, windowMs, identity=req=>normalizeIP(req.ip || req.socket?.remoteAddress)) {
  return async (req,res,next) => {
    try {
      const quota=await store.consume(scope,identity(req),limit,windowMs);
      res.set('RateLimit-Limit',String(quota.limit));
      res.set('RateLimit-Remaining',String(quota.remaining));
      res.set('RateLimit-Reset',String(quota.reset));
      res.set('RateLimit-Policy',`${limit};w=${Math.ceil(windowMs/1000)}`);
      if (!quota.allowed) {
        res.set('Retry-After',String(quota.reset));
        return res.status(429).json({message:'Muitas requisições. Aguarde antes de tentar novamente.'});
      }
      return next();
    } catch {
      res.set('Retry-After','1');
      return res.status(503).json({message:'Controle de requisições temporariamente indisponível.'});
    }
  };
}
module.exports={createRateStore,createLimiter,normalizeIP};
