import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { quotaModule, withEnv } from './_helpers/quota-test-utils.mjs';

const {
  fetchQuotaFromCloud,
  fetchTierFromCloud,
  fetchAccountEmail,
  extractTierName,
  parseQuotaSummary,
  enrichModelsWithQuotaSummary,
  backfillProviderQuotaFromModels,
  normalizeQuotaModels,
} = quotaModule;

describe('quota / cloud', () => {
  describe('fetchAccountEmail', () => {
    test('returns the email from the userinfo response', async () => {
      const originalFetch = globalThis.fetch;
      let calledUrl = null;
      globalThis.fetch = async (url) => {
        calledUrl = String(url);
        return { ok: true, json: async () => ({ sub: '1', email: 'who@gmail.com' }) };
      };
      try {
        assert.equal(await fetchAccountEmail('tok'), 'who@gmail.com');
        assert.match(calledUrl, /userinfo/);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    test('falls through to the next endpoint when the first fails', async () => {
      const originalFetch = globalThis.fetch;
      let calls = 0;
      globalThis.fetch = async () => {
        calls += 1;
        if (calls === 1) throw new Error('connect timeout');
        return { ok: true, json: async () => ({ email: 'who@gmail.com' }) };
      };
      try {
        assert.equal(await fetchAccountEmail('tok'), 'who@gmail.com');
        assert.equal(calls, 2);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    test('returns null when every endpoint is unavailable', async () => {
      const originalFetch = globalThis.fetch;
      globalThis.fetch = async () => { throw new Error('network down'); };
      try {
        assert.equal(await fetchAccountEmail('tok'), null);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    test('returns null on a non-ok response with no usable body', async () => {
      const originalFetch = globalThis.fetch;
      globalThis.fetch = async () => ({ ok: false, status: 401, json: async () => ({}) });
      try {
        assert.equal(await fetchAccountEmail('tok'), null);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  });

  describe('fetchQuotaFromCloud', () => {
    test('returns an auth diagnostic for auth failures', async () => {
      const originalFetch = globalThis.fetch;
      globalThis.fetch = async (url) => {
        if (String(url).includes('loadCodeAssist')) {
          return {
            ok: true,
            json: async () => ({ cloudaicompanionProject: 'test-project' })
          };
        }
        return {
          ok: false,
          status: 401,
          json: async () => ({})
        };
      };

      try {
        const quotas = await fetchQuotaFromCloud('expired-token');

        assert.equal(quotas.length, 0);
        assert.equal(quotas.unavailableReason, 'auth_failed');
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    test('returns a fetch diagnostic for transport failures', async () => {
      const originalFetch = globalThis.fetch;
      globalThis.fetch = async () => {
        throw new Error('network down');
      };

      try {
        const quotas = await fetchQuotaFromCloud('token');

        assert.equal(quotas.length, 0);
        assert.equal(quotas.unavailableReason, 'quota_fetch_failed');
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    test('passes AbortSignal to fetch and handles timeout aborts', async () => {
      const originalFetch = globalThis.fetch;
      let signalPassed = null;
      globalThis.fetch = async (url, options) => {
        signalPassed = options?.signal;
        throw new Error('simulate instant network failure');
      };

      try {
        await fetchQuotaFromCloud('token');
        assert.ok(signalPassed, 'AbortSignal must be passed to fetch');
        assert.equal(typeof signalPassed.aborted, 'boolean');
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    test('respects AGY_HUD_ENDPOINTS and AGY_HUD_INTERESTING_MODELS env overrides', async () => {
      const originalFetch = globalThis.fetch;
      const requestedUrls = [];
      globalThis.fetch = async (url) => {
        requestedUrls.push(String(url));
        return {
          ok: true,
          status: 200,
          json: async () => ({
            models: {
              'custom-model-id-1': {
                displayName: 'Custom Model 1',
                quotaInfo: { remainingFraction: 0.8, resetTime: null }
              },
              'gemini-3-flash-agent': {
                displayName: 'Gemini 3.5 Flash',
                quotaInfo: { remainingFraction: 0.9, resetTime: null }
              }
            }
          })
        };
      };

      process.env.AGY_HUD_ENDPOINTS = 'https://custom-endpoint.com,https://another-endpoint.com';
      process.env.AGY_HUD_INTERESTING_MODELS = 'custom-model-id-1';

      try {
        const quotas = await fetchQuotaFromCloud('token');

        assert.ok(requestedUrls.length > 0);
        assert.ok(requestedUrls[0].startsWith('https://custom-endpoint.com'));

        assert.equal(quotas.length, 1);
        assert.equal(quotas[0].id, 'custom-model-id-1');
        assert.equal(quotas[0].remainingFraction, 0.8);
      } finally {
        globalThis.fetch = originalFetch;
        delete process.env.AGY_HUD_ENDPOINTS;
        delete process.env.AGY_HUD_INTERESTING_MODELS;
      }
    });

    test('preserves the authoritative providerQuota summary on the returned models', async () => {
      const originalFetch = globalThis.fetch;
      const resetTime = new Date(Date.now() + 6 * 24 * 60 * 60 * 1000).toISOString();
      const summary = {
        groups: [{
          displayName: 'Gemini Models',
          buckets: [{ bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.9906, resetTime }],
        }],
      };
      globalThis.fetch = async (url) => {
        if (String(url).includes('retrieveUserQuotaSummary')) {
          return { ok: true, status: 200, json: async () => summary };
        }
        if (String(url).includes('fetchAvailableModels')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              models: {
                'gemini-3-flash-agent': {
                  displayName: 'Gemini 3 Flash Agent',
                  modelProvider: 'MODEL_PROVIDER_GOOGLE',
                  quotaInfo: { remainingFraction: 0.9, resetTime },
                },
              },
            }),
          };
        }
        return { ok: false, status: 404, json: async () => ({}) };
      };

      try {
        const startedAt = Date.now();
        const quotas = await fetchQuotaFromCloud('token');
        assert.equal(quotas.length, 1);
        assert.equal(quotas.providerQuota.google.weekly.remainingFraction, 0.9906);
        assert.equal(quotas.providerQuota.google.weekly.resetTime, resetTime);
        assert.ok(quotas.providerQuota.google.weekly.observedAt >= startedAt);
        assert.equal(quotas[0].windows.weekly.observedAt, quotas.providerQuota.google.weekly.observedAt);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    test('ignores disabled buckets so they cannot pin a stale 100% window', () => {
      const resetTime = new Date(Date.now() + 6 * 24 * 60 * 60 * 1000).toISOString();
      const parsed = parseQuotaSummary({
        groups: [
          {
            displayName: 'Gemini Models',
            buckets: [
              { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0, resetTime },
              { bucketId: 'gemini-5h', window: '5h', disabled: true, remainingFraction: 1 },
            ],
          },
          {
            displayName: 'Claude and GPT models',
            buckets: [
              { bucketId: '3p-weekly', window: 'weekly', remainingFraction: 0, resetTime },
              { bucketId: '3p-5h', window: '5h', disabled: true, remainingFraction: 1 },
            ],
          },
        ],
      });
      assert.equal(parsed.google.weekly.remainingFraction, 0);
      assert.deepEqual(
        parsed.google.fiveHour,
        { remainingFraction: 1, resetTime: null, disabled: true },
        'disabled 5h bucket must render as 100% without a fabricated countdown',
      );
      assert.deepEqual(parsed.claude.fiveHour, { remainingFraction: 1, resetTime: null, disabled: true });
    });

    test('backfills a provider group from model windows once the server stops returning it', () => {
      const now = Date.now();
      const observedAt = now - 1_234;
      const weeklyReset = new Date(now + 3 * 24 * 60 * 60 * 1000).toISOString();
      const models = [
        {
          id: 'gemini-3.5-flash-lite',
          displayName: 'Gemini 3.5 Flash Lite',
          modelProvider: 'MODEL_PROVIDER_GOOGLE',
          remainingFraction: 0,
          windows: { weekly: { remainingFraction: 0, resetTime: weeklyReset, observedAt } },
        },
        {
          id: 'claude-opus-5-5-high',
          displayName: 'Claude Opus 5.5 (High)',
          modelProvider: 'MODEL_PROVIDER_ANTHROPIC',
          remainingFraction: 1,
          windows: { fiveHour: { remainingFraction: 1, resetTime: weeklyReset, observedAt: now } },
        },
      ];
      // 服务端只剩 claude 组，且只有 weekly —— 不得沿用旧缓存里的 google=100%
      const summary = { claude: { weekly: { remainingFraction: 0.5, resetTime: weeklyReset } } };
      const resolved = backfillProviderQuotaFromModels(models, summary, now);

      assert.equal(resolved.google.weekly.remainingFraction, 0, 'google must come from live model window');
      assert.equal(resolved.google.weekly.resetTime, weeklyReset);
      assert.equal(resolved.google.weekly.observedAt, observedAt);
      assert.equal(resolved.google.fiveHour.observedAt, observedAt);
      assert.equal(resolved.claude.weekly.remainingFraction, 0.5, 'authoritative summary wins when present');
    });

    test('backfill skips expired model windows', () => {
      const now = Date.now();
      const models = [{
        id: 'gemini-3.5-flash-lite',
        modelProvider: 'MODEL_PROVIDER_GOOGLE',
        remainingFraction: 0,
        windows: { weekly: { remainingFraction: 0, resetTime: new Date(now - 60_000).toISOString(), observedAt: now } },
      }];
      assert.equal(backfillProviderQuotaFromModels(models, null, now), null);
    });

    test('backfill rejects false-full or expired summaries in favor of real model consumption while preserving disabled and authoritative partial summaries', () => {
      const now = Date.parse('2026-12-08T08:00:00Z');
      const liveWeeklyReset = new Date(now + 5 * 24 * 3600_000).toISOString();
      const slidingFullReset = new Date(now + 7 * 24 * 3600_000).toISOString();
      const liveFiveReset = new Date(now + 4 * 3600_000).toISOString();
      const expiredReset = new Date(now - 60_000).toISOString();

      // 1. False-full summary (1.0) vs real model consumption (0.4811) -> picks 0.4811
      const googleModels = [{
        id: 'gemini-4-neon',
        displayName: 'Gemini 4 Neon (XHigh)',
        modelProvider: 'MODEL_PROVIDER_GOOGLE',
        remainingFraction: 0.4811,
        windows: {
          weekly: { remainingFraction: 0.4811, resetTime: liveWeeklyReset, observedAt: now },
          fiveHour: { remainingFraction: 0.5, resetTime: liveFiveReset, observedAt: now },
        },
      }];
      const falseFullSummary = {
        google: {
          weekly: { remainingFraction: 1, resetTime: slidingFullReset, observedAt: now },
          fiveHour: { remainingFraction: 1, resetTime: null, disabled: true, observedAt: now },
        },
      };
      const resolvedFalseFull = backfillProviderQuotaFromModels(googleModels, falseFullSummary, now);
      assert.equal(resolvedFalseFull.google.weekly.remainingFraction, 0.4811);
      assert.equal(resolvedFalseFull.google.weekly.resetTime, liveWeeklyReset);
      assert.equal(resolvedFalseFull.google.fiveHour.disabled, true, 'disabled 5h summary must stay disabled');
      assert.equal(resolvedFalseFull.google.fiveHour.remainingFraction, 1);

      // 2. Expired summary falls back to live model window (and drops when no live model exists)
      const expiredSummary = {
        google: {
          weekly: { remainingFraction: 0.8, resetTime: expiredReset, observedAt: now - 120_000 },
        },
        claude: {
          weekly: { remainingFraction: 0.7, resetTime: expiredReset, observedAt: now - 120_000 },
        },
      };
      const resolvedExpired = backfillProviderQuotaFromModels(googleModels, expiredSummary, now);
      assert.equal(resolvedExpired.google.weekly.remainingFraction, 0.4811);
      assert.equal(resolvedExpired.claude, undefined, 'expired summary without live models must be dropped');

      // 3. Authoritative non-full summary (0.9906) still beats model (0.9)
      const authoritativeModels = [{
        id: 'gemini-4-neon',
        displayName: 'Gemini 4 Neon (XHigh)',
        modelProvider: 'MODEL_PROVIDER_GOOGLE',
        remainingFraction: 0.9,
        windows: { weekly: { remainingFraction: 0.9, resetTime: liveWeeklyReset, observedAt: now } },
      }];
      const authoritativeSummary = {
        google: { weekly: { remainingFraction: 0.9906, resetTime: liveWeeklyReset, observedAt: now } },
      };
      const resolvedAuth = backfillProviderQuotaFromModels(authoritativeModels, authoritativeSummary, now);
      assert.equal(resolvedAuth.google.weekly.remainingFraction, 0.9906);
    });

    test('backfill drops sibling false-full window from a contradicted summary while keeping genuine full or partial summaries', () => {
      const now = Date.parse('2026-12-08T08:00:00Z');
      const liveFiveReset = new Date(now + 3 * 3600_000).toISOString();
      const slidingFiveReset = new Date(now + 5 * 3600_000).toISOString();
      const slidingWeeklyReset = new Date(now + 7 * 24 * 3600_000).toISOString();

      // 1. Contradicted summary: aicode reports 1.0 for both fiveHour & weekly while live model reports fiveHour=0.33 (no weekly)
      const consumedFiveModels = [{
        id: 'gemini-4-neon',
        displayName: 'Gemini 4 Neon (XHigh)',
        modelProvider: 'MODEL_PROVIDER_GOOGLE',
        remainingFraction: 0.33,
        windows: {
          fiveHour: { remainingFraction: 0.33, resetTime: liveFiveReset, observedAt: now },
        },
      }];
      const staleFullSummary = {
        google: {
          fiveHour: { remainingFraction: 1, resetTime: slidingFiveReset, observedAt: now },
          weekly: { remainingFraction: 1, resetTime: slidingWeeklyReset, observedAt: now },
        },
        claude: {
          fiveHour: { remainingFraction: 1, resetTime: null, observedAt: now },
          weekly: { remainingFraction: 1, resetTime: null, observedAt: now },
        },
      };
      const contradicted = backfillProviderQuotaFromModels(consumedFiveModels, staleFullSummary, now);
      assert.equal(contradicted.google.fiveHour.remainingFraction, 0.33);
      assert.equal(contradicted.google.weekly, undefined, 'sibling false 100% weekly from contradicted summary must be dropped');
      assert.equal(contradicted.claude.fiveHour.remainingFraction, 1, 'unrelated claude provider must stay untouched');
      assert.equal(contradicted.claude.weekly.remainingFraction, 1);

      // 2. Consistent full model (1.0) keeps sibling full weekly from summary
      const fullFiveModels = [{
        id: 'gemini-4-neon',
        displayName: 'Gemini 4 Neon (XHigh)',
        modelProvider: 'MODEL_PROVIDER_GOOGLE',
        remainingFraction: 1,
        windows: {
          fiveHour: { remainingFraction: 1, resetTime: slidingFiveReset, observedAt: now },
        },
      }];
      const consistentFull = backfillProviderQuotaFromModels(fullFiveModels, staleFullSummary, now);
      assert.equal(consistentFull.google.fiveHour.remainingFraction, 1);
      assert.equal(consistentFull.google.weekly.remainingFraction, 1);

      // 3. Partial weekly (< 1) in summary is still kept even if fiveHour was contradicted
      const partialWeeklySummary = {
        google: {
          fiveHour: { remainingFraction: 1, resetTime: slidingFiveReset, observedAt: now },
          weekly: { remainingFraction: 0.72, resetTime: slidingWeeklyReset, observedAt: now },
        },
      };
      const partialWeekly = backfillProviderQuotaFromModels(consumedFiveModels, partialWeeklySummary, now);
      assert.equal(partialWeekly.google.fiveHour.remainingFraction, 0.33);
      assert.equal(partialWeekly.google.weekly.remainingFraction, 0.72);
    });

    test('keeps normalized image quotas independent when deriving conversational provider windows', () => {
      const now = Date.parse('2026-11-19T10:00:00Z');
      const resetTime = '2026-11-22T10:00:00Z';
      const models = normalizeQuotaModels({
        'gemini-3-pro-image': {
          displayName: 'Gemini 3 Pro Image',
          modelProvider: 'MODEL_PROVIDER_GOOGLE',
          quotaInfo: { remainingFraction: 0, resetTime },
        },
      }, ['gemini-3-pro-image'], now);
      assert.equal(backfillProviderQuotaFromModels(models, null, now), null);

      const summary = { google: { weekly: { remainingFraction: 0.75, resetTime, observedAt: now } } };
      const enriched = enrichModelsWithQuotaSummary(models, summary);
      assert.equal(enriched[0].windows.weekly.remainingFraction, 0);
      assert.equal(enriched[0].windows.weekly.resetTime, resetTime);
    });
  });

  describe('extractTierName', () => {
    test('returns paidTier.name when present', () => {
      assert.equal(
        extractTierName({ paidTier: { name: 'Google AI Pro' }, allowedTiers: [{ id: 'free-tier', name: 'Free' }] }),
        'Google AI Pro'
      );
    });

    test('returns first non-free allowedTier name when no paidTier', () => {
      assert.equal(
        extractTierName({ allowedTiers: [{ id: 'free-tier', name: 'Free' }, { id: 'pro-tier', name: 'Pro' }] }),
        'Pro'
      );
    });

    test('falls back to free-tier name when only free-tier exists', () => {
      assert.equal(
        extractTierName({ allowedTiers: [{ id: 'free-tier', name: 'Free' }] }),
        'Free'
      );
    });

    test('returns null for empty allowedTiers', () => {
      assert.equal(extractTierName({ allowedTiers: [] }), null);
    });

    test('returns null when no paidTier and no allowedTiers', () => {
      assert.equal(extractTierName({}), null);
    });

    test('prioritizes paidTier over allowedTiers', () => {
      assert.equal(
        extractTierName({
          paidTier: { name: 'Enterprise' },
          allowedTiers: [{ id: 'pro-tier', name: 'Pro' }],
        }),
        'Enterprise'
      );
    });
  });

  describe('fetchTierFromCloud', () => {
    test('returns tier name from paidTier in response', async () => {
      const originalFetch = globalThis.fetch;
      globalThis.fetch = async (url) => {
        if (String(url).includes('loadCodeAssist')) {
          return { ok: true, json: async () => ({ paidTier: { name: 'Google AI Pro' } }) };
        }
        return { ok: false, status: 500 };
      };
      try {
        const tier = await withEnv({ AGY_HUD_ENDPOINTS: 'https://mock.test' }, () =>
          fetchTierFromCloud('test-token')
        );
        assert.equal(tier, 'Google AI Pro');
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    test('returns null when all endpoints fail', async () => {
      const originalFetch = globalThis.fetch;
      globalThis.fetch = async () => { throw new Error('network down'); };
      try {
        const tier = await withEnv({ AGY_HUD_ENDPOINTS: 'https://mock.test' }, () =>
          fetchTierFromCloud('test-token')
        );
        assert.equal(tier, null);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    test('passes AbortSignal to fetch and handles timeout aborts', async () => {
      const originalFetch = globalThis.fetch;
      let signalPassed = null;
      globalThis.fetch = async (url, options) => {
        signalPassed = options?.signal;
        throw new Error('simulate instant network failure');
      };

      try {
        await withEnv({ AGY_HUD_ENDPOINTS: 'https://mock.test' }, () =>
          fetchTierFromCloud('test-token')
        );
        assert.ok(signalPassed, 'AbortSignal must be passed to fetch');
        assert.equal(typeof signalPassed.aborted, 'boolean');
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    test('returns null when response ok but no tier data', async () => {
      const originalFetch = globalThis.fetch;
      globalThis.fetch = async (url) => {
        if (String(url).includes('loadCodeAssist')) {
          return { ok: true, json: async () => ({}) };
        }
        return { ok: false, status: 500 };
      };
      try {
        const tier = await withEnv({ AGY_HUD_ENDPOINTS: 'https://mock.test' }, () =>
          fetchTierFromCloud('test-token')
        );
        assert.equal(tier, null);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  });

  describe('parseQuotaSummary', () => {
    test('parses standard retrieveUserQuotaSummary response correctly', () => {
      const sample = {
        groups: [
          {
            displayName: 'Gemini Models',
            buckets: [
              { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.94, resetTime: '2026-09-10T08:00:00Z' },
              { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.65, resetTime: '2026-09-03T17:00:00Z' },
            ],
          },
          {
            displayName: 'Claude and GPT models',
            buckets: [
              { bucketId: '3p-weekly', window: 'weekly', remainingFraction: 1.0, resetTime: '2026-09-10T08:00:00Z' },
              { bucketId: '3p-5h', window: '5h', remainingFraction: 0.8, resetTime: '2026-09-03T18:00:00Z' },
            ],
          },
        ],
      };
      const parsed = parseQuotaSummary(sample);
      assert.ok(parsed, 'should parse summary');
      assert.equal(parsed.google.weekly.remainingFraction, 0.94);
      assert.equal(parsed.google.weekly.resetTime, '2026-09-10T08:00:00Z');
      assert.equal(parsed.google.fiveHour.remainingFraction, 0.65);
      assert.equal(parsed.google.fiveHour.resetTime, '2026-09-03T17:00:00Z');

      assert.equal(parsed.claude.weekly.remainingFraction, 1.0);
      assert.equal(parsed.claude.fiveHour.remainingFraction, 0.8);
    });

    test('returns null for empty or invalid data', () => {
      assert.equal(parseQuotaSummary(null), null);
      assert.equal(parseQuotaSummary({}), null);
      assert.equal(parseQuotaSummary({ groups: [] }), null);
      assert.equal(parseQuotaSummary({ groups: [{ displayName: 'Unknown', buckets: [] }] }), null);
    });

    test('preserves explicit and omitted Proto3 zero remainingFraction values', () => {
      const resetTime = '2026-09-10T08:00:00Z';
      const parsed = parseQuotaSummary({
        groups: [{
          displayName: 'Claude and GPT models',
          buckets: [
            { bucketId: '3p-weekly', window: 'weekly', remainingFraction: 0, resetTime },
            { bucketId: '3p-5h', window: '5h', resetTime },
          ],
        }],
      });

      assert.equal(parsed.claude.weekly.remainingFraction, 0);
      assert.equal(parsed.claude.fiveHour.remainingFraction, 0);
    });

    test('selects the most constrained (lowest remainingFraction) bucket when multiple buckets exist for the same window', () => {
      const resetTime = '2026-09-10T08:00:00Z';
      const parsed = parseQuotaSummary({
        groups: [{
          displayName: 'Gemini Models',
          buckets: [
            { bucketId: 'gemini-flash-weekly', window: 'weekly', remainingFraction: 0.95, resetTime },
            { bucketId: 'gemini-pro-weekly', window: 'weekly', remainingFraction: 0.40, resetTime },
            { bucketId: 'gemini-flash-5h', window: '5h', remainingFraction: 0.85, resetTime },
            { bucketId: 'gemini-pro-5h', window: '5h', remainingFraction: 0.20, resetTime },
          ],
        }],
      });

      assert.ok(parsed?.google);
      assert.equal(parsed.google.weekly.remainingFraction, 0.40, 'must pick lower remainingFraction for weekly');
      assert.equal(parsed.google.fiveHour.remainingFraction, 0.20, 'must pick lower remainingFraction for 5h');
    });

    test('parses separate Argon quota without colliding with Google or Claude', () => {
      const resetTime = '2026-10-31T12:00:00Z';
      const parsed = parseQuotaSummary({
        groups: [
          {
            displayName: 'Gemini Models',
            buckets: [
              { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.90, resetTime },
              { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.75, resetTime },
            ],
          },
          {
            displayName: 'Gemini 4 Argon',
            buckets: [
              { bucketId: 'argon-weekly', window: 'weekly', remainingFraction: 0.60, resetTime },
            ],
          },
        ],
      });

      assert.ok(parsed?.google);
      assert.equal(parsed.google.weekly.remainingFraction, 0.75);
      assert.equal(parsed.google.fiveHour.remainingFraction, 0.90);

      assert.ok(parsed?.argon);
      assert.equal(parsed.argon.weekly.remainingFraction, 0.60);
      assert.equal(parsed.argon.fiveHour, undefined);
    });

    test('parses aicode fetchQuotaStatus quotaSummary structure with groupName and refreshWindowLabel', () => {
      const resetTime5h = '2026-04-17T06:58:19Z';
      const resetTimeWeekly = '2026-04-20T05:13:51Z';
      const parsed = parseQuotaSummary({
        buckets: [],
        quotaSummary: {
          groups: [
            {
              groupName: 'Gemini Models',
              buckets: [
                { bucketId: 'gemini-weekly', refreshWindowLabel: 'weekly', remainingFraction: 0.8891867, resetTime: resetTimeWeekly },
                { bucketId: 'gemini-5h', refreshWindowLabel: '5h', remainingFraction: 0.9668667, resetTime: resetTime5h },
              ],
            },
            {
              groupName: 'Claude and GPT models',
              buckets: [
                { bucketId: '3p-weekly', refreshWindowLabel: 'weekly', remainingFraction: 0.99634284, resetTime: resetTimeWeekly },
                { bucketId: '3p-5h', refreshWindowLabel: '5h', remainingFraction: 0.9798667, resetTime: resetTime5h },
              ],
            },
          ],
        },
      });

      assert.ok(parsed?.google);
      assert.equal(parsed.google.weekly.remainingFraction, 0.8891867);
      assert.equal(parsed.google.fiveHour.remainingFraction, 0.9668667);
      assert.ok(parsed?.claude);
      assert.equal(parsed.claude.weekly.remainingFraction, 0.99634284);
      assert.equal(parsed.claude.fiveHour.remainingFraction, 0.9798667);
    });

    test('keeps Gemini group buckets under google when displayName mentions Orchestrator (Argon) and splits mixed gemini/argon buckets cleanly', () => {
      const reset5h = '2026-12-08T13:00:00Z';
      const resetWeekly = '2026-12-14T02:05:00Z';

      // Case 1: GEMINI MODELS group mentioning Orchestrator (Argon) in displayName
      const orchGroupParsed = parseQuotaSummary({
        groups: [
          {
            displayName: 'GEMINI MODELS (Gemini 4 Neon, Orchestrator (Argon))',
            buckets: [
              { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.9737315, resetTime: reset5h },
              { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.4745181, resetTime: resetWeekly },
            ],
          },
        ],
      });
      assert.ok(orchGroupParsed?.google, 'gemini buckets must stay under google');
      assert.equal(orchGroupParsed.google.fiveHour.remainingFraction, 0.9737315);
      assert.equal(orchGroupParsed.google.weekly.remainingFraction, 0.4745181);
      assert.equal(orchGroupParsed.argon, undefined, 'must not fabricate argon group from Orchestrator (Argon)');

      // Case 2: Mixed group containing both gemini-* and *argon* buckets routes each bucket to its own provider
      const mixedParsed = parseQuotaSummary({
        groups: [
          {
            displayName: 'Gemini Models',
            buckets: [
              { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.88, resetTime: reset5h },
              { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.52, resetTime: resetWeekly },
              { bucketId: 'gemini-argon-wtu-weekly', window: 'weekly', remainingFraction: 0.64, resetTime: resetWeekly },
            ],
          },
        ],
      });
      assert.equal(mixedParsed?.google?.fiveHour?.remainingFraction, 0.88);
      assert.equal(mixedParsed?.google?.weekly?.remainingFraction, 0.52);
      assert.equal(mixedParsed?.argon?.weekly?.remainingFraction, 0.64);
      assert.equal(mixedParsed?.argon?.fiveHour, undefined);

      // Case 3: Standalone Gemini 4 Argon group remains backward compatible
      const standaloneArgon = parseQuotaSummary({
        groups: [
          {
            displayName: 'Gemini 4 Argon',
            buckets: [
              { bucketId: 'gemini-argon-wtu-weekly', window: 'weekly', remainingFraction: 0.72, resetTime: resetWeekly },
            ],
          },
        ],
      });
      assert.equal(standaloneArgon?.argon?.weekly?.remainingFraction, 0.72);
      assert.equal(standaloneArgon?.google, undefined);
    });

    test('parses case-insensitive bucketId/window labels, routes orchestrator-argon buckets to google, and guards 3p groups from argon misrouting', () => {
      const reset5h = '2026-12-08T13:00:00Z';
      const resetWeekly = '2026-12-14T02:05:00Z';

      // 1. Uppercase bucketId without explicit window field (including disabled 5h bucket)
      const upperParsed = parseQuotaSummary({
        groups: [
          {
            displayName: 'Gemini Models',
            buckets: [
              { bucketId: 'GEMINI-5H', remainingFraction: 0.91, resetTime: reset5h },
              { bucketId: 'GEMINI-WEEKLY', remainingFraction: 0.44, resetTime: resetWeekly },
            ],
          },
          {
            displayName: 'Claude and GPT',
            buckets: [
              { bucketId: '3P-WEEKLY', remainingFraction: 0, resetTime: resetWeekly },
              { bucketId: '3P-5H', disabled: true, remainingFraction: 1 },
            ],
          },
        ],
      });
      assert.equal(upperParsed?.google?.fiveHour?.remainingFraction, 0.91);
      assert.equal(upperParsed?.google?.weekly?.remainingFraction, 0.44);
      assert.equal(upperParsed?.claude?.weekly?.remainingFraction, 0);
      assert.equal(upperParsed?.claude?.fiveHour?.disabled, true);

      // 2. Lowercase 'gemini-fivehour' without explicit window field
      const lowerFiveHour = parseQuotaSummary({
        groups: [
          {
            displayName: 'Gemini Models',
            buckets: [
              { bucketId: 'gemini-fivehour', remainingFraction: 0.77, resetTime: reset5h },
            ],
          },
        ],
      });
      assert.equal(lowerFiveHour?.google?.fiveHour?.remainingFraction, 0.77);

      // 3. 'orchestrator-argon-weekly' bucket routes to google, not argon
      const orchBucketParsed = parseQuotaSummary({
        groups: [
          {
            displayName: 'Agent Models',
            buckets: [
              { bucketId: 'orchestrator-argon-weekly', window: 'WEEKLY', remainingFraction: 0.63, resetTime: resetWeekly },
            ],
          },
        ],
      });
      assert.equal(orchBucketParsed?.google?.weekly?.remainingFraction, 0.63);
      assert.equal(orchBucketParsed?.argon, undefined);

      // 4. Group containing 3p-* buckets is not misrouted to argon even if displayName mentions argon
      const thirdPartyGroup = parseQuotaSummary({
        groups: [
          {
            displayName: 'Claude & Argon Comparison',
            buckets: [
              { bucketId: '3p-5h', window: '5H', remainingFraction: 0.85, resetTime: reset5h },
              { bucketId: '3p-weekly', window: 'WEEKLY', remainingFraction: 0.55, resetTime: resetWeekly },
            ],
          },
        ],
      });
      assert.equal(thirdPartyGroup?.claude?.fiveHour?.remainingFraction, 0.85);
      assert.equal(thirdPartyGroup?.claude?.weekly?.remainingFraction, 0.55);
      assert.equal(thirdPartyGroup?.argon, undefined);
    });

    test('accepts confirmed full buckets with omitted or epoch resetTime without overwriting constrained buckets and ignores non-full buckets without resetTime', () => {
      const observedAt = Date.parse('2026-12-08T08:00:00Z');
      const liveReset = '2026-12-14T02:05:00Z';

      // 1. Proto3 omits resetTime (or uses Unix epoch) on full buckets (remainingFraction === 1)
      const fullOnly = parseQuotaSummary({
        groups: [
          {
            displayName: 'Claude and GPT models',
            buckets: [
              { bucketId: '3p-weekly', window: 'weekly', remainingFraction: 1 },
              { bucketId: '3p-5h', window: '5h', remainingFraction: 1, resetTime: '1970-01-01T00:00:00Z' },
            ],
          },
        ],
      }, observedAt);
      assert.deepEqual(fullOnly, {
        claude: {
          weekly: { remainingFraction: 1, resetTime: null, observedAt },
          fiveHour: { remainingFraction: 1, resetTime: null, observedAt },
        },
      });

      // 2. Confirmed full bucket must not overwrite an existing < 1 bucket in the same group (either order)
      const constrainedFirst = parseQuotaSummary({
        groups: [
          {
            displayName: 'Gemini Models',
            buckets: [
              { bucketId: 'gemini-pro-weekly', window: 'weekly', remainingFraction: 0.48, resetTime: liveReset },
              { bucketId: 'gemini-flash-weekly', window: 'weekly', remainingFraction: 1 },
              { bucketId: 'gemini-flash-5h', window: '5h', remainingFraction: 1 },
              { bucketId: 'gemini-pro-5h', window: '5h', remainingFraction: 0.62, resetTime: liveReset },
            ],
          },
        ],
      }, observedAt);
      assert.equal(constrainedFirst?.google?.weekly?.remainingFraction, 0.48);
      assert.equal(constrainedFirst?.google?.weekly?.resetTime, liveReset);
      assert.equal(constrainedFirst?.google?.fiveHour?.remainingFraction, 0.62);
      assert.equal(constrainedFirst?.google?.fiveHour?.resetTime, liveReset);

      // 3. Non-full buckets lacking a valid resetTime remain ignored
      const missingResetNonFull = parseQuotaSummary({
        groups: [
          {
            displayName: 'Claude and GPT models',
            buckets: [
              { bucketId: '3p-weekly', window: 'weekly', remainingFraction: 0.5 },
              { bucketId: '3p-5h', window: '5h' },
            ],
          },
        ],
      }, observedAt);
      assert.equal(missingResetNonFull, null);
    });
  });

  describe('enrichModelsWithQuotaSummary', () => {
    test('enriches models with provider weekly and 5h windows including Argon', () => {
      const models = [
        { id: 'gemini-3.8-flash-tiered', modelProvider: 'MODEL_PROVIDER_GOOGLE', windows: {} },
        { id: 'gemini-4-argon', displayName: 'Gemini 4 Argon (Medium)', modelProvider: 'MODEL_PROVIDER_GOOGLE', windows: {} },
        { id: 'claude-sonnet-4-6', modelProvider: 'MODEL_PROVIDER_ANTHROPIC', windows: {} },
        { id: 'other-model', modelProvider: 'MODEL_PROVIDER_OTHER', windows: {} },
      ];
      const summary = {
        google: {
          weekly: { remainingFraction: 0.92, resetTime: '2026-09-10T00:00:00Z' },
          fiveHour: { remainingFraction: 0.55, resetTime: '2026-09-03T17:00:00Z' },
        },
        claude: {
          weekly: { remainingFraction: 1.0, resetTime: '2026-09-10T00:00:00Z' },
        },
        argon: {
          weekly: { remainingFraction: 0.65, resetTime: '2026-10-31T00:00:00Z' },
        },
      };
      const enriched = enrichModelsWithQuotaSummary(models, summary);
      assert.equal(enriched[0].windows.weekly.remainingFraction, 0.92);
      assert.equal(enriched[0].windows.fiveHour.remainingFraction, 0.55);

      assert.equal(enriched[1].windows.weekly.remainingFraction, 0.65);
      assert.equal(enriched[1].windows.fiveHour, undefined, 'argon should not inherit google 5h quota');

      assert.equal(enriched[2].windows.weekly.remainingFraction, 1.0);
      assert.equal(enriched[2].windows.fiveHour, undefined);

      assert.deepEqual(enriched[3].windows, {});
    });

    test('returns original models when summary is null', () => {
      const models = [{ id: 'm1' }];
      assert.equal(enrichModelsWithQuotaSummary(models, null), models);
    });
  });
});
