const fs = require('node:fs');
const path = require('node:path');

const suffixes = ['', '-journal', '-wal', '-shm'];

// Fail before opening either SQLite connection. A database name cannot also
// name the other database or one of its SQLite-managed auxiliary files.
function validateDatabasePaths(database, limits) {
  const invalid = () => new Error('Use destinos SQLite regulares, distintos e sem links físicos ou simbólicos.');
  try {
    const canonical = filename => {
      // SQLite recognizes this sentinel without opening an on-disk database.
      // Never turn an explicit memory-only request into a persistent file.
      if (filename === ":memory:") throw invalid();
      const resolved = path.resolve(filename);
      return path.join(fs.realpathSync(path.dirname(resolved)), path.basename(resolved));
    };
    const targets = [canonical(database), canonical(limits)];
    const names = targets.flatMap(target => suffixes.map(suffix => target + suffix));
    const key = value => process.platform === 'win32' ? value.toLowerCase() : value;
    if (new Set(names.map(key)).size !== names.length) throw invalid();
    const identities = new Set();
    for (const filename of names) {
      const info = fs.lstatSync(filename, { throwIfNoEntry: false, bigint: true });
      if (!info) continue;
      if (!info.isFile() || info.nlink !== 1n) throw invalid();
      if (info.ino !== 0n) {
        const identity = `${info.dev}:${info.ino}`;
        if (identities.has(identity)) throw invalid();
        identities.add(identity);
      }
    }
    return targets;
  } catch {
    // Do not expose the configured filenames or native filesystem diagnostics.
    throw invalid();
  }
}

module.exports = { validateDatabasePaths };
