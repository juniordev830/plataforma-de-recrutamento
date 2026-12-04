const AUTHORIZATION_MAX_LENGTH = 8192;

function readBearerToken(rawHeaders) {
  let authorization;
  for (let index = 0; index < rawHeaders.length; index += 2) {
    if (rawHeaders[index].toLowerCase() !== 'authorization') continue;
    // Node may normalize repeated fields in req.headers, so use the raw pairs.
    if (authorization !== undefined) return null;
    authorization = rawHeaders[index + 1];
  }

  if (typeof authorization !== 'string' ||
      authorization.length > AUTHORIZATION_MAX_LENGTH ||
      !authorization.startsWith('Bearer ')) return null;
  const token = authorization.slice('Bearer '.length);
  return token && !/[\s,]/.test(token) ? token : null;
}

module.exports = { readBearerToken };
