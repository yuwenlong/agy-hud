import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import { resolveAntigravityPath } from '../paths.mjs';
import {
  FALLBACK_AGENT_MODEL_IDS,
  discoverAgentModelIds,
  resolveDeprecatedIds,
  normalizeQuotaModels,
  createUnavailableQuotaResult,
  isQuotaImageModel,
  modelProviderKey,
} from './models.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_ENDPOINTS = ['https://daily-cloudcode-pa.googleapis.com'];
export const AICODE_ENDPOINT = 'https://aicode.googleapis.com';
const USERINFO_ENDPOINTS = [
  'https://openidconnect.googleapis.com/v1/userinfo',
  'https://www.googleapis.com/oauth2/v3/userinfo',
];

function isNativeFetch(fn) {
  if (typeof fn !== 'function') return false;
  const src = Function.prototype.toString.call(fn);
  return src.includes('internal/deps/undici/undici') || src.includes('[native code]');
}

function readCloudConfig() {
  const candidates = [
    path.join(process.cwd(), 'agy-hud.config.json'),
    resolveAntigravityPath('agy-hud.json'),
    resolveAntigravityPath(path.join('agy-hud', 'config.json')),
    resolveAntigravityPath(path.join('agy-hud-runtime', 'runtime', 'agy-hud.config.json')),
  ];
  for (const file of candidates) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {}
  }
  return {};
}

function getEnvProxyUrl(targetUrl, env = process.env) {
  if (!env) return null;
  let parsedTarget;
  try {
    parsedTarget = new URL(String(targetUrl));
  } catch {
    return null;
  }
  const noProxy = env.NO_PROXY || env.no_proxy;
  if (noProxy) {
    const host = parsedTarget.hostname.toLowerCase();
    for (const entry of noProxy.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)) {
      if (entry === '*' || host === entry || host.endsWith(entry.startsWith('.') ? entry : `.${entry}`)) {
        return null;
      }
    }
  }
  if (parsedTarget.protocol === 'https:') {
    return env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy || env.ALL_PROXY || env.all_proxy || null;
  }
  return env.HTTP_PROXY || env.http_proxy || env.ALL_PROXY || env.all_proxy || null;
}

function fetchViaEnvProxy(targetUrl, options = {}, proxyUrl) {
  return new Promise((resolve, reject) => {
    let target;
    let proxy;
    try {
      target = new URL(String(targetUrl));
      proxy = new URL(String(proxyUrl));
    } catch (err) {
      reject(err);
      return;
    }
    const method = options.method || 'GET';
    const headers = { Connection: 'close', ...(options.headers || {}) };
    const bodyBuffer = options.body !== undefined && options.body !== null ? Buffer.from(String(options.body), 'utf8') : null;
    if (bodyBuffer && !headers['Content-Length'] && !headers['content-length']) {
      headers['Content-Length'] = String(bodyBuffer.length);
    }

    let settled = false;
    let connectReq = null;
    let innerReq = null;
    let tunnelSocket = null;

    const cleanup = () => {
      if (options.signal) options.signal.removeEventListener('abort', onAbort);
    };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      try { connectReq?.destroy(); } catch {}
      try { innerReq?.destroy(); } catch {}
      try { tunnelSocket?.destroy(); } catch {}
      reject(err);
    };
    const onAbort = () => {
      const abortErr = new Error('The operation was aborted');
      abortErr.name = 'AbortError';
      fail(abortErr);
    };
    if (options.signal) {
      if (options.signal.aborted) {
        onAbort();
        return;
      }
      options.signal.addEventListener('abort', onAbort, { once: true });
    }
    const handleResponse = (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        if (settled) return;
        settled = true;
        cleanup();
        try { tunnelSocket?.destroy(); } catch {}
        const rawText = Buffer.concat(chunks).toString('utf8');
        const status = res.statusCode || 0;
        resolve({
          ok: status >= 200 && status < 300,
          status,
          text: async () => rawText,
          json: async () => JSON.parse(rawText),
        });
      });
      res.on('error', fail);
    };

    const proxyPort = Number(proxy.port) || (proxy.protocol === 'https:' ? 443 : 80);
    const proxyAuth = (proxy.username || proxy.password)
      ? `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64')}`
      : null;

    if (target.protocol === 'https:') {
      const targetPort = Number(target.port) || 443;
      const connectHeaders = { Host: `${target.hostname}:${targetPort}` };
      if (proxyAuth) connectHeaders['Proxy-Authorization'] = proxyAuth;
      connectReq = (proxy.protocol === 'https:' ? https : http).request({
        host: proxy.hostname,
        port: proxyPort,
        method: 'CONNECT',
        path: `${target.hostname}:${targetPort}`,
        headers: connectHeaders,
      });
      connectReq.on('connect', (res, socket, head) => {
        if (res.statusCode !== 200) {
          socket.destroy();
          fail(new Error(`Proxy CONNECT failed with status ${res.statusCode}`));
          return;
        }
        if (head && head.length > 0) socket.unshift(head);
        tunnelSocket = tls.connect({ socket, servername: target.hostname });
        tunnelSocket.on('error', fail);
        innerReq = http.request({
          host: target.hostname,
          port: targetPort,
          method,
          path: `${target.pathname}${target.search}`,
          headers,
          createConnection: () => tunnelSocket,
        }, handleResponse);
        innerReq.on('error', fail);
        if (bodyBuffer) innerReq.write(bodyBuffer);
        innerReq.end();
      });
      connectReq.on('error', fail);
      connectReq.end();
    } else {
      const reqHeaders = { ...headers, Host: target.host };
      if (proxyAuth) reqHeaders['Proxy-Authorization'] = proxyAuth;
      innerReq = (proxy.protocol === 'https:' ? https : http).request({
        host: proxy.hostname,
        port: proxyPort,
        method,
        path: target.toString(),
        headers: reqHeaders,
      }, handleResponse);
      innerReq.on('error', fail);
      if (bodyBuffer) innerReq.write(bodyBuffer);
      innerReq.end();
    }
  });
}

async function cloudFetch(url, options = {}) {
  if (!isNativeFetch(globalThis.fetch)) {
    return globalThis.fetch(url, options);
  }
  const envProxyActive = process.env.NODE_USE_ENV_PROXY === '1'
    || (Array.isArray(process.execArgv) && process.execArgv.includes('--use-env-proxy'));
  if (!envProxyActive) {
    const proxyUrl = getEnvProxyUrl(url);
    if (proxyUrl && /^https?:\/\//i.test(proxyUrl)) {
      return fetchViaEnvProxy(url, options, proxyUrl);
    }
  }
  return globalThis.fetch(url, options);
}

let cachedPkgVersion = null;
function getPackageVersion() {
  if (cachedPkgVersion) return cachedPkgVersion;
  try {
    cachedPkgVersion = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8')).version;
  } catch {
    cachedPkgVersion = '0.0.0';
  }
  return cachedPkgVersion;
}

function getPlatformArch() {
  const plat = { darwin: 'darwin', linux: 'linux', win32: 'windows' }[process.platform] || process.platform;
  const arch = { x64: 'amd64', arm64: 'arm64', ia32: '386' }[process.arch] || process.arch;
  return `${plat}/${arch}`;
}

export function buildHeaders(accessToken) {
  return {
    Authorization: `Bearer ${accessToken}`,
    'Content-Type': 'application/json',
    'User-Agent': `antigravity/${getPackageVersion()} ${getPlatformArch()}`,
    'X-Goog-Api-Client': `gl-node/${process.versions.node}`,
    'Client-Metadata': JSON.stringify({
      ideType: 'IDE_UNSPECIFIED',
      platform: 'PLATFORM_UNSPECIFIED',
      pluginType: 'GEMINI',
    }),
  };
}

export function resolveEndpoints(config = {}) {
  if (process.env.AGY_HUD_ENDPOINTS) {
    return process.env.AGY_HUD_ENDPOINTS.split(',').map((s) => s.trim()).filter(Boolean);
  }
  return (config && config.endpoints) || DEFAULT_ENDPOINTS;
}

export function extractTierName(data) {
  if (data.paidTier && data.paidTier.name) return data.paidTier.name;
  const nonFree = (data.allowedTiers || []).find((t) => t.id !== 'free-tier');
  if (nonFree && nonFree.name) return nonFree.name;
  if (data.allowedTiers && data.allowedTiers.length > 0) return data.allowedTiers[0].name;
  return null;
}

export async function fetchAccountEmail(accessToken) {
  for (const endpoint of USERINFO_ENDPOINTS) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 5000);
    try {
      const r = await cloudFetch(endpoint, {
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: controller.signal,
      });
      if (!r.ok) continue;
      const data = await r.json();
      if (data && typeof data.email === 'string') return data.email;
    } catch {} finally {
      clearTimeout(timeoutId);
    }
  }
  return null;
}

export async function fetchTierFromCloud(accessToken) {
  const config = readCloudConfig();
  for (const endpoint of resolveEndpoints(config)) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 5000);
    try {
      const r = await cloudFetch(`${endpoint}/v1internal:loadCodeAssist`, {
        method: 'POST',
        headers: buildHeaders(accessToken),
        body: JSON.stringify({
          cloudaicompanionProject: '',
          metadata: { ideType: 'IDE_UNSPECIFIED', platform: 'PLATFORM_UNSPECIFIED', pluginType: 'GEMINI' },
        }),
        signal: controller.signal,
      });
      if (!r.ok) continue;
      const data = await r.json();
      return extractTierName(data);
    } catch {} finally {
      clearTimeout(timeoutId);
    }
  }
  return null;
}

export function parseQuotaSummary(data, observedAt) {
  const groups = Array.isArray(data?.groups)
    ? data.groups
    : (Array.isArray(data?.quotaSummary?.groups) ? data.quotaSummary.groups : null);
  if (!groups) return null;
  const result = { google: {}, claude: {}, argon: {} };
  const observation = Number.isFinite(observedAt) ? { observedAt } : {};
  let hasAny = false;
  const isArgonBucketId = (idLower) => idLower.includes('argon') && !idLower.includes('orchestrator');
  for (const group of groups) {
    if (!group || !Array.isArray(group.buckets)) continue;
    const buckets = group.buckets;
    const displayName = (group.displayName || group.groupName || '').toLowerCase();
    const hasArgonBucket = buckets.some((b) => b && typeof b.bucketId === 'string' && isArgonBucketId(b.bucketId.toLowerCase()));
    const hasOrchestratorBucket = buckets.some((b) => b && typeof b.bucketId === 'string' && b.bucketId.toLowerCase().includes('orchestrator'));
    const hasGeminiBucket = buckets.some((b) => {
      if (!b || typeof b.bucketId !== 'string') return false;
      const idLower = b.bucketId.toLowerCase();
      return idLower.startsWith('gemini-') && !isArgonBucketId(idLower);
    });
    const has3pBucket = buckets.some((b) => b && typeof b.bucketId === 'string' && b.bucketId.toLowerCase().startsWith('3p-'));
    const isArgonGroupName = displayName.includes('argon') && !displayName.includes('orchestrator');
    let defaultTarget = null;
    if (!hasGeminiBucket && !has3pBucket && !hasOrchestratorBucket && (isArgonGroupName || hasArgonBucket)) defaultTarget = 'argon';
    else if (displayName.includes('gemini') || displayName.includes('google') || displayName.includes('orchestrator') || hasGeminiBucket || hasOrchestratorBucket) defaultTarget = 'google';
    else if (displayName.includes('claude') || displayName.includes('gpt') || displayName.includes('3p') || displayName.includes('third') || has3pBucket) defaultTarget = 'claude';
    else continue;

    const isMixedWithArgon = (hasGeminiBucket || hasOrchestratorBucket || has3pBucket) && hasArgonBucket;

    for (const b of buckets) {
      if (!b) continue;
      const bucketId = typeof b.bucketId === 'string' ? b.bucketId : '';
      const bucketIdLower = bucketId.toLowerCase();
      const bucketTarget = (isMixedWithArgon && isArgonBucketId(bucketIdLower)) ? 'argon' : defaultTarget;
      const windowLower = String(b.window || b.refreshWindowLabel || '').toLowerCase();
      const winType = (windowLower === 'weekly' || bucketIdLower.includes('weekly'))
        ? 'weekly'
        : (windowLower === '5h' || bucketIdLower.includes('5h') || bucketIdLower.includes('fivehour')) ? 'fiveHour' : null;
      if (!winType) continue;

      if (b.disabled === true) {
        // disabled 桶表明该窗口当前不适用（例如周额度耗尽时 5h 窗口停用）：
        // 保留为「100% 且无倒计时」占位，避免渲染出并不存在的重置时间
        if (!result[bucketTarget][winType]) {
          result[bucketTarget][winType] = { remainingFraction: 1, resetTime: null, disabled: true, ...observation };
          hasAny = true;
        }
        continue;
      }
      const hasNoResetTime = b.resetTime === undefined || b.resetTime === null || b.resetTime === '';
      const ts = typeof b.resetTime === 'string' && b.resetTime !== '' ? Date.parse(b.resetTime) : Number.NaN;
      // Proto3 在满额时可能省略 resetTime 或填 Unix 零点，视为合法确认满额桶（不覆盖同组已存在的 < 1 桶）
      if (b.remainingFraction === 1 && (hasNoResetTime || ts === 0)) {
        if (!result[bucketTarget][winType]) {
          result[bucketTarget][winType] = { remainingFraction: 1, resetTime: null, ...observation };
          hasAny = true;
        }
        continue;
      }
      if (!Number.isFinite(ts)) continue;
      let rf = typeof b.remainingFraction === 'number' ? b.remainingFraction : 0;
      if (!Number.isFinite(rf) || rf < 0) rf = 0;
      if (rf > 1) rf = 1;

      const existing = result[bucketTarget][winType];
      if (!existing || rf < existing.remainingFraction) {
        result[bucketTarget][winType] = { remainingFraction: rf, resetTime: b.resetTime, ...observation };
        hasAny = true;
      }
    }
  }
  if (!hasAny) return null;
  if (!result.google.weekly && !result.google.fiveHour) delete result.google;
  if (!result.claude.weekly && !result.claude.fiveHour) delete result.claude;
  if (!result.argon.weekly && !result.argon.fiveHour) delete result.argon;
  if (Object.keys(result).length === 0) return null;
  return result;
}

export function enrichModelsWithQuotaSummary(models, summary) {
  if (!Array.isArray(models) || !summary) return models;
  const hasGoogle = summary.google && (summary.google.weekly || summary.google.fiveHour);
  const hasClaude = summary.claude && (summary.claude.weekly || summary.claude.fiveHour);
  const hasArgon = summary.argon && (summary.argon.weekly || summary.argon.fiveHour);
  if (!hasGoogle && !hasClaude && !hasArgon) return models;
  return models.map((m) => {
    if (isQuotaImageModel(m)) return m;
    const key = modelProviderKey(m);
    if (!key) return m;
    const providerSummary = summary[key];
    if (!providerSummary) return m;
    const windows = { ...(m.windows || {}) };
    if (providerSummary.weekly) {
      windows.weekly = providerSummary.weekly;
    }
    if (providerSummary.fiveHour) {
      windows.fiveHour = providerSummary.fiveHour;
    }
    return { ...m, windows };
  });
}

/**
 * 合并服务端 provider 摘要与模型级配额窗口：
 * - 先过滤已过期（resetTime <= now）的摘要与模型窗口；
 * - 正常情况下保持未过期的服务端权威摘要优先（含 disabled: true 停用窗口）；
 * - 若摘要缺席、已过期，或摘要为非停用满额（100%）而模型级窗口存在未过期的真实消耗（< 1），
 *   则采用更紧缺的模型级窗口；若同 provider 摘要已被实测模型证实为伪满额旧池，
 *   则同时拒收该摘要里缺席模型窗口的连带假 100%，避免在原生 stdin.quota 到达前显示虚假满额。
 */
export function backfillProviderQuotaFromModels(models, summary, now = Date.now()) {
  const list = Array.isArray(models) ? models : [];
  const isLiveWindow = (win) => {
    if (!win || typeof win.remainingFraction !== 'number' || !Number.isFinite(win.remainingFraction)) return false;
    if (win.resetTime) {
      const ts = Date.parse(win.resetTime);
      if (Number.isFinite(ts) && ts <= now) return false;
    }
    return true;
  };
  const out = {};
  for (const key of ['google', 'claude', 'argon']) {
    const fromSummary = summary?.[key] || null;
    const fromModels = {};
    for (const m of list) {
      if (isQuotaImageModel(m) || modelProviderKey(m) !== key) continue;
      for (const winKey of ['fiveHour', 'weekly']) {
        const win = m.windows?.[winKey];
        if (!isLiveWindow(win)) continue;
        const cur = fromModels[winKey];
        if (!cur || win.remainingFraction < cur.remainingFraction) {
          fromModels[winKey] = { ...win, resetTime: win.resetTime ?? null };
        }
      }
    }

    const isStaleFullSummary = (winKey) => {
      const s = fromSummary?.[winKey];
      const m = fromModels[winKey];
      return Boolean(s && isLiveWindow(s) && !s.disabled && s.remainingFraction >= 1 && m && m.remainingFraction < 1);
    };
    const summaryContradictedByModels = isStaleFullSummary('fiveHour') || isStaleFullSummary('weekly');

    const pick = (winKey) => {
      const rawSum = fromSummary?.[winKey];
      const fromSum = isLiveWindow(rawSum) ? rawSum : null;
      const fromMod = fromModels[winKey] || null;
      if (!fromSum) return fromMod;
      if (!fromMod) {
        if (!fromSum.disabled && fromSum.remainingFraction >= 1 && summaryContradictedByModels) {
          return null;
        }
        return fromSum;
      }
      if (!fromSum.disabled && fromSum.remainingFraction >= 1 && fromMod.remainingFraction < 1) {
        return fromMod;
      }
      return fromSum;
    };

    const weekly = pick('weekly');
    const group = {};
    if (weekly) group.weekly = weekly;
    if (weekly && weekly.remainingFraction <= 0) {
      // 周额度耗尽时 5h 窗口不适用（与 agy /usage 的 disabled 文案一致）
      group.fiveHour = { remainingFraction: 1, resetTime: null, disabled: true, observedAt: weekly.observedAt };
    } else {
      const five = pick('fiveHour');
      if (five) group.fiveHour = five;
    }
    if (group.fiveHour || group.weekly) out[key] = group;
  }
  return Object.keys(out).length > 0 ? out : null;
}

function mergeProviderQuotas(primary, secondary) {
  if (!primary && !secondary) return null;
  if (!primary) return secondary;
  if (!secondary) return primary;
  const merged = { ...secondary, ...primary };
  for (const key of ['google', 'claude', 'argon']) {
    if (secondary[key] || primary[key]) merged[key] = { ...(secondary[key] || {}), ...(primary[key] || {}) };
  }
  return merged;
}

export async function fetchQuotaStatusFromAICode(accessToken, config = {}) {
  const endpoint = (config && config.aicodeEndpoint) || process.env.AGY_HUD_AICODE_ENDPOINT || AICODE_ENDPOINT;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 5000);
  try {
    const r = await cloudFetch(`${endpoint}/v1alpha:fetchQuotaStatus`, {
      method: 'GET',
      headers: buildHeaders(accessToken),
      signal: controller.signal,
    });
    if (!r.ok) return null;
    return parseQuotaSummary(await r.json(), Date.now());
  } catch {
    return null;
  } finally {
    clearTimeout(timeoutId);
  }
}

export async function fetchUserQuotaSummaryFromCloud(accessToken, injectedConfig) {
  const config = injectedConfig || readCloudConfig();
  let summary = null;
  for (const endpoint of resolveEndpoints(config)) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 5000);
    try {
      const r = await cloudFetch(`${endpoint}/v1internal:retrieveUserQuotaSummary`, {
        method: 'POST',
        headers: buildHeaders(accessToken),
        body: JSON.stringify({}),
        signal: controller.signal,
      });
      if (!r.ok) continue;
      const parsed = parseQuotaSummary(await r.json(), Date.now());
      if (parsed) {
        summary = parsed;
        break;
      }
    } catch {} finally {
      clearTimeout(timeoutId);
    }
  }
  const hasCustomEndpoints = Boolean(process.env.AGY_HUD_ENDPOINTS || (config && Array.isArray(config.endpoints)));
  const shouldSupplementFromAICode = Boolean((config && config.aicodeEndpoint) || !hasCustomEndpoints);
  if (shouldSupplementFromAICode && (!summary || !summary.google || !summary.claude)) {
    const aicodeSummary = await fetchQuotaStatusFromAICode(accessToken, config);
    if (aicodeSummary) summary = mergeProviderQuotas(summary, aicodeSummary);
  }
  return summary;
}

export async function fetchQuotaFromCloud(accessToken) {
  let sawAuthFailure = false;
  const config = readCloudConfig();
  const endpoints = resolveEndpoints(config);
  const envModelIds = process.env.AGY_HUD_INTERESTING_MODELS
    ? process.env.AGY_HUD_INTERESTING_MODELS.split(',').map((s) => s.trim()).filter(Boolean)
    : null;

  const summaryPromise = fetchUserQuotaSummaryFromCloud(accessToken, config).catch(() => null);
  let normalized = null;
  for (const endpoint of endpoints) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 5000);
    try {
      const r = await cloudFetch(`${endpoint}/v1internal:fetchAvailableModels`, {
        method: 'POST',
        headers: buildHeaders(accessToken),
        body: JSON.stringify({}),
        signal: controller.signal,
      });
      if (!r.ok) {
        if (r.status === 401 || r.status === 403) sawAuthFailure = true;
        continue;
      }
      const data = await r.json();
      const models = data.models || {};
      let interestingModelIds = envModelIds
        || config.interestingModels
        || resolveDeprecatedIds(discoverAgentModelIds(data) || FALLBACK_AGENT_MODEL_IDS, data);
      if (data && data.models) {
        const imageModelIds = Object.keys(data.models).filter((id) => id.includes('-image') || id.toLowerCase().includes('image'));
        interestingModelIds = [...new Set([...interestingModelIds, ...imageModelIds])];
      }
      normalized = normalizeQuotaModels(models, interestingModelIds);
      break;
    } catch {} finally {
      clearTimeout(timeoutId);
    }
  }
  if (!normalized) {
    return createUnavailableQuotaResult(sawAuthFailure ? 'auth_failed' : 'quota_fetch_failed');
  }
  try {
    const summary = await summaryPromise;
    const resolvedSummary = backfillProviderQuotaFromModels(normalized, summary, Date.now());
    if (resolvedSummary) {
      normalized = enrichModelsWithQuotaSummary(normalized, resolvedSummary);
      normalized.providerQuota = resolvedSummary;
    }
  } catch {}
  return normalized;
}
