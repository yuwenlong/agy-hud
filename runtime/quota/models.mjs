export const FIVE_HOUR_WINDOW_THRESHOLD_MS = 12 * 60 * 60 * 1000;

export const FALLBACK_AGENT_MODEL_IDS = [
  'gemini-3-flash-agent',
  'gemini-3.5-flash-low',
  'gemini-3.5-flash-extra-low',
  'gemini-pro-agent',
  'gemini-3.1-pro-low',
  'gemini-4-neon',
  'gemini-4-carbon',
  'gemini-4-hydrogen',
  'gemini-4-argon',
  'claude-sonnet-4-6',
  'claude-opus-4-6-thinking',
  'claude-sonnet-5-5',
  'claude-opus-5-5',
  'gpt-oss-120b-medium',
];

export function discoverAgentModelIds(apiResponse) {
  if (!apiResponse || typeof apiResponse !== 'object') return null;
  const ids = [];
  const sorts = apiResponse.agentModelSorts;
  if (Array.isArray(sorts)) {
    for (const sort of sorts) {
      for (const group of sort?.groups || []) {
        for (const id of group?.modelIds || []) {
          if (typeof id === 'string' && id.trim() && !ids.includes(id)) {
            ids.push(id);
          }
        }
      }
    }
  }
  const tiered = apiResponse.tieredModelIds;
  if (tiered && typeof tiered === 'object') {
    for (const group of Object.values(tiered)) {
      if (Array.isArray(group)) {
        for (const id of group) {
          if (typeof id === 'string' && id.trim() && !ids.includes(id)) {
            ids.push(id);
          }
        }
      }
    }
  }
  return ids.length > 0 ? ids : null;
}

export function resolveDeprecatedIds(ids, apiResponse) {
  if (!Array.isArray(ids)) return [];
  const deprecated = apiResponse?.deprecatedModelIds;
  if (!deprecated || typeof deprecated !== 'object') return ids;
  return ids.map((id) => deprecated[id]?.newModelId || id);
}

export function normalizeRemainingFraction(value, hasResetTime = false) {
  if (value === undefined || value === null) {
    return hasResetTime ? 0 : 1;
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

export function classifyQuotaWindow(resetTime, now = Date.now()) {
  if (!resetTime) return null;
  const ms = new Date(resetTime).getTime() - now;
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return ms < FIVE_HOUR_WINDOW_THRESHOLD_MS ? 'fiveHour' : 'weekly';
}

export function isQuotaImageModel(model) {
  return /image/i.test(`${model?.id || ''} ${model?.displayName || ''}`);
}

export function modelProviderKey(model) {
  if (!model?.id) return null;
  const name = `${model.id} ${model.displayName || ''}`;
  if (/orchestrator/i.test(name)) return 'google';
  if (/argon/i.test(name)) return 'argon';
  if (model.modelProvider === 'MODEL_PROVIDER_GOOGLE' || /gemini/i.test(name)) return 'google';
  if (model.modelProvider === 'MODEL_PROVIDER_ANTHROPIC' || /claude|gpt/i.test(name)) return 'claude';
  return null;
}

export function isObservationExpired(observation, now = Date.now()) {
  if (!observation || !observation.resetTime) return false;
  const t = new Date(observation.resetTime).getTime();
  return Number.isFinite(t) && t <= now;
}

export function isWeeklyDisablement(windows) {
  const fiveHour = windows?.fiveHour;
  const weekly = windows?.weekly;
  return fiveHour?.disabled === true && fiveHour.remainingFraction === 1 && !fiveHour.resetTime &&
    weekly?.remainingFraction === 0 && Number.isFinite(Date.parse(weekly.resetTime)) && fiveHour.observedAt === weekly.observedAt;
}

export function pruneExpiredWindows(windows, now = Date.now(), freshWeekly) {
  if (!windows) return {};
  const { fiveHour, weekly } = windows;
  const weekRecovered = freshWeekly?.remainingFraction > 0 && freshWeekly.disabled !== true && !isObservationExpired(freshWeekly, now);
  const weeklyDisablementEnded = isWeeklyDisablement(windows) && (weekRecovered || isObservationExpired(weekly, now));
  const out = {};
  if (fiveHour && typeof fiveHour === 'object' && !isObservationExpired(fiveHour, now) && !weeklyDisablementEnded) out.fiveHour = fiveHour;
  if (weekly && typeof weekly === 'object' && !isObservationExpired(weekly, now)) out.weekly = weekly;
  return out;
}

export function normalizeQuotaModels(models, interestingModelIds = FALLBACK_AGENT_MODEL_IDS, now = Date.now()) {
  const results = [];
  for (const id of interestingModelIds) {
    const m = models[id];
    if (!m || !m.quotaInfo) continue;
    const qi = m.quotaInfo;
    const resetTime = qi.resetTime || null;
    const remainingFraction = normalizeRemainingFraction(qi.remainingFraction, Boolean(resetTime));
    const window = classifyQuotaWindow(resetTime, now);
    const observation = resetTime ? { remainingFraction, resetTime, observedAt: now } : null;
    results.push({
      id,
      displayName: m.displayName || id,
      modelProvider: m.modelProvider || null,
      remainingFraction,
      resetTime,
      window,
      windows: observation && window ? { [window]: observation } : {},
    });
  }
  return results;
}

const SAME_CYCLE_SKEW_MS = 60 * 1000;

/**
 * 同一重置周期内取更低剩余额度防倒退；
 * 两侧都满额且均未过期时锚定更早的重置时间，防止服务端滑动窗口把倒计时越推越远；
 * 旧缓存为滑动满额而新响应为未过期真实消耗时，优先采用新响应（避免旧滑动 resetTime 压过真实锚定重置时间）；
 * 其余跨周期情形取重置时间更晚的一方——窗口耗尽后重置回满额属于新周期，不能被旧周期的 0% 压住。
 */
export function pickAnchoredWindow(oldWin, freshWin, now = Date.now()) {
  if (!oldWin) return freshWin;
  if (!freshWin) return oldWin;
  const oldTs = oldWin.resetTime ? Date.parse(oldWin.resetTime) : Number.NaN;
  const freshTs = freshWin.resetTime ? Date.parse(freshWin.resetTime) : Number.NaN;
  const bothFinite = Number.isFinite(oldTs) && Number.isFinite(freshTs);
  if (bothFinite && Math.abs(freshTs - oldTs) <= SAME_CYCLE_SKEW_MS) {
    return freshWin.remainingFraction <= oldWin.remainingFraction ? freshWin : oldWin;
  }
  if (bothFinite && oldWin.remainingFraction >= 1 && freshWin.remainingFraction >= 1 && oldTs > now && freshTs > now) {
    return oldTs < freshTs ? { ...freshWin, resetTime: oldWin.resetTime } : freshWin;
  }
  if (bothFinite && oldWin.remainingFraction >= 1 && freshWin.remainingFraction < 1 && freshTs > now) {
    return freshWin;
  }
  if (bothFinite) return freshTs > oldTs ? freshWin : oldWin;
  // 无重置时间的窗口（例如被服务端停用的 5h）不具备周期可比性，直接采用新值避免旧状态滞留
  return freshWin;
}

export function mergeQuotaWindows(fresh, previous, now = Date.now()) {
  const prevById = new Map();
  for (const q of previous || []) {
    if (q && q.id) prevById.set(q.id, q);
  }
  const freshIds = new Set();
  const results = [];
  for (const q of fresh || []) {
    if (!q || !q.id) continue;
    freshIds.add(q.id);
    const prev = prevById.get(q.id);
    const freshWindows = q.windows || {};
    const prevWindows = pruneExpiredWindows(prev?.windows, now, freshWindows.weekly);
    const merged = { ...prevWindows, ...freshWindows };
    for (const winKey of ['fiveHour', 'weekly']) {
      if (prevWindows[winKey] && freshWindows[winKey]) {
        merged[winKey] = pickAnchoredWindow(prevWindows[winKey], freshWindows[winKey], now);
      }
    }
    let topResetTime = q.resetTime;
    if (q.remainingFraction >= 1 && q.window && merged[q.window]?.resetTime) {
      topResetTime = merged[q.window].resetTime;
    } else if (
      prev &&
      prev.remainingFraction >= 1 &&
      q.remainingFraction >= 1 &&
      prev.resetTime &&
      q.resetTime &&
      (!prev.window || !q.window || prev.window === q.window)
    ) {
      const oldTs = Date.parse(prev.resetTime);
      const freshTs = Date.parse(q.resetTime);
      if (Number.isFinite(oldTs) && Number.isFinite(freshTs) && oldTs > now && oldTs < freshTs) {
        topResetTime = prev.resetTime;
      }
    }
    results.push({ ...q, resetTime: topResetTime, windows: merged });
  }
  for (const q of previous || []) {
    if (!q || !q.id || freshIds.has(q.id)) continue;
    const merged = pruneExpiredWindows(q.windows, now);
    if (merged.fiveHour || merged.weekly) {
      results.push({ ...q, windows: merged });
    }
  }
  return results;
}

export function pickCriticalWindow(windows, now = Date.now()) {
  if (!windows) return null;
  const five = isObservationExpired(windows.fiveHour, now) ? null : windows.fiveHour;
  const week = isObservationExpired(windows.weekly, now) ? null : windows.weekly;
  if (five && week) {
    return five.remainingFraction <= week.remainingFraction
      ? { ...five, window: 'fiveHour' }
      : { ...week, window: 'weekly' };
  }
  if (five) return { ...five, window: 'fiveHour' };
  if (week) return { ...week, window: 'weekly' };
  return null;
}

export function createUnavailableQuotaResult(reason) {
  const result = [];
  Object.defineProperty(result, 'unavailableReason', {
    value: reason,
    enumerable: false,
  });
  return result;
}
