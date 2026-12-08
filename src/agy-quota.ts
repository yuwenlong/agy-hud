import type {
  AgyModelQuota,
  AgyProviderQuotaSummary,
  AgyProviderWindows,
  AgyQuotaProbe,
  AgyQuotaWindow,
  AgyStdinQuotaBucket,
  StdinData,
  UsageData,
} from './types.ts';

export type AgyProviderKey = keyof AgyProviderQuotaSummary;

export function isAgyImageModel(id: string | undefined, displayName?: string | null): boolean {
  return Boolean((id && /image/i.test(id)) || (displayName && /image/i.test(displayName)));
}

export function classifyQuotaProvider(
  id: string | undefined,
  displayName?: string | null,
  modelProvider?: string | null,
): AgyProviderKey | null {
  const text = `${id ?? ''} ${displayName ?? ''}`;
  if (/orchestrator/i.test(text)) return 'google';
  if (/argon/i.test(text)) return 'argon';
  if (modelProvider === 'MODEL_PROVIDER_GOOGLE' || /gemini/i.test(text)) return 'google';
  if (modelProvider === 'MODEL_PROVIDER_ANTHROPIC' || /claude|gpt/i.test(text)) return 'claude';
  return null;
}

function toStdinQuotaWindow(bucket: AgyStdinQuotaBucket | undefined, now: number, observedAt: number): AgyQuotaWindow | undefined {
  if (bucket?.disabled === true) return { remainingFraction: 1, resetTime: null, disabled: true, observedAt };
  if (!bucket || typeof bucket.remaining_fraction !== 'number' || !Number.isFinite(bucket.remaining_fraction)) {
    return undefined;
  }

  const remainingFraction = Math.min(1, Math.max(0, bucket.remaining_fraction));
  let resetTime: string | null = typeof bucket.reset_time === 'string' && bucket.reset_time ? bucket.reset_time : null;
  const relativeReset = !resetTime && typeof bucket.reset_in_seconds === 'number' && Number.isFinite(bucket.reset_in_seconds)
    ? bucket.reset_in_seconds : null;
  if (relativeReset !== null && relativeReset > 0) {
    resetTime = new Date(observedAt + relativeReset * 1000).toISOString();
  }
  const resetMs = parseResetMs(resetTime);
  // agy signals a confirmed full bucket with the Unix epoch or a relative-only zero.
  if (bucket.remaining_fraction === 1 && (resetMs === 0 || relativeReset === 0)) {
    return { remainingFraction, resetTime: null, disabled: false, observedAt };
  }
  if (relativeReset !== null && relativeReset <= 0) return undefined;
  if (remainingFraction < 1 && resetMs !== null && resetMs <= now) return undefined;
  return { remainingFraction, resetTime, observedAt };
}

function parseProviderStdinWindows(
  fiveBucket: AgyStdinQuotaBucket | undefined,
  weekBucket: AgyStdinQuotaBucket | undefined,
  now: number,
  observedAt: number,
): AgyProviderWindows | undefined {
  const fiveHour = toStdinQuotaWindow(fiveBucket, now, observedAt);
  const weekly = toStdinQuotaWindow(weekBucket, now, observedAt);
  if (!fiveHour && !weekly) return undefined;
  return {
    ...(fiveHour ? { fiveHour } : {}),
    ...(weekly ? { weekly } : {}),
  };
}

export function parseAgyStdinQuota(quotaObj: StdinData['quota'], now = Date.now(), observedAt = now): AgyProviderQuotaSummary | null {
  if (!quotaObj || typeof quotaObj !== 'object') return null;
  const result: AgyProviderQuotaSummary = {};

  const google = parseProviderStdinWindows(quotaObj['gemini-5h'], quotaObj['gemini-weekly'], now, observedAt);
  if (google) result.google = google;

  const claude = parseProviderStdinWindows(quotaObj['3p-5h'], quotaObj['3p-weekly'], now, observedAt);
  if (claude) result.claude = claude;

  const argon = parseProviderStdinWindows(
    quotaObj['argon-5h'],
    quotaObj['argon-weekly'] ?? quotaObj['gemini-argon-wtu-weekly'],
    now,
    observedAt,
  );
  if (argon) result.argon = argon;

  return Object.keys(result).length > 0 ? result : null;
}

function isNonExpiredWindow(win: AgyQuotaWindow | undefined, now: number): win is AgyQuotaWindow {
  if (!win) return false;
  if (!win.resetTime) return true;
  const ts = Date.parse(win.resetTime);
  return !Number.isFinite(ts) || ts > now;
}

const RESET_TIME_SKEW_MS = 60_000;
const FIVE_HOUR_THRESHOLD_MS = 12 * 60 * 60 * 1000;

function parseResetMs(resetTime: string | null | undefined): number | null {
  if (!resetTime) return null;
  const ts = Date.parse(resetTime);
  return Number.isFinite(ts) ? ts : null;
}

export function getLegacyModelQuotaWindow(model: AgyModelQuota, now: number): { key: keyof AgyProviderWindows; quota: AgyQuotaWindow } | undefined {
  if (!model.resetTime || model.windows?.fiveHour || model.windows?.weekly) return undefined;
  const resetMs = parseResetMs(model.resetTime);
  if (resetMs === null) return undefined;
  const remainingMs = resetMs - now;
  const key = model.window ?? (remainingMs > 0 ? (remainingMs < FIVE_HOUR_THRESHOLD_MS ? 'fiveHour' : 'weekly') : null);
  return key ? { key, quota: { remainingFraction: model.remainingFraction, resetTime: model.resetTime } } : undefined;
}

export function pickFresherQuotaWindow(
  current: AgyQuotaWindow | undefined,
  incoming: AgyQuotaWindow | undefined,
  now = Date.now(),
): AgyQuotaWindow | undefined {
  if (!current) return incoming;
  if (!incoming) return current;

  const curTs = parseResetMs(current.resetTime);
  const incTs = parseResetMs(incoming.resetTime);
  if (curTs !== null && curTs <= now && incTs !== null && incTs > now) return incoming;
  if (incTs !== null && incTs <= now && curTs !== null && curTs > now) return current;

  const curLive = isNonExpiredWindow(current, now);
  const incLive = isNonExpiredWindow(incoming, now);
  if (!curLive && incLive) return incoming;
  if (curLive && !incLive) return current;

  if (
    current.remainingFraction >= 1 &&
    incoming.remainingFraction >= 1 &&
    curTs !== null &&
    incTs !== null &&
    curTs > now &&
    incTs > now
  ) {
    return curTs <= incTs ? current : incoming;
  }

  if (curTs !== null && incTs !== null) {
    if (incTs - curTs > RESET_TIME_SKEW_MS) return incoming;
    if (curTs - incTs > RESET_TIME_SKEW_MS) return current;
  } else if (curTs !== null && incTs === null) {
    // Do not let an un-timestamped stale snapshot lock a newly reset full window with a valid future resetTime.
    if (curLive && current.remainingFraction >= 1) return current;
  } else if (incTs !== null && curTs === null) {
    if (incLive && incoming.remainingFraction >= 1) return incoming;
  }

  if (incoming.remainingFraction < current.remainingFraction) return incoming;
  if (current.remainingFraction < incoming.remainingFraction) return current;
  if (incTs !== null && curTs === null) return incoming;
  if (curTs !== null && incTs === null) return current;
  return curTs !== null && incTs !== null && incTs > curTs ? incoming : current;
}

function pickStdinQuotaWindow(
  current: AgyQuotaWindow | undefined,
  incoming: AgyQuotaWindow | undefined,
  now: number,
): AgyQuotaWindow | undefined {
  if (!incoming) return current;

  const currentObservedAt = current?.observedAt;
  const newerCloud = typeof currentObservedAt === 'number' && Number.isFinite(currentObservedAt) &&
    currentObservedAt > (incoming.observedAt ?? now) ? current : undefined;
  if (newerCloud?.disabled === true && isNonExpiredWindow(newerCloud, now)) return newerCloud;

  // The native parser sets this flag only for confirmed full or disabled buckets without a timer.
  if (incoming.disabled !== undefined) {
    const cloudResetMs = parseResetMs(newerCloud?.resetTime);
    if (
      newerCloud && !newerCloud.disabled && (incoming.disabled || newerCloud.remainingFraction < 1) &&
      cloudResetMs !== null && cloudResetMs > now
    ) {
      return newerCloud;
    }
    return incoming;
  }

  // A full cloud snapshot can carry a sliding timestamp, so prefer an active CLI timer.
  const resetMs = parseResetMs(incoming.resetTime);
  if (current && current.remainingFraction >= 1 && incoming.remainingFraction < 1 && resetMs !== null && resetMs > now) {
    return incoming;
  }
  return pickFresherQuotaWindow(current, incoming, now);
}

function resolveCachedProviderWindow(
  cached: AgyQuotaWindow | undefined,
  models: AgyModelQuota[],
  provider: AgyProviderKey,
  windowKey: keyof AgyProviderWindows,
  now: number,
): AgyQuotaWindow | undefined {
  const liveCached = isNonExpiredWindow(cached, now) ? cached : undefined;
  if (Number.isFinite(liveCached?.observedAt)) return liveCached;

  let fallback = cached;
  let matchingObservedAt: number | undefined;
  const cachedResetMs = parseResetMs(liveCached?.resetTime);
  for (const model of models) {
    if (!model || isAgyImageModel(model.id, model.displayName) || classifyQuotaProvider(model.id, model.displayName, model.modelProvider) !== provider) continue;
    const legacy = getLegacyModelQuotaWindow(model, now);
    const win = model.windows?.[windowKey] ?? (legacy?.key === windowKey ? legacy.quota : undefined);
    if (!isNonExpiredWindow(win, now) || !Number.isFinite(win.remainingFraction)) continue;
    if (!liveCached) {
      fallback = pickFresherQuotaWindow(fallback, win, now);
      continue;
    }

    const sameReset = win.resetTime === liveCached.resetTime || (cachedResetMs !== null && parseResetMs(win.resetTime) === cachedResetMs);
    if (!sameReset || win.remainingFraction !== liveCached.remainingFraction || Boolean(win.disabled) !== Boolean(liveCached.disabled)) continue;
    const observedAt = win.observedAt;
    if (typeof observedAt === 'number' && Number.isFinite(observedAt) && observedAt > (matchingObservedAt ?? -Infinity)) {
      matchingObservedAt = observedAt;
    }
  }
  return liveCached && matchingObservedAt !== undefined ? { ...liveCached, observedAt: matchingObservedAt } : fallback;
}

function pickModelTopLevelWindow(
  windows: { fiveHour?: AgyQuotaWindow; weekly?: AgyQuotaWindow },
  now: number,
): AgyQuotaWindow | null {
  const five = isNonExpiredWindow(windows.fiveHour, now) ? windows.fiveHour : null;
  const week = isNonExpiredWindow(windows.weekly, now) ? windows.weekly : null;
  if (five && week) return five.remainingFraction <= week.remainingFraction ? five : week;
  return five ?? week;
}

export function mergeAgyQuotaProbe(
  probe: AgyQuotaProbe | null | undefined,
  stdin: StdinData,
  now = Date.now(),
  stdinObservedAt = now,
): AgyQuotaProbe | null {
  const stdinPq = parseAgyStdinQuota(stdin.quota, now, stdinObservedAt);
  if (!probe && !stdinPq) return null;
  const base: AgyQuotaProbe = probe
    ? { ...probe, models: [...(probe.models ?? [])] }
    : { models: [], providerQuota: null, unavailableReason: null, tierName: null, accountEmail: null, updateInfo: null };

  if (!stdinPq) return base;

  const prevPq = base.providerQuota ?? {};
  const mergedPq: AgyProviderQuotaSummary = { ...prevPq };
  for (const key of ['google', 'claude', 'argon'] as const) {
    const prevWin = prevPq[key];
    const incWin = stdinPq[key];
    if (!prevWin && !incWin) continue;
    const mergeWindow = (windowKey: keyof AgyProviderWindows) => {
      const cached = prevWin?.[windowKey];
      const incoming = incWin?.[windowKey];
      if (!incoming) return cached;
      const prior = resolveCachedProviderWindow(cached, base.models, key, windowKey, now);
      return pickStdinQuotaWindow(prior, incoming, now);
    };
    const fiveHour = mergeWindow('fiveHour');
    const weekly = mergeWindow('weekly');
    const nextWin: AgyProviderWindows = {};
    if (fiveHour) nextWin.fiveHour = fiveHour;
    if (weekly) nextWin.weekly = weekly;
    mergedPq[key] = nextWin;
  }
  base.providerQuota = mergedPq;

  base.models = base.models.map((m) => {
    if (!m || isAgyImageModel(m.id, m.displayName)) return m;
    const key = classifyQuotaProvider(m.id, m.displayName, m.modelProvider);
    const stdinSummary = key ? stdinPq[key] : undefined;
    if (!stdinSummary) return m;

    const windows = { ...(m.windows ?? {}) };
    const legacy = getLegacyModelQuotaWindow(m, now);
    if (legacy) windows[legacy.key] = legacy.quota;
    let changed = false;

    if (stdinSummary.fiveHour) {
      const pickedFive = pickStdinQuotaWindow(windows.fiveHour, stdinSummary.fiveHour, now);
      if (pickedFive === stdinSummary.fiveHour) {
        windows.fiveHour = pickedFive;
        changed = true;
      }
    }
    if (stdinSummary.weekly) {
      const pickedWeek = pickStdinQuotaWindow(windows.weekly, stdinSummary.weekly, now);
      if (pickedWeek === stdinSummary.weekly) {
        windows.weekly = pickedWeek;
        changed = true;
      }
    }

    if (!changed) return m;
    const critical = pickModelTopLevelWindow(windows, now);
    return {
      ...m,
      windows,
      ...(critical ? { remainingFraction: critical.remainingFraction, resetTime: critical.resetTime } : {}),
    };
  });

  return base;
}

function matchProviderForModel(modelId: string, modelName: string): keyof AgyProviderQuotaSummary {
  const text = `${modelId} ${modelName}`.toLowerCase();
  if (text.includes('orchestrator')) return 'google';
  if (text.includes('argon')) return 'argon';
  if (text.includes('claude') || text.includes('sonnet') || text.includes('opus') || text.includes('haiku') || text.includes('gpt')) return 'claude';
  return 'google';
}

function findMatchingModelQuota(models: AgyModelQuota[], modelId: string, modelName: string): AgyModelQuota | undefined {
  const norm = (s: string) => s.toLowerCase().replace(/\([^)]*\)/g, '').trim();
  const target = norm(modelName);
  return (
    models.find((m) => modelId && m.id === modelId) ??
    models.find((m) => modelName && m.displayName === modelName) ??
    models.find((m) => target && m.displayName && norm(m.displayName) === target)
  );
}

function toResetDate(resetTime: string | null | undefined): Date | null {
  if (!resetTime) return null;
  const ts = Date.parse(resetTime);
  return Number.isFinite(ts) ? new Date(ts) : null;
}

function toUsedPercent(remainingFraction: number): number {
  const clamped = Math.min(1, Math.max(0, remainingFraction));
  return Math.round((1 - clamped) * 100);
}

export function resolveProviderQuotaWindow(
  summaryWin: AgyQuotaWindow | null | undefined,
  modelWin: AgyQuotaWindow | null | undefined,
  now = Date.now(),
): AgyQuotaWindow | undefined {
  const liveSummary = isNonExpiredWindow(summaryWin ?? undefined, now) ? (summaryWin ?? undefined) : undefined;
  const liveModel = isNonExpiredWindow(modelWin ?? undefined, now) ? (modelWin ?? undefined) : undefined;
  if (!liveSummary) return liveModel;
  if (!liveModel) return liveSummary;

  const isNativeConfirmedFull = liveSummary.disabled === false && !liveSummary.resetTime;
  const isSuspiciousFull = liveSummary.disabled !== true && !isNativeConfirmedFull && liveSummary.remainingFraction >= 1;
  const hasRealModelConsumption = !liveModel.disabled && liveModel.remainingFraction < 1;
  if (isSuspiciousFull && hasRealModelConsumption) {
    const modelResetMs = parseResetMs(liveModel.resetTime);
    const crossedModelReset = typeof liveSummary.observedAt === 'number'
      && Number.isFinite(liveSummary.observedAt)
      && modelResetMs !== null
      && liveSummary.observedAt >= modelResetMs;
    if (!crossedModelReset) {
      return liveModel;
    }
  }
  return liveSummary;
}

function getModelWindow(
  model: AgyModelQuota | undefined,
  winKey: keyof AgyProviderWindows,
  now: number,
): AgyQuotaWindow | undefined {
  if (!model) return undefined;
  const direct = model.windows?.[winKey];
  if (direct) return direct;
  const legacy = getLegacyModelQuotaWindow(model, now);
  return legacy?.key === winKey ? legacy.quota : undefined;
}

function findTightestProviderModelWindow(
  models: AgyModelQuota[],
  provider: AgyProviderKey,
  winKey: keyof AgyProviderWindows,
  now: number,
): AgyQuotaWindow | undefined {
  let best: AgyQuotaWindow | undefined;
  for (const model of models) {
    if (!model || isAgyImageModel(model.id, model.displayName)) continue;
    if (classifyQuotaProvider(model.id, model.displayName, model.modelProvider) !== provider) continue;
    const win = getModelWindow(model, winKey, now);
    if (!isNonExpiredWindow(win, now) || win.disabled || !Number.isFinite(win.remainingFraction)) continue;
    if (!best || win.remainingFraction < best.remainingFraction) {
      best = win;
    }
  }
  return best;
}

/**
 * Converts Antigravity quota probe into claude-hud's UsageData for default minimal rendering.
 */
export function agyQuotaToUsageData(
  probe: AgyQuotaProbe | null | undefined,
  stdin: StdinData,
  now = Date.now(),
): UsageData | null {
  if (!probe) return null;
  const modelId = stdin.model?.id ?? '';
  const modelName = stdin.model?.display_name ?? '';
  const providerKey = matchProviderForModel(modelId, modelName);
  const ownPq = probe.providerQuota?.[providerKey];
  const hasOwnProviderData = Boolean(ownPq && (ownPq.fiveHour || ownPq.weekly));

  const matchedModel = findMatchingModelQuota(probe.models ?? [], modelId, modelName);
  const hasMatchedModelQuota = Boolean(
    matchedModel && (
      isNonExpiredWindow(matchedModel.windows?.fiveHour, now)
      || isNonExpiredWindow(matchedModel.windows?.weekly, now)
      || matchedModel.windows?.fiveHour
      || matchedModel.windows?.weekly
      || Number.isFinite(matchedModel.remainingFraction)
    ),
  );

  const fallbackProviderKey = !hasOwnProviderData && !hasMatchedModelQuota
    ? (['google', 'claude', 'argon'] as const).find(
        (k) => k !== providerKey && Boolean(probe.providerQuota?.[k]?.fiveHour || probe.providerQuota?.[k]?.weekly),
      )
    : undefined;

  const effectiveProviderKey: keyof AgyProviderQuotaSummary = fallbackProviderKey ?? providerKey;
  const pq: AgyProviderWindows | undefined = probe.providerQuota?.[effectiveProviderKey];

  const sevenDayLabel = effectiveProviderKey === 'argon' ? 'Argon 7d' : undefined;

  const pickModelCandidate = (winKey: keyof AgyProviderWindows): AgyQuotaWindow | undefined => {
    const matched = getModelWindow(matchedModel, winKey, now);
    const liveMatched = isNonExpiredWindow(matched, now) ? matched : undefined;
    if (liveMatched && !liveMatched.disabled && liveMatched.remainingFraction < 1) {
      return liveMatched;
    }
    const providerBest = findTightestProviderModelWindow(probe.models ?? [], effectiveProviderKey, winKey, now);
    if (providerBest && (!liveMatched || providerBest.remainingFraction < liveMatched.remainingFraction)) {
      return providerBest;
    }
    return liveMatched;
  };

  const fiveWin = resolveProviderQuotaWindow(pq?.fiveHour, pickModelCandidate('fiveHour'), now);
  const weekWin = resolveProviderQuotaWindow(pq?.weekly, pickModelCandidate('weekly'), now);

  if (!fiveWin && !weekWin) {
    const recoveredUsage = (): UsageData => ({
      fiveHour: 0,
      sevenDay: null,
      fiveHourResetAt: null,
      sevenDayResetAt: null,
      ...(sevenDayLabel ? { sevenDayLabel } : {}),
      fiveHourRemainingExact: 100,
      sevenDayRemainingExact: null,
    });
    if (matchedModel && hasMatchedModelQuota) {
      const topTs = parseResetMs(matchedModel.resetTime);
      const topExpired = topTs !== null && topTs <= now;
      const hadModelWindows = Boolean(matchedModel.windows?.fiveHour || matchedModel.windows?.weekly);
      if (topExpired || hadModelWindows) {
        return recoveredUsage();
      }
      return {
        fiveHour: toUsedPercent(matchedModel.remainingFraction),
        sevenDay: null,
        fiveHourResetAt: toResetDate(matchedModel.resetTime),
        sevenDayResetAt: null,
        ...(sevenDayLabel ? { sevenDayLabel } : {}),
        fiveHourRemainingExact: matchedModel.remainingFraction * 100,
        sevenDayRemainingExact: null,
      };
    }
    if (pq?.fiveHour || pq?.weekly) {
      return recoveredUsage();
    }
    return null;
  }

  return {
    fiveHour: fiveWin ? toUsedPercent(fiveWin.remainingFraction) : null,
    sevenDay: weekWin ? toUsedPercent(weekWin.remainingFraction) : null,
    fiveHourResetAt: fiveWin ? toResetDate(fiveWin.resetTime) : null,
    sevenDayResetAt: weekWin ? toResetDate(weekWin.resetTime) : null,
    ...(sevenDayLabel ? { sevenDayLabel } : {}),
    fiveHourRemainingExact: fiveWin ? fiveWin.remainingFraction * 100 : null,
    sevenDayRemainingExact: weekWin ? weekWin.remainingFraction * 100 : null,
  };
}
