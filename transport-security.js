function requireSecureTransport(req, res, next) {
  if (process.env.NODE_ENV !== 'production' || req.path === '/api/health') {
    return next();
  }

  if (!req.secure) {
    return res.status(403).json({
      message: 'Conexões HTTPS são obrigatórias em produção.'
    });
  }

  res.set('Strict-Transport-Security', 'max-age=31536000');
  return next();
}

module.exports = { requireSecureTransport };
