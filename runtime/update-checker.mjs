import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveAntigravityPath } from './paths.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REMOTE_PKG_URL = 'https://raw.githubusercontent.com/yuwenlong/agy-hud/main/package.json';
export const MAX_RESPONSE_BYTES = 256 * 1024;
const STATUS_FILE = resolveAntigravityPath('agy-hud-update-status.json');

export function fetchRemoteVersion(url = REMOTE_PKG_URL, optionsOrTimeout = 10_000) {
  const rawTimeout = typeof optionsOrTimeout === 'number' ? optionsOrTimeout : optionsOrTimeout?.timeoutMs;
  const timeoutMs = typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : 10_000;
  const getImpl = typeof optionsOrTimeout === 'object' && typeof optionsOrTimeout?.getImpl === 'function'
    ? optionsOrTimeout.getImpl
    : https.get;

  return new Promise((resolve, reject) => {
    let settled = false;
    let wallTimer = null;
    const finishResolve = (value) => {
      if (settled) return;
      settled = true;
      if (wallTimer !== null) clearTimeout(wallTimer);
      resolve(value);
    };
    const finishReject = (err) => {
      if (settled) return;
      settled = true;
      if (wallTimer !== null) clearTimeout(wallTimer);
      reject(err);
    };

    let parsed;
    try {
      parsed = new URL(url);
    } catch (err) {
      finishReject(err);
      return;
    }

    let req;
    wallTimer = setTimeout(() => {
      const err = new Error('Request timed out');
      finishReject(err);
      try { req?.destroy(err); } catch {}
    }, timeoutMs);
    wallTimer.unref?.();

    try {
      req = getImpl(parsed, { timeout: timeoutMs }, (response) => {
        response.on('error', finishReject);
        response.on('close', () => {
          if (!response.complete) {
            finishReject(new Error('Response closed prematurely'));
          }
        });
        if (response.statusCode !== 200) {
          finishReject(new Error(`Failed to fetch version: ${response.statusCode}`));
          response.resume();
          try { req?.destroy(); } catch {}
          return;
        }
        const chunks = [];
        let totalBytes = 0;
        response.on('data', (chunk) => {
          if (settled) return;
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          totalBytes += buf.length;
          if (totalBytes > MAX_RESPONSE_BYTES) {
            const err = new Error('Response too large');
            finishReject(err);
            try { req?.destroy(err); } catch {}
            return;
          }
          chunks.push(buf);
        });
        response.on('end', () => {
          try {
            const pkg = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            finishResolve(pkg.version);
          } catch (err) {
            finishReject(err);
          }
        });
      });
    } catch (err) {
      finishReject(err);
      return;
    }

    req.on('timeout', () => {
      const err = new Error('Request timed out');
      finishReject(err);
      try { req.destroy(err); } catch {}
    });
    req.on('error', finishReject);
  });
}

function parseVersionParts(version) {
  if (typeof version !== 'string') return null;
  const cleaned = version.trim().replace(/^v/i, '').split('-')[0];
  if (!/^\d+(?:\.\d+)*$/.test(cleaned)) return null;
  return cleaned.split('.').map((n) => parseInt(n, 10));
}

export function isRemoteVersionNewer(remoteVersion, localVersion) {
  const remote = parseVersionParts(remoteVersion);
  const local = parseVersionParts(localVersion);
  if (!remote || !local) return false;
  const len = Math.max(remote.length, local.length);
  for (let i = 0; i < len; i++) {
    const r = remote[i] || 0;
    const l = local[i] || 0;
    if (r > l) return true;
    if (r < l) return false;
  }
  return false;
}

export function getLocalPackageVersion() {
  const candidates = [
    path.join(__dirname, '..', 'package.json'),
    path.join(__dirname, '..', '..', 'package.json'),
  ];
  for (const pkgPath of candidates) {
    try {
      if (fs.existsSync(pkgPath)) {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
        if (pkg && typeof pkg.version === 'string') return pkg.version;
      }
    } catch {}
  }
  return null;
}

export async function runUpdateCheck(statusFile = STATUS_FILE) {
  try {
    const localVersion = getLocalPackageVersion();
    if (!localVersion) return;

    const remoteVersion = await fetchRemoteVersion();
    const updateAvailable = isRemoteVersionNewer(remoteVersion, localVersion);
    const status = {
      lastCheck: Date.now(),
      updateAvailable,
      latestVersion: remoteVersion,
      localVersion,
    };
    fs.mkdirSync(path.dirname(statusFile), { recursive: true });
    fs.writeFileSync(statusFile, JSON.stringify(status, null, 2));
  } catch {
    try {
      const current = fs.existsSync(statusFile)
        ? JSON.parse(fs.readFileSync(statusFile, 'utf8'))
        : {};
      current.lastCheck = Date.now();
      fs.mkdirSync(path.dirname(statusFile), { recursive: true });
      fs.writeFileSync(statusFile, JSON.stringify(current, null, 2));
    } catch {}
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runUpdateCheck();
  process.exit(0);
}
