import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  agyQuotaToUsageData,
  classifyQuotaProvider,
  mergeAgyQuotaProbe,
  parseAgyStdinQuota,
  pickFresherQuotaWindow,
} from '../src/agy-quota.ts';
import { readCacheRaw, writeCache } from '../runtime/quota/cache.mjs';
import { mergeQuotaWindows } from '../runtime/quota/models.mjs';

describe('agy-quota / pickFresherQuotaWindow & mergeAgyQuotaProbe', () => {
  const now = Date.parse('2026-11-19T10:00:00.000Z');
  const fiveHourReset = new Date(now + 4 * 60 * 60 * 1000).toISOString();
  const weeklyReset = new Date(now + 5 * 24 * 60 * 60 * 1000).toISOString();

  test('pickFresherQuotaWindow prevents stale higher snapshot from overwriting lower quota in same cycle', () => {
    const cloud = { remainingFraction: 0.62, resetTime: fiveHourReset };
    const staleStdinSameTime = { remainingFraction: 0.91, resetTime: fiveHourReset };
    const staleStdinWithinSkew = {
      remainingFraction: 0.91,
      resetTime: new Date(Date.parse(fiveHourReset) + 30_000).toISOString(),
    };
    const fresherLowerStdin = { remainingFraction: 0.45, resetTime: fiveHourReset };

    assert.equal(pickFresherQuotaWindow(cloud, staleStdinSameTime, now)?.remainingFraction, 0.62);
    assert.equal(pickFresherQuotaWindow(cloud, staleStdinWithinSkew, now)?.remainingFraction, 0.62);
    assert.equal(pickFresherQuotaWindow(cloud, fresherLowerStdin, now)?.remainingFraction, 0.45);
  });

  test('pickFresherQuotaWindow updates to newer reset cycle when resetTime advances > 60_000ms', () => {
    const oldCycle = { remainingFraction: 0.15, resetTime: fiveHourReset };
    const nextCycleReset = new Date(Date.parse(fiveHourReset) + 5 * 60 * 60 * 1000).toISOString();
    const newCycle = { remainingFraction: 1.0, resetTime: nextCycleReset };

    const picked = pickFresherQuotaWindow(oldCycle, newCycle, now);
    assert.equal(picked?.remainingFraction, 1.0);
    assert.equal(picked?.resetTime, nextCycleReset);

    // Reverse: stale older cycle from stdin must not overwrite newer cloud cycle
    assert.equal(pickFresherQuotaWindow(newCycle, oldCycle, now)?.remainingFraction, 1.0);
  });

  test('pickFresherQuotaWindow handles missing resetTime without locking a reset full window', () => {
    const withReset = { remainingFraction: 0.55, resetTime: fiveHourReset };
    const higherWithoutReset = { remainingFraction: 0.85, resetTime: null };
    const lowerWithoutReset = { remainingFraction: 0.35, resetTime: null };

    assert.equal(pickFresherQuotaWindow(withReset, higherWithoutReset, now)?.remainingFraction, 0.55);
    assert.equal(pickFresherQuotaWindow(withReset, lowerWithoutReset, now)?.remainingFraction, 0.35);

    const resetFull = { remainingFraction: 1.0, resetTime: fiveHourReset };
    const unTimestampedDepleted = { remainingFraction: 0.1, resetTime: null };
    assert.equal(pickFresherQuotaWindow(resetFull, unTimestampedDepleted, now)?.remainingFraction, 1.0);
    assert.equal(pickFresherQuotaWindow(unTimestampedDepleted, resetFull, now)?.remainingFraction, 1.0);
  });

  test('parseAgyStdinQuota filters NaN/Infinity buckets and mergeAgyQuotaProbe uses stdinPq, skips image models, and tracks observedAt', () => {
    assert.equal(
      parseAgyStdinQuota({
        'gemini-5h': { remaining_fraction: Number.NaN, reset_time: fiveHourReset },
        '3p-5h': { remaining_fraction: Number.POSITIVE_INFINITY },
      }),
      null,
    );

    const oldObservedAt = now - 60_000;
    const prevCycleReset = new Date(now + 30 * 60 * 1000).toISOString();
    const nextClaudeCycleReset = new Date(Date.parse(fiveHourReset) + 5 * 60 * 60 * 1000).toISOString();
    const probe = {
      models: [
        {
          id: 'gemini-3-flash-agent',
          displayName: 'Gemini 3.5 Flash',
          modelProvider: 'MODEL_PROVIDER_GOOGLE',
          remainingFraction: 0.58,
          resetTime: fiveHourReset,
          windows: {
            fiveHour: { remainingFraction: 0.58, resetTime: fiveHourReset, observedAt: oldObservedAt },
            weekly: { remainingFraction: 0.7, resetTime: weeklyReset, observedAt: oldObservedAt },
          },
        },
        {
          id: 'claude-sonnet-4-6',
          displayName: 'Claude Sonnet 4.6',
          modelProvider: 'MODEL_PROVIDER_ANTHROPIC',
          remainingFraction: 0.25,
          resetTime: fiveHourReset,
          windows: {
            fiveHour: { remainingFraction: 0.25, resetTime: fiveHourReset, observedAt: oldObservedAt },
          },
        },
        {
          id: 'gemini-3-pro-image',
          displayName: 'Gemini 3 Pro Image',
          modelProvider: 'MODEL_PROVIDER_GOOGLE',
          remainingFraction: 0.9,
          resetTime: prevCycleReset,
          windows: {
            fiveHour: { remainingFraction: 0.9, resetTime: prevCycleReset, observedAt: oldObservedAt },
          },
        },
      ],
      providerQuota: {
        google: {
          fiveHour: { remainingFraction: 0.58, resetTime: fiveHourReset },
          weekly: { remainingFraction: 0.4, resetTime: weeklyReset },
        },
        claude: {
          fiveHour: { remainingFraction: 0.25, resetTime: fiveHourReset },
        },
      },
      unavailableReason: null,
      tierName: 'Pro',
      accountEmail: null,
      updateInfo: null,
    };

    const merged = mergeAgyQuotaProbe(
      probe,
      {
        quota: {
          // Higher stdin snapshot -> loses against 0.58; weekly 0.7 on model stays untouched (not poisoned by prevPq 0.4)
          'gemini-5h': { remaining_fraction: 0.92, reset_time: fiveHourReset },
          // Newer reset cycle -> updates claude to 1.00 and refreshes top-level + observedAt
          '3p-5h': { remaining_fraction: 1.0, reset_time: nextClaudeCycleReset },
        },
      },
      now,
    );

    assert.equal(merged.providerQuota.google.fiveHour.remainingFraction, 0.58);
    assert.equal(merged.providerQuota.google.weekly.remainingFraction, 0.4);
    assert.equal(merged.models[0].windows.fiveHour.remainingFraction, 0.58);
    assert.equal(merged.models[0].windows.fiveHour.observedAt, oldObservedAt, 'losing model window must keep original observedAt');
    assert.equal(merged.models[0].windows.weekly.remainingFraction, 0.7, 'models must merge against incoming stdinPq, not stale prevPq');

    assert.equal(merged.providerQuota.claude.fiveHour.remainingFraction, 1.0);
    assert.equal(merged.providerQuota.claude.fiveHour.resetTime, nextClaudeCycleReset);
    assert.equal(merged.models[1].windows.fiveHour.remainingFraction, 1.0);
    assert.equal(merged.models[1].windows.fiveHour.observedAt, now);
    assert.equal(merged.models[1].remainingFraction, 1.0);
    assert.equal(merged.models[1].resetTime, nextClaudeCycleReset);

    // Image model must never be rewritten
    assert.equal(merged.models[2].windows.fiveHour.remainingFraction, 0.9);
    assert.equal(merged.models[2].windows.fiveHour.observedAt, oldObservedAt);
  });

  test('classifyQuotaProvider classifies argon, google, and claude consistently', () => {
    assert.equal(classifyQuotaProvider('gemini-3-argon', 'Argon', 'MODEL_PROVIDER_GOOGLE'), 'argon');
    assert.equal(classifyQuotaProvider('gemini-3-flash', 'Gemini 3.5 Flash', 'MODEL_PROVIDER_GOOGLE'), 'google');
    assert.equal(classifyQuotaProvider('gpt-oss-120b', 'GPT-OSS 120B', null), 'claude');
    assert.equal(classifyQuotaProvider('claude-sonnet-4-6', null, 'MODEL_PROVIDER_ANTHROPIC'), 'claude');
  });

  test('mergeQuotaWindows adopts a recovered full window in a new cycle instead of pinning the old 0%', () => {
    const now = Date.parse('2026-11-19T10:00:00Z');
    const oldCycleReset = new Date(now + 60 * 60 * 1000).toISOString();
    const newCycleReset = new Date(now + 72 * 60 * 60 * 1000).toISOString();

    const prevModels = [{
      id: 'gemini-3.5-flash-lite',
      remainingFraction: 0,
      resetTime: oldCycleReset,
      window: 'weekly',
      windows: { weekly: { remainingFraction: 0, resetTime: oldCycleReset, observedAt: now - 60_000 } },
    }];
    const freshModels = [{
      id: 'gemini-3.5-flash-lite',
      remainingFraction: 1,
      resetTime: newCycleReset,
      window: 'weekly',
      windows: { weekly: { remainingFraction: 1, resetTime: newCycleReset, observedAt: now } },
    }];

    const merged = mergeQuotaWindows(freshModels, prevModels, now);
    assert.equal(merged[0].windows.weekly.remainingFraction, 1, 'quota reset must surface as 100%');
    assert.equal(merged[0].windows.weekly.resetTime, newCycleReset);
  });

  test('full windows render without a countdown because the server resetTime is a sliding now+window value', async () => {
    const { agyQuotaExtraLines } = await import('../src/render/quota-table.ts');
    const { mergeConfig } = await import('../src/config.ts');
    const { stripAnsi } = await import('../src/render/ansi.ts');
    const now = Date.parse('2026-11-19T10:00:00Z');
    const iso = (ms) => new Date(now + ms).toISOString();

    const f = {
      config: mergeConfig({ display: { quotaStyle: 'table' } }),
      now,
      width: 120,
      unicode: true,
      sep: '  ',
      barWidth: 6,
      agyQuota: {
        models: [],
        providerQuota: {
          google: {
            fiveHour: { remainingFraction: 1, resetTime: iso(5 * 3600_000) },
            weekly: { remainingFraction: 0.4263, resetTime: iso(7 * 86400_000) },
          },
          claude: {
            fiveHour: { remainingFraction: 1, resetTime: iso(5 * 3600_000) },
            weekly: { remainingFraction: 0, resetTime: iso(2 * 86400_000) },
          },
        },
        unavailableReason: null,
        tierName: null,
        accountEmail: null,
        updateInfo: null,
      },
    };
    const out = agyQuotaExtraLines(f).map(stripAnsi).join('\n');

    // 满额：不显示倒计时（各机器首次观测时刻不同会导致数值不一致）
    assert.doesNotMatch(out, /Google 5h\s+██████\s+100\.00%\s+~/);
    assert.doesNotMatch(out, /Claude 5h\s+██████\s+100\.00%\s+~/);
    // 未满额：正常显示倒计时
    assert.match(out, /Google week\s+\S+\s+42\.63%\s+~7d/);
    assert.match(out, /Claude week\s+\S+\s+0\.00%\s+~2d/);
  });

  test('renders native Google quota and countdowns alongside full Claude quota despite a full cloud cache', async () => {
    const { agyQuotaExtraLines } = await import('../src/render/quota-table.ts');
    const { mergeConfig } = await import('../src/config.ts');
    const { stripAnsi } = await import('../src/render/ansi.ts');
    const cachedFull = {
      fiveHour: { remainingFraction: 1, resetTime: '2026-11-19T15:00:00Z' },
      weekly: { remainingFraction: 1, resetTime: '2026-11-26T10:00:00Z' },
    };
    const cachedClaude = {
      fiveHour: { remainingFraction: 0, resetTime: fiveHourReset },
      weekly: { remainingFraction: 0, resetTime: weeklyReset },
    };
    const probe = {
      models: [
        { id: 'gemini-3-flash-agent', ...cachedFull.fiveHour, windows: cachedFull },
        { id: 'claude-sonnet-4-6', ...cachedClaude.fiveHour, windows: cachedClaude },
      ],
      providerQuota: { google: cachedFull, claude: cachedClaude },
      unavailableReason: null,
      tierName: null,
      accountEmail: null,
      updateInfo: null,
    };
    const stdin = {
      model: { id: 'gemini-3-flash-agent' },
      quota: {
        'gemini-5h': { remaining_fraction: 0.8379, reset_time: '2026-11-19T11:17:00Z', reset_in_seconds: 4620 },
        'gemini-weekly': { remaining_fraction: 0.9541, reset_time: '2026-11-25T11:19:00Z', reset_in_seconds: 523140 },
        '3p-5h': { remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z', reset_in_seconds: 0 },
        '3p-weekly': { remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z', reset_in_seconds: 0 },
      },
    };
    const merged = mergeAgyQuotaProbe(probe, stdin, now);
    const out = agyQuotaExtraLines({
      config: mergeConfig({ display: { quotaStyle: 'table' } }),
      now,
      width: 120,
      unicode: true,
      agyQuota: merged,
    }).map(stripAnsi).join('\n');

    assert.match(out, /Google 5h\s+\S+\s+83\.79%\s+~1h17m\s+│\s+Claude 5h\s+\S+\s+100\.00%$/m);
    assert.match(out, /Google week\s+\S+\s+95\.41%\s+~6d1h19m\s+│\s+Claude week\s+\S+\s+100\.00%$/m);
    assert.equal(merged.models[0].windows.fiveHour.remainingFraction, 0.8379);
    assert.equal(merged.models[0].windows.weekly.remainingFraction, 0.9541);
    assert.equal(merged.models[1].remainingFraction, 1);
    assert.equal(merged.models[1].resetTime, null);
    const usage = agyQuotaToUsageData(merged, stdin, now);
    assert.equal(usage.fiveHourResetAt.toISOString(), '2026-11-19T11:17:00.000Z');
    assert.equal(usage.sevenDayResetAt.toISOString(), '2026-11-25T11:19:00.000Z');
    const repeated = mergeAgyQuotaProbe(probe, stdin, now + 4620_000);
    assert.deepEqual(repeated.providerQuota.google.fiveHour, cachedFull.fiveHour);
    assert.equal(repeated.providerQuota.google.weekly.remainingFraction, 0.9541);
  });

  test('retains a disabled native window and falls back to cloud for an absent native window', () => {
    const fiveHour = { remainingFraction: 0, resetTime: fiveHourReset };
    const weekly = { remainingFraction: 0.4, resetTime: weeklyReset };
    const probe = {
      models: [],
      providerQuota: { claude: { fiveHour, weekly } },
      unavailableReason: null,
      tierName: null,
      accountEmail: null,
      updateInfo: null,
    };
    const merged = mergeAgyQuotaProbe(probe, {
      quota: {
        '3p-5h': {
          remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z', reset_in_seconds: 0, disabled: true,
        },
      },
    }, now);
    assert.deepEqual(merged.providerQuota.claude.fiveHour, { remainingFraction: 1, resetTime: null, disabled: true, observedAt: now });
    assert.deepEqual(merged.providerQuota.claude.weekly, weekly);
  });

  test('new observed cloud usage supersedes an older replayed full or disabled native bucket', () => {
    const later = now + 5 * 60_000;
    const fiveHour = { remainingFraction: 0.42, resetTime: fiveHourReset, observedAt: later };
    const weekly = { remainingFraction: 0.24, resetTime: weeklyReset, observedAt: later };
    const probe = {
      models: [{ id: 'claude-sonnet-4-6', ...weekly, windows: { fiveHour, weekly } }],
      providerQuota: { claude: { fiveHour, weekly } },
      unavailableReason: null,
      tierName: null,
      accountEmail: null,
      updateInfo: null,
    };
    const stdin = {
      quota: {
        '3p-5h': { remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z', disabled: true },
        '3p-weekly': { remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
      },
    };

    const replayed = mergeAgyQuotaProbe(probe, stdin, later + 1, now);
    assert.deepEqual(replayed.providerQuota.claude, { fiveHour, weekly });
    assert.deepEqual(replayed.models[0].windows, { fiveHour, weekly });
    assert.equal(replayed.models[0].remainingFraction, 0.24);

    const fresh = mergeAgyQuotaProbe(probe, stdin, later + 1);
    assert.equal(fresh.providerQuota.claude.fiveHour.disabled, true);
    assert.equal(fresh.providerQuota.claude.weekly.resetTime, null);
    assert.equal(fresh.models[0].windows.weekly.observedAt, later + 1);

    const legacy = mergeAgyQuotaProbe({
      ...probe,
      models: [],
      lastRefreshed: later,
      providerQuota: { claude: { weekly: { remainingFraction: 0.24, resetTime: weeklyReset } } },
    }, stdin, later + 1, now);
    assert.equal(legacy.providerQuota.claude.weekly.remainingFraction, 1);
    assert.equal(legacy.providerQuota.claude.weekly.observedAt, now);
  });

  test('new cloud disablement supersedes an old native active timer', () => {
    const later = now + 5 * 60_000;
    const fiveHour = { remainingFraction: 1, resetTime: null, disabled: true, observedAt: later };
    const weekly = { remainingFraction: 0, resetTime: weeklyReset, observedAt: later };
    const probe = {
      models: [{ id: 'gemini-3-pro', ...weekly, windows: { fiveHour, weekly } }],
      providerQuota: { google: { fiveHour, weekly } },
      unavailableReason: null,
      tierName: null,
      accountEmail: null,
      updateInfo: null,
    };
    const stdin = {
      quota: {
        'gemini-5h': { remaining_fraction: 0.84, reset_time: fiveHourReset },
        'gemini-weekly': { remaining_fraction: 0.05, reset_time: weeklyReset },
      },
    };

    const replayed = mergeAgyQuotaProbe(probe, stdin, later, now);
    assert.deepEqual(replayed.providerQuota.google, { fiveHour, weekly });
    assert.deepEqual(replayed.models[0].windows, { fiveHour, weekly });

    const fresh = mergeAgyQuotaProbe(probe, stdin, later + 1);
    assert.equal(fresh.providerQuota.google.fiveHour.remainingFraction, 0.84);
    assert.equal(fresh.providerQuota.google.fiveHour.resetTime, fiveHourReset);
  });

  test('legacy provider quota borrows observation time only from the same model bucket state', () => {
    const later = now + 5 * 60_000;
    const fiveHour = { remainingFraction: 0.24, resetTime: fiveHourReset };
    const modelWindow = { ...fiveHour, observedAt: later };
    const probe = {
      models: [{ id: 'gemini-3-pro', ...fiveHour, windows: { fiveHour: modelWindow } }],
      providerQuota: { google: { fiveHour } },
      lastRefreshed: later,
      unavailableReason: null,
      tierName: null,
      accountEmail: null,
      updateInfo: null,
    };
    const stdin = {
      model: { id: 'gemini-3-pro' },
      quota: { 'gemini-5h': { remaining_fraction: 1, reset_in_seconds: 0 } },
    };

    const replayed = mergeAgyQuotaProbe(probe, stdin, later + 1, now);
    assert.deepEqual(replayed.providerQuota.google.fiveHour, modelWindow);
    assert.equal(agyQuotaToUsageData(replayed, stdin, later + 1).fiveHour, 76);

    for (const different of [
      { remainingFraction: 0.25 },
      { resetTime: '2026-11-19T14:00:01Z' },
      { disabled: true },
    ]) {
      const unmatched = mergeAgyQuotaProbe({
        ...probe,
        models: [{ ...probe.models[0], windows: { fiveHour: { ...modelWindow, ...different } } }],
      }, stdin, later + 1, now);
      assert.equal(unmatched.providerQuota.google.fiveHour.remainingFraction, 1);
      assert.equal(unmatched.providerQuota.google.fiveHour.observedAt, now);
    }
  });

  test('relative-only zero confirms full quota while expired or negative relative timers stay invalid', () => {
    const used = { remainingFraction: 0.35, resetTime: fiveHourReset, observedAt: now - 1000 };
    const probe = {
      models: [],
      providerQuota: { google: { fiveHour: used } },
      unavailableReason: null,
      tierName: null,
      accountEmail: null,
      updateInfo: null,
    };
    const stdin = { quota: { 'gemini-5h': { remaining_fraction: 1, reset_in_seconds: 0 } } };
    assert.deepEqual(mergeAgyQuotaProbe(probe, stdin, now).providerQuota.google.fiveHour, {
      remainingFraction: 1, resetTime: null, disabled: false, observedAt: now,
    });

    assert.equal(parseAgyStdinQuota({
      'gemini-5h': { remaining_fraction: 1, reset_in_seconds: -1 },
      'gemini-weekly': { remaining_fraction: 0, reset_in_seconds: 0 },
      '3p-5h': { remaining_fraction: 0.5, reset_in_seconds: 2 },
    }, now + 2_000, now), null);
  });

  test('merges a native bucket against its live text model when the cloud provider bucket is missing', async () => {
    const { agyQuotaExtraLines } = await import('../src/render/quota-table.ts');
    const { mergeConfig } = await import('../src/config.ts');
    const { stripAnsi } = await import('../src/render/ansi.ts');
    const weekly = { remainingFraction: 0.65, resetTime: weeklyReset };
    const fiveHour = (remainingFraction) => ({ remainingFraction, resetTime: fiveHourReset });
    const probe = {
      models: [
        { id: 'gemini-3-pro', remainingFraction: 0.2, windows: { fiveHour: fiveHour(0.2) } },
        { id: 'gemini-3-pro-image', remainingFraction: 0.01, windows: { fiveHour: fiveHour(0.01) } },
        { id: 'claude-sonnet-4-6', remainingFraction: 0.04, windows: { fiveHour: fiveHour(0.04) } },
        { id: 'gemini-3-flash', remainingFraction: 0.02, windows: { weekly: { ...weekly, remainingFraction: 0.02 } } },
      ],
      providerQuota: { google: { weekly } },
      unavailableReason: null,
      tierName: null,
      accountEmail: null,
      updateInfo: null,
    };
    const stdin = {
      model: { id: 'gemini-3-pro' },
      quota: { 'gemini-5h': { remaining_fraction: 0.8, reset_time: fiveHourReset } },
    };
    const merged = mergeAgyQuotaProbe(probe, stdin, now);
    const out = agyQuotaExtraLines({
      config: mergeConfig({ display: { quotaStyle: 'table' } }), now, width: 76, unicode: true, agyQuota: merged,
    }).map(stripAnsi).join('\n');
    assert.match(out, /Google 5h\s+\S+\s+20\.00%\s+~4h/);
    assert.equal(merged.models[0].windows.fiveHour.remainingFraction, 0.2);
    assert.equal(agyQuotaToUsageData(merged, stdin, now).fiveHour, 80);
    assert.equal(merged.providerQuota.google.weekly, weekly);
  });

  test('provider table keeps a legacy weekly window in its labeled column close to reset', async () => {
    const { agyQuotaExtraLines } = await import('../src/render/quota-table.ts');
    const { mergeConfig } = await import('../src/config.ts');
    const { stripAnsi } = await import('../src/render/ansi.ts');
    const agyQuota = {
      models: [{ id: 'gemini-3-pro', remainingFraction: 0.28, resetTime: '2026-11-19T11:00:00Z', window: 'weekly' }],
      providerQuota: null,
      unavailableReason: null,
      tierName: null,
      accountEmail: null,
      updateInfo: null,
    };
    const out = agyQuotaExtraLines({
      config: mergeConfig({ display: { quotaStyle: 'table' } }), now, width: 76, unicode: true, agyQuota,
    }).map(stripAnsi).join('\n');
    assert.match(out, /Google week\s+\S+\s+28\.00%\s+~1h/);
    assert.match(out, /Google 5h\s+--\s+│/);
  });

  test('provider table rounds the native remaining fractions to match agy usage', async () => {
    const { agyQuotaExtraLines } = await import('../src/render/quota-table.ts');
    const { mergeConfig } = await import('../src/config.ts');
    const { stripAnsi } = await import('../src/render/ansi.ts');
    const merged = mergeAgyQuotaProbe(null, {
      quota: {
        'gemini-5h': { remaining_fraction: 0.5979885, reset_time: fiveHourReset },
        'gemini-weekly': { remaining_fraction: 0.8940946, reset_time: weeklyReset },
      },
    }, now);
    const out = agyQuotaExtraLines({
      config: mergeConfig({ display: { quotaStyle: 'table' } }),
      now,
      width: 76,
      unicode: true,
      agyQuota: merged,
    }).map(stripAnsi).join('\n');
    assert.match(out, /Google 5h\s+\S+\s+59\.80%\s+~4h/);
    assert.match(out, /Google week\s+\S+\s+89\.41%\s+~5d/);
  });

  test('provider table replaces missing quota as data arrives and preserves known expired windows', async () => {
    const { agyQuotaExtraLines } = await import('../src/render/quota-table.ts');
    const { mergeConfig } = await import('../src/config.ts');
    const { stripAnsi, textWidth } = await import('../src/render/ansi.ts');
    const imageOnlyProbe = {
      models: [{ id: 'gemini-3-pro-image', remainingFraction: 1 }],
      providerQuota: null,
      unavailableReason: null,
      tierName: null,
      accountEmail: null,
      updateInfo: null,
    };
    const config = mergeConfig({ display: { quotaStyle: 'table' } });
    const rows = (agyQuota) => agyQuotaExtraLines({ config, now, width: 76, unicode: true, agyQuota }).slice(1).map(stripAnsi);
    const startup = rows(mergeAgyQuotaProbe(imageOnlyProbe, {}, now));
    assert.match(startup[0], /^\s*Google 5h\s+--\s+│\s+Claude 5h\s+--$/);
    assert.match(startup[1], /^\s*Google week\s+--\s+│\s+Claude week\s+--$/);

    const partialProbe = {
      ...imageOnlyProbe,
      providerQuota: { claude: { weekly: { remainingFraction: 0, resetTime: '2026-11-19T09:59:00Z' } } },
    };
    const available = rows(mergeAgyQuotaProbe(partialProbe, {
      quota: { 'gemini-weekly': { remaining_fraction: 0.75, reset_time: weeklyReset } },
    }, now));
    assert.match(available[0], /^\s*Google 5h\s+--\s+│\s+Claude 5h\s+--$/);
    assert.match(available[1], /^\s*Google week\s+\S+\s+75\.00%\s+~5d\s+│\s+Claude week\s+\S+\s+100\.00%$/);
    const allRows = [...startup, ...available];
    assert.ok(allRows.every((row) => textWidth(row) <= 76));
    assert.equal(new Set(allRows.map((row) => row.indexOf('│'))).size, 1);
  });

  test('pickFresherQuotaWindow & quota cache anchor earlier non-expired resetTime for full windows (>= 1) instead of sliding 5h/7d forward', () => {
    const anchoredReset = new Date(now + 3 * 60 * 60 * 1000).toISOString();
    const floatingCloudReset = new Date(now + 5 * 60 * 60 * 1000).toISOString();
    const expiredReset = new Date(now - 10_000).toISOString();

    const anchoredFull = { remainingFraction: 1, resetTime: anchoredReset };
    const floatingFull = { remainingFraction: 1, resetTime: floatingCloudReset };
    const expiredFull = { remainingFraction: 1, resetTime: expiredReset };

    // Both full & non-expired -> keeps earlier anchored resetTime
    assert.equal(pickFresherQuotaWindow(anchoredFull, floatingFull, now)?.resetTime, anchoredReset);
    assert.equal(pickFresherQuotaWindow(floatingFull, anchoredFull, now)?.resetTime, anchoredReset);

    // Expired full vs non-expired full -> advances to non-expired
    assert.equal(pickFresherQuotaWindow(expiredFull, floatingFull, now)?.resetTime, floatingCloudReset);
    assert.equal(pickFresherQuotaWindow(floatingFull, expiredFull, now)?.resetTime, floatingCloudReset);

    // mergeQuotaWindows & writeCache preserve earlier anchored resetTime on full windows for same account
    const prevModels = [
      {
        id: 'gemini-3-pro',
        remainingFraction: 1,
        resetTime: anchoredReset,
        window: 'fiveHour',
        windows: { fiveHour: { remainingFraction: 1, resetTime: anchoredReset, observedAt: now - 30_000 } },
      },
    ];
    const freshModels = [
      {
        id: 'gemini-3-pro',
        remainingFraction: 1,
        resetTime: floatingCloudReset,
        window: 'fiveHour',
        windows: { fiveHour: { remainingFraction: 1, resetTime: floatingCloudReset, observedAt: now } },
      },
    ];
    const mergedModels = mergeQuotaWindows(freshModels, prevModels, now);
    assert.equal(mergedModels[0].windows.fiveHour.resetTime, anchoredReset);
    assert.equal(mergedModels[0].resetTime, anchoredReset);

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-quota-cache-anchor-'));
    try {
      const cachePath = path.join(tmp, 'quota-cache.json');
      const realNow = Date.now();
      const realAnchored = new Date(realNow + 2 * 3600_000).toISOString();
      const realFloating = new Date(realNow + 5 * 3600_000).toISOString();
      const tok = { accessToken: 'tok-same', email: 'user@example.com' };

      writeCache(
        [
          {
            id: 'gemini-3-pro',
            remainingFraction: 1,
            resetTime: realAnchored,
            window: 'fiveHour',
            windows: { fiveHour: { remainingFraction: 1, resetTime: realAnchored, observedAt: realNow } },
          },
        ],
        tok,
        'Pro',
        'user@example.com',
        { google: { fiveHour: { remainingFraction: 1, resetTime: realAnchored } } },
        cachePath,
      );

      writeCache(
        [
          {
            id: 'gemini-3-pro',
            remainingFraction: 1,
            resetTime: realFloating,
            window: 'fiveHour',
            windows: { fiveHour: { remainingFraction: 1, resetTime: realFloating, observedAt: realNow + 1000 } },
          },
        ],
        tok,
        'Pro',
        'user@example.com',
        { google: { fiveHour: { remainingFraction: 1, resetTime: realFloating } } },
        cachePath,
      );

      const saved = readCacheRaw(cachePath);
      assert.equal(saved.data[0].resetTime, realAnchored);
      assert.equal(saved.data[0].windows.fiveHour.resetTime, realAnchored);
      assert.equal(saved.providerQuota.google.fiveHour.resetTime, realAnchored);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('ignores expired stdin.quota buckets, supports reset_in_seconds, and resets expired top-level 0% in agyQuotaToUsageData', () => {
    const pastIso = new Date(now - 5_000).toISOString();

    // 1. reset_in_seconds populates resetTime when reset_time is absent; expired reset_time or <= 0 reset_in_seconds are ignored
    const parsedStdin = parseAgyStdinQuota(
      {
        'gemini-5h': { remaining_fraction: 0, reset_time: pastIso },
        'gemini-weekly': { remaining_fraction: 0.5, reset_in_seconds: 3600 },
        '3p-5h': { remaining_fraction: 0, reset_in_seconds: 0 },
      },
      now,
    );
    assert.equal(parsedStdin?.google?.fiveHour, undefined, 'expired 0% stdin bucket must be ignored');
    assert.equal(parsedStdin?.google?.weekly?.remainingFraction, 0.5);
    assert.equal(parsedStdin?.google?.weekly?.resetTime, new Date(now + 3600_000).toISOString());
    assert.equal(parsedStdin?.claude, undefined);

    // 2. Frozen expired 0% stdin.quota does not overwrite live cloud quota in mergeAgyQuotaProbe
    const liveProbe = {
      models: [
        {
          id: 'gemini-3-pro',
          displayName: 'Gemini 3 Pro',
          modelProvider: 'MODEL_PROVIDER_GOOGLE',
          remainingFraction: 1,
          resetTime: fiveHourReset,
          windows: { fiveHour: { remainingFraction: 1, resetTime: fiveHourReset } },
        },
      ],
      providerQuota: {
        google: { fiveHour: { remainingFraction: 1, resetTime: fiveHourReset } },
      },
      unavailableReason: null,
      tierName: 'Pro',
      accountEmail: null,
      updateInfo: null,
    };
    const afterMerge = mergeAgyQuotaProbe(
      liveProbe,
      { quota: { 'gemini-5h': { remaining_fraction: 0, reset_time: pastIso } } },
      now,
    );
    assert.equal(afterMerge?.providerQuota?.google?.fiveHour?.remainingFraction, 1);
    assert.equal(afterMerge?.models[0].remainingFraction, 1);

    // 3. When both providerQuota and matchedModel windows have expired, agyQuotaToUsageData treats top-level expired 0% as reset (fiveHour: 0)
    const expiredLimitProbe = {
      models: [
        {
          id: 'gemini-3-pro',
          displayName: 'Gemini 3 Pro',
          modelProvider: 'MODEL_PROVIDER_GOOGLE',
          remainingFraction: 0,
          resetTime: pastIso,
          windows: {
            fiveHour: { remainingFraction: 0, resetTime: pastIso },
          },
        },
      ],
      providerQuota: {
        google: {
          fiveHour: { remainingFraction: 0, resetTime: pastIso },
        },
      },
      unavailableReason: null,
      tierName: 'Pro',
      accountEmail: null,
      updateInfo: null,
    };
    const usage = agyQuotaToUsageData(expiredLimitProbe, { model: { id: 'gemini-3-pro' } }, now);
    assert.equal(usage?.fiveHour, 0, 'expired limit cycle must recover to 0% used instead of 100% Limit reached');
    assert.equal(usage?.fiveHourResetAt, null);
    assert.equal(usage?.fiveHourRemainingExact, 100);
  });

  test('agyQuotaToUsageData recovers to 100% when providerQuota windows are all expired and matchedModel is absent', () => {
    const pastIso = new Date(now - 5_000).toISOString();

    const expiredPqOnlyProbe = {
      models: [],
      providerQuota: {
        google: {
          fiveHour: { remainingFraction: 0, resetTime: pastIso },
          weekly: { remainingFraction: 0.4, resetTime: pastIso },
        },
      },
      unavailableReason: null,
      tierName: 'Pro',
      accountEmail: null,
      updateInfo: null,
    };
    assert.deepEqual(
      agyQuotaToUsageData(expiredPqOnlyProbe, { model: { id: 'gemini-3-pro' } }, now),
      {
        fiveHour: 0,
        sevenDay: null,
        fiveHourResetAt: null,
        sevenDayResetAt: null,
        fiveHourRemainingExact: 100,
        sevenDayRemainingExact: null,
      },
    );

    const expiredArgonProbe = {
      models: [],
      providerQuota: {
        argon: {
          weekly: { remainingFraction: 0, resetTime: pastIso },
        },
      },
      unavailableReason: null,
      tierName: 'Pro',
      accountEmail: null,
      updateInfo: null,
    };
    assert.deepEqual(
      agyQuotaToUsageData(
        expiredArgonProbe,
        { model: { id: 'gemini-4-argon-medium', display_name: 'Gemini 4 Argon (Medium)' } },
        now,
      ),
      {
        fiveHour: 0,
        sevenDay: null,
        fiveHourResetAt: null,
        sevenDayResetAt: null,
        sevenDayLabel: 'Argon 7d',
        fiveHourRemainingExact: 100,
        sevenDayRemainingExact: null,
      },
    );

    // Without matchedModel or any providerQuota window, still returns null
    const emptyProbe = {
      models: [],
      providerQuota: null,
      unavailableReason: null,
      tierName: 'Pro',
      accountEmail: null,
      updateInfo: null,
    };
    assert.equal(agyQuotaToUsageData(emptyProbe, { model: { id: 'gemini-3-pro' } }, now), null);
  });

  test('does not fall back to another providerQuota when matchedModel has its own quota and avoids mislabeling fallback as Argon 7d', () => {
    const googleOnlyPq = {
      google: {
        fiveHour: { remainingFraction: 0.95, resetTime: fiveHourReset },
        weekly: { remainingFraction: 0.85, resetTime: weeklyReset },
      },
    };

    // 1. Claude model with matchedModel windows is not overwritten by Google providerQuota
    const claudeWindowProbe = {
      models: [
        {
          id: 'claude-sonnet-4-6',
          displayName: 'Claude Sonnet 4.6',
          modelProvider: 'MODEL_PROVIDER_ANTHROPIC',
          remainingFraction: 0.2,
          resetTime: fiveHourReset,
          windows: {
            fiveHour: { remainingFraction: 0.2, resetTime: fiveHourReset },
          },
        },
      ],
      providerQuota: googleOnlyPq,
      unavailableReason: null,
      tierName: 'Pro',
      accountEmail: null,
      updateInfo: null,
    };
    const claudeWindowUsage = agyQuotaToUsageData(
      claudeWindowProbe,
      { model: { id: 'claude-sonnet-4-6', display_name: 'Claude Sonnet 4.6' } },
      now,
    );
    assert.equal(claudeWindowUsage?.fiveHour, 80);
    assert.equal(claudeWindowUsage?.sevenDay, null);
    assert.equal(claudeWindowUsage?.sevenDayLabel, undefined);

    // 2. Claude model with only top-level remainingFraction is not overwritten by Google providerQuota
    const claudeTopLevelProbe = {
      ...claudeWindowProbe,
      models: [
        {
          id: 'claude-sonnet-4-6',
          displayName: 'Claude Sonnet 4.6',
          modelProvider: 'MODEL_PROVIDER_ANTHROPIC',
          remainingFraction: 0.35,
          resetTime: fiveHourReset,
        },
      ],
    };
    const claudeTopLevelUsage = agyQuotaToUsageData(
      claudeTopLevelProbe,
      { model: { id: 'claude-sonnet-4-6', display_name: 'Claude Sonnet 4.6' } },
      now,
    );
    assert.equal(claudeTopLevelUsage?.fiveHour, 65);
    assert.equal(claudeTopLevelUsage?.sevenDay, null);

    // 3. Argon model with matchedModel uses Argon's quota and Argon 7d label instead of Google
    const argonModelProbe = {
      models: [
        {
          id: 'gemini-4-argon-medium',
          displayName: 'Gemini 4 Argon (Medium)',
          modelProvider: 'MODEL_PROVIDER_GOOGLE',
          remainingFraction: 0.3,
          resetTime: weeklyReset,
          windows: {
            weekly: { remainingFraction: 0.3, resetTime: weeklyReset },
          },
        },
      ],
      providerQuota: googleOnlyPq,
      unavailableReason: null,
      tierName: 'Pro',
      accountEmail: null,
      updateInfo: null,
    };
    const argonModelUsage = agyQuotaToUsageData(
      argonModelProbe,
      { model: { id: 'gemini-4-argon-medium', display_name: 'Gemini 4 Argon (Medium)' } },
      now,
    );
    assert.equal(argonModelUsage?.fiveHour, null);
    assert.equal(argonModelUsage?.sevenDay, 70);
    assert.equal(argonModelUsage?.sevenDayLabel, 'Argon 7d');

    // 4. Argon model falling back to Google when both providerQuota.argon and matchedModel are absent must NOT emit Argon 7d
    const argonFallbackProbe = {
      models: [],
      providerQuota: googleOnlyPq,
      unavailableReason: null,
      tierName: 'Pro',
      accountEmail: null,
      updateInfo: null,
    };
    const argonFallbackUsage = agyQuotaToUsageData(
      argonFallbackProbe,
      { model: { id: 'gemini-4-argon-medium', display_name: 'Gemini 4 Argon (Medium)' } },
      now,
    );
    assert.equal(argonFallbackUsage?.fiveHour, 5);
    assert.equal(argonFallbackUsage?.sevenDay, 15);
    assert.equal(argonFallbackUsage?.sevenDayLabel, undefined);
  });

  test('classifies Orchestrator (Argon/Neon/Carbon) and Gemini 4 Neon/Carbon/Hydrogen under google without Argon 7d mislabeling', () => {
    assert.equal(classifyQuotaProvider('orchestrator-argon', 'Orchestrator (Argon)', 'MODEL_PROVIDER_GOOGLE'), 'google');
    assert.equal(classifyQuotaProvider('orchestrator-argon', 'Orchestrator (Argon)', null), 'google');
    assert.equal(classifyQuotaProvider('orchestrator-neon', 'Orchestrator (Neon)', null), 'google');
    assert.equal(classifyQuotaProvider('orchestrator-carbon', 'Orchestrator (Carbon)', null), 'google');
    assert.equal(classifyQuotaProvider('gemini-4-neon', 'Gemini 4 Neon (XHigh)', 'MODEL_PROVIDER_GOOGLE'), 'google');
    assert.equal(classifyQuotaProvider('gemini-4-carbon', 'Gemini 4 Carbon (High)', null), 'google');
    assert.equal(classifyQuotaProvider('gemini-4-hydrogen', 'Gemini 4 Hydrogen (XHigh)', null), 'google');
    assert.equal(classifyQuotaProvider('gemini-4-argon', 'Gemini 4 Argon (Medium)', 'MODEL_PROVIDER_GOOGLE'), 'argon');

    const probe = {
      models: [],
      providerQuota: {
        google: {
          fiveHour: { remainingFraction: 0.97, resetTime: fiveHourReset },
          weekly: { remainingFraction: 0.47, resetTime: weeklyReset },
        },
        argon: {
          weekly: { remainingFraction: 0.8, resetTime: weeklyReset },
        },
      },
      unavailableReason: null,
      tierName: 'Pro',
      accountEmail: null,
      updateInfo: null,
    };

    const orchUsage = agyQuotaToUsageData(
      probe,
      { model: { id: 'orchestrator-argon', display_name: 'Orchestrator (Argon)' } },
      now,
    );
    assert.equal(orchUsage?.fiveHour, 3);
    assert.equal(orchUsage?.sevenDay, 53);
    assert.equal(orchUsage?.sevenDayLabel, undefined, 'Orchestrator (Argon) belongs to Google, not Argon 7d');

    const argonUsage = agyQuotaToUsageData(
      probe,
      { model: { id: 'gemini-4-argon', display_name: 'Gemini 4 Argon (Medium)' } },
      now,
    );
    assert.equal(argonUsage?.fiveHour, null);
    assert.equal(argonUsage?.sevenDay, 20);
    assert.equal(argonUsage?.sevenDayLabel, 'Argon 7d');
  });

  test('replays agy v1.5.26 state.json quota over sliding 100% cloud cache without false Argon row', async () => {
    const { agyQuotaExtraLines } = await import('../src/render/quota-table.ts');
    const { mergeConfig } = await import('../src/config.ts');
    const { stripAnsi } = await import('../src/render/ansi.ts');

    const replayNow = Date.parse('2026-12-08T08:00:00.000Z');
    const sliding5h = new Date(replayNow + 5 * 3600_000).toISOString();
    const sliding7d = new Date(replayNow + 7 * 86400_000).toISOString();
    const real5h = new Date(replayNow + 3 * 3600_000 + 42 * 60_000).toISOString();
    const realWeekly = new Date(replayNow + (5 * 24 * 60 + 18 * 60 + 5) * 60_000).toISOString();

    const probe = {
      models: [
        {
          id: 'gemini-4-neon',
          displayName: 'Gemini 4 Neon (XHigh)',
          modelProvider: 'MODEL_PROVIDER_GOOGLE',
          remainingFraction: 1,
          resetTime: sliding7d,
          windows: {
            fiveHour: { remainingFraction: 1, resetTime: sliding5h, observedAt: replayNow - 60_000 },
            weekly: { remainingFraction: 1, resetTime: sliding7d, observedAt: replayNow - 60_000 },
          },
        },
        {
          id: 'orchestrator-argon',
          displayName: 'Orchestrator (Argon)',
          modelProvider: 'MODEL_PROVIDER_GOOGLE',
          remainingFraction: 1,
          resetTime: sliding7d,
          windows: {
            fiveHour: { remainingFraction: 1, resetTime: sliding5h, observedAt: replayNow - 60_000 },
            weekly: { remainingFraction: 1, resetTime: sliding7d, observedAt: replayNow - 60_000 },
          },
        },
        {
          id: 'claude-opus-5-5',
          displayName: 'Claude Opus 5.5 (High)',
          modelProvider: 'MODEL_PROVIDER_ANTHROPIC',
          remainingFraction: 0.4,
          resetTime: sliding5h,
          windows: {
            fiveHour: { remainingFraction: 0.4, resetTime: sliding5h, observedAt: replayNow - 60_000 },
            weekly: { remainingFraction: 0.6, resetTime: sliding7d, observedAt: replayNow - 60_000 },
          },
        },
      ],
      providerQuota: {
        google: {
          fiveHour: { remainingFraction: 1, resetTime: sliding5h, observedAt: replayNow - 60_000 },
          weekly: { remainingFraction: 1, resetTime: sliding7d, observedAt: replayNow - 60_000 },
        },
        claude: {
          fiveHour: { remainingFraction: 0.4, resetTime: sliding5h, observedAt: replayNow - 60_000 },
          weekly: { remainingFraction: 0.6, resetTime: sliding7d, observedAt: replayNow - 60_000 },
        },
      },
      unavailableReason: null,
      tierName: 'Google AI Pro',
      accountEmail: null,
      updateInfo: null,
    };

    const stdin = {
      model: { id: 'orchestrator-argon', display_name: 'Orchestrator (Argon)' },
      quota: {
        'gemini-5h': { remaining_fraction: 0.9737315, reset_time: real5h },
        'gemini-weekly': { remaining_fraction: 0.4745181, reset_time: realWeekly },
        '3p-5h': { remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z', reset_in_seconds: 0 },
        '3p-weekly': { remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z', reset_in_seconds: 0 },
      },
    };

    const merged = mergeAgyQuotaProbe(probe, stdin, replayNow);
    const out = agyQuotaExtraLines({
      config: mergeConfig({ display: { quotaStyle: 'table' } }),
      now: replayNow,
      width: 120,
      unicode: true,
      agyQuota: merged,
    }).map(stripAnsi).join('\n');

    assert.match(out, /Google 5h\s+\S+\s+97\.37%\s+~3h42m\s+│\s+Claude 5h\s+\S+\s+100\.00%$/m);
    assert.match(out, /Google week\s+\S+\s+47\.45%\s+~5d18h5m\s+│\s+Claude week\s+\S+\s+100\.00%$/m);
    assert.doesNotMatch(out, /Argon/);
  });

  test('renderProviderTable guards real model consumption against false-full providerQuota while honoring native confirmed full and cross-cycle resets', async () => {
    const { agyQuotaExtraLines } = await import('../src/render/quota-table.ts');
    const { mergeConfig } = await import('../src/config.ts');
    const { stripAnsi } = await import('../src/render/ansi.ts');

    const config = mergeConfig({ display: { quotaStyle: 'table' } });
    const render = (agyQuota) => agyQuotaExtraLines({
      config,
      now,
      width: 120,
      unicode: true,
      agyQuota,
    }).map(stripAnsi).join('\n');

    const slidingWeekly = new Date(now + 7 * 86400_000).toISOString();
    const baseModels = [{
      id: 'gemini-4-neon',
      displayName: 'Gemini 4 Neon (XHigh)',
      modelProvider: 'MODEL_PROVIDER_GOOGLE',
      remainingFraction: 0.4811,
      resetTime: weeklyReset,
      windows: {
        weekly: { remainingFraction: 0.4811, resetTime: weeklyReset, observedAt: now },
      },
    }];

    // 1. False-full providerQuota (sliding resetTime OR cloud resetTime:null without disabled:false) inside cycle must not hide 48.11% model consumption
    for (const candidateSummary of [
      { remainingFraction: 1, resetTime: slidingWeekly, observedAt: now },
      { remainingFraction: 1, resetTime: slidingWeekly, observedAt: now + 1 },
      { remainingFraction: 1, resetTime: slidingWeekly, observedAt: now + 60_000 },
      { remainingFraction: 1, resetTime: null, observedAt: now },
      { remainingFraction: 1, resetTime: null, observedAt: now + 60_000 },
    ]) {
      const defended = render({
        models: baseModels,
        providerQuota: {
          google: {
            weekly: candidateSummary,
          },
        },
        unavailableReason: null,
        tierName: null,
        accountEmail: null,
        updateInfo: null,
      });
      assert.match(defended, /Google week\s+\S+\s+48\.11%\s+~5d/, `summary=${JSON.stringify(candidateSummary)} inside cycle must not pierce defense`);
    }

    // 2. Native confirmed full sentinel (resetTime: null, disabled: false) still overrides to 100.00%
    const nativeFull = render({
      models: baseModels,
      providerQuota: {
        google: {
          weekly: { remainingFraction: 1, resetTime: null, disabled: false, observedAt: now },
        },
      },
      unavailableReason: null,
      tierName: null,
      accountEmail: null,
      updateInfo: null,
    });
    assert.match(nativeFull, /Google week\s+██████\s+100\.00%/);

    // 3. Cross-cycle reset (summary observedAt >= modelWin.resetTime) or expired/full modelWin overrides to 100.00%
    for (const resetTime of [slidingWeekly, null]) {
      const crossedReset = render({
        models: baseModels,
        providerQuota: {
          google: {
            weekly: { remainingFraction: 1, resetTime, observedAt: Date.parse(weeklyReset) },
          },
        },
        unavailableReason: null,
        tierName: null,
        accountEmail: null,
        updateInfo: null,
      });
      assert.match(crossedReset, /Google week\s+██████\s+100\.00%/);
    }

    const expiredModelReset = render({
      models: [{
        ...baseModels[0],
        resetTime: new Date(now - 1_000).toISOString(),
        windows: {
          weekly: { remainingFraction: 0.4811, resetTime: new Date(now - 1_000).toISOString(), observedAt: now - 60_000 },
        },
      }],
      providerQuota: {
        google: {
          weekly: { remainingFraction: 1, resetTime: null, observedAt: now },
        },
      },
      unavailableReason: null,
      tierName: null,
      accountEmail: null,
      updateInfo: null,
    });
    assert.match(expiredModelReset, /Google week\s+██████\s+100\.00%/);

    const noConsumptionModel = render({
      models: [],
      providerQuota: {
        google: {
          weekly: { remainingFraction: 1, resetTime: null, observedAt: now },
        },
      },
      unavailableReason: null,
      tierName: null,
      accountEmail: null,
      updateInfo: null,
    });
    assert.match(noConsumptionModel, /Google week\s+██████\s+100\.00%/);
  });

  test('agyQuotaToUsageData defends minimal mode against false-full providerQuota using matched or sibling provider models', () => {
    const slidingFive = new Date(now + 5 * 3600_000).toISOString();
    const slidingWeekly = new Date(now + 7 * 86400_000).toISOString();

    const neonModel = {
      id: 'gemini-4-neon',
      displayName: 'Gemini 4 Neon (XHigh)',
      modelProvider: 'MODEL_PROVIDER_GOOGLE',
      remainingFraction: 0.4811,
      resetTime: weeklyReset,
      windows: {
        fiveHour: { remainingFraction: 0.82, resetTime: fiveHourReset, observedAt: now },
        weekly: { remainingFraction: 0.4811, resetTime: weeklyReset, observedAt: now },
      },
    };
    const imageModel = {
      id: 'gemini-3-pro-image',
      displayName: 'Gemini 3 Pro Image',
      modelProvider: 'MODEL_PROVIDER_GOOGLE',
      remainingFraction: 0.01,
      resetTime: weeklyReset,
      windows: {
        fiveHour: { remainingFraction: 0.01, resetTime: fiveHourReset, observedAt: now },
        weekly: { remainingFraction: 0.01, resetTime: weeklyReset, observedAt: now },
      },
    };
    const falseFullPq = {
      google: {
        fiveHour: { remainingFraction: 1, resetTime: slidingFive, observedAt: now + 60_000 },
        weekly: { remainingFraction: 1, resetTime: slidingWeekly, observedAt: now + 60_000 },
      },
    };

    // 1. Direct matched model beats in-cycle false-full providerQuota
    const directUsage = agyQuotaToUsageData(
      {
        models: [neonModel, imageModel],
        providerQuota: falseFullPq,
        unavailableReason: null,
        tierName: 'Pro',
        accountEmail: null,
        updateInfo: null,
      },
      { model: { id: 'gemini-4-neon', display_name: 'Gemini 4 Neon (XHigh)' } },
      now,
    );
    assert.equal(directUsage?.fiveHour, 18);
    assert.equal(directUsage?.sevenDay, 52);
    assert.equal(directUsage?.sevenDayRemainingExact, 48.11);
    assert.equal(directUsage?.sevenDayResetAt?.toISOString(), weeklyReset);

    // 2. Sibling provider model (orchestrator-argon active, consumption on gemini-4-neon; image model excluded)
    const siblingUsage = agyQuotaToUsageData(
      {
        models: [
          {
            id: 'orchestrator-argon',
            displayName: 'Orchestrator (Argon)',
            modelProvider: 'MODEL_PROVIDER_GOOGLE',
            remainingFraction: 1,
            resetTime: slidingWeekly,
            windows: {
              fiveHour: { remainingFraction: 1, resetTime: slidingFive, observedAt: now },
              weekly: { remainingFraction: 1, resetTime: slidingWeekly, observedAt: now },
            },
          },
          neonModel,
          imageModel,
        ],
        providerQuota: falseFullPq,
        unavailableReason: null,
        tierName: 'Pro',
        accountEmail: null,
        updateInfo: null,
      },
      { model: { id: 'orchestrator-argon', display_name: 'Orchestrator (Argon)' } },
      now,
    );
    assert.equal(siblingUsage?.fiveHour, 18);
    assert.equal(siblingUsage?.sevenDay, 52);
    assert.equal(siblingUsage?.sevenDayRemainingExact, 48.11);
    assert.equal(siblingUsage?.sevenDayLabel, undefined);

    // 3. Authoritative non-full summary still wins over model window
    const authUsage = agyQuotaToUsageData(
      {
        models: [neonModel],
        providerQuota: {
          google: {
            weekly: { remainingFraction: 0.9906, resetTime: weeklyReset, observedAt: now },
          },
        },
        unavailableReason: null,
        tierName: 'Pro',
        accountEmail: null,
        updateInfo: null,
      },
      { model: { id: 'gemini-4-neon', display_name: 'Gemini 4 Neon (XHigh)' } },
      now,
    );
    assert.equal(authUsage?.sevenDayRemainingExact, 99.06);

    // 4. Native confirmed full sentinel (resetTime: null, disabled: false) still wins
    const nativeFullUsage = agyQuotaToUsageData(
      {
        models: [neonModel],
        providerQuota: {
          google: {
            fiveHour: { remainingFraction: 1, resetTime: null, disabled: false, observedAt: now },
            weekly: { remainingFraction: 1, resetTime: null, disabled: false, observedAt: now },
          },
        },
        unavailableReason: null,
        tierName: 'Pro',
        accountEmail: null,
        updateInfo: null,
      },
      { model: { id: 'gemini-4-neon', display_name: 'Gemini 4 Neon (XHigh)' } },
      now,
    );
    assert.equal(nativeFullUsage?.fiveHour, 0);
    assert.equal(nativeFullUsage?.sevenDay, 0);
    assert.equal(nativeFullUsage?.sevenDayResetAt, null);

    // 5. Cloud full bucket with resetTime: null (disabled undefined) must NOT spoof native sentinel inside cycle
    const cloudNullResetBlocked = agyQuotaToUsageData(
      {
        models: [neonModel],
        providerQuota: {
          google: {
            fiveHour: { remainingFraction: 1, resetTime: null, observedAt: now },
            weekly: { remainingFraction: 1, resetTime: null, observedAt: now },
          },
        },
        unavailableReason: null,
        tierName: 'Pro',
        accountEmail: null,
        updateInfo: null,
      },
      { model: { id: 'gemini-4-neon', display_name: 'Gemini 4 Neon (XHigh)' } },
      now,
    );
    assert.equal(cloudNullResetBlocked?.fiveHour, 18);
    assert.equal(cloudNullResetBlocked?.sevenDay, 52);
    assert.equal(cloudNullResetBlocked?.sevenDayRemainingExact, 48.11);

    // 6. Cloud resetTime: null still returns 100% across cycle boundary or when model has no live consumption
    const cloudNullResetCrossed = agyQuotaToUsageData(
      {
        models: [neonModel],
        providerQuota: {
          google: {
            weekly: { remainingFraction: 1, resetTime: null, observedAt: Date.parse(weeklyReset) },
          },
        },
        unavailableReason: null,
        tierName: 'Pro',
        accountEmail: null,
        updateInfo: null,
      },
      { model: { id: 'gemini-4-neon', display_name: 'Gemini 4 Neon (XHigh)' } },
      now,
    );
    assert.equal(cloudNullResetCrossed?.sevenDay, 0);
    assert.equal(cloudNullResetCrossed?.sevenDayRemainingExact, 100);

    const cloudNullResetExpiredModel = agyQuotaToUsageData(
      {
        models: [{
          ...neonModel,
          resetTime: new Date(now - 1_000).toISOString(),
          windows: {
            weekly: { remainingFraction: 0.4811, resetTime: new Date(now - 1_000).toISOString(), observedAt: now - 60_000 },
          },
        }],
        providerQuota: {
          google: {
            weekly: { remainingFraction: 1, resetTime: null, observedAt: now },
          },
        },
        unavailableReason: null,
        tierName: 'Pro',
        accountEmail: null,
        updateInfo: null,
      },
      { model: { id: 'gemini-4-neon', display_name: 'Gemini 4 Neon (XHigh)' } },
      now,
    );
    assert.equal(cloudNullResetExpiredModel?.sevenDay, 0);
    assert.equal(cloudNullResetExpiredModel?.sevenDayRemainingExact, 100);

    const cloudNullResetNoModels = agyQuotaToUsageData(
      {
        models: [],
        providerQuota: {
          google: {
            weekly: { remainingFraction: 1, resetTime: null, observedAt: now },
          },
        },
        unavailableReason: null,
        tierName: 'Pro',
        accountEmail: null,
        updateInfo: null,
      },
      { model: { id: 'gemini-4-neon', display_name: 'Gemini 4 Neon (XHigh)' } },
      now,
    );
    assert.equal(cloudNullResetNoModels?.sevenDay, 0);
    assert.equal(cloudNullResetNoModels?.sevenDayRemainingExact, 100);
  });
});
