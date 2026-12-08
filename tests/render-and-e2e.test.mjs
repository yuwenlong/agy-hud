import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { mergeConfig } from '../src/config.ts';
import { renderPlain } from '../src/render/index.ts';
import { stripAnsi, textWidth, truncateTextToWidth, visibleWidth, wrapToWidth } from '../src/render/ansi.ts';
import { formatAgo, formatResetTime, wallClock } from '../src/render/time.ts';
import { isLimitReached } from '../src/types.ts';
import { extraCmdLabel } from '../src/extra-cmd.ts';
import { humanizeModelId } from '../src/stdin.ts';
import { renderStdin } from '../src/main.ts';
import { computeNextRefreshDelay, createRenderWorker, stripAnsiAndNbsp, terminalFilter } from '../hud.mjs';
import * as collector from '../collector.mjs';

const projectRoot = fileURLToPath(new URL('..', import.meta.url));
const NOW = Date.parse('2026-11-18T10:00:00Z');

function baseCtx(overrides = {}) {
  return {
    stdin: {
      model: { id: 'gemini-3-pro', display_name: 'Gemini 3 Pro (High)' },
      cwd: '/work/my-repo',
      workspace: { current_dir: '/work/my-repo', project_dir: '/work' },
      context_window: {
        context_window_size: 200_000,
        used_percentage: 35,
        current_usage: { input_tokens: 50_000, output_tokens: 4_000, cache_read_input_tokens: 40_000, cache_creation_input_tokens: 5_000 },
      },
      cost: { total_cost_usd: 0.42, total_duration_ms: 185_000 },
    },
    transcript: {
      steps: 7,
      tools: [
        { id: '1', name: 'Read', target: '/work/my-repo/src/main.ts', status: 'running', startTime: new Date(NOW - 2000) },
        { id: '2', name: 'Edit', status: 'completed', startTime: new Date(NOW - 10_000), endTime: new Date(NOW - 8000) },
      ],
      skills: ['brainstorming'],
      mcpServers: ['codegraph'],
      mcpErrors: ['tavily'],
      agents: [{ id: 'a1', type: 'reviewer', effort: 'high', description: 'check diff', status: 'running', startTime: new Date(NOW - 12_000) }],
      todos: [{ content: 'Finish tests', status: 'in_progress' }],
      sessionStart: new Date(NOW - 300_000),
      lastAssistantResponseAt: new Date(NOW - 15_000),
      sessionTokens: { inputTokens: 12_000, outputTokens: 3_000, cacheCreationTokens: 0, cacheReadTokens: 15_000 },
    },
    claudeMdCount: 1,
    memoryLabelName: 'AGENTS.md',
    rulesCount: 2,
    mcpCount: 2,
    hooksCount: 1,
    agentsCount: 2,
    costTotals: { todayUsd: 2.5, weekUsd: 12.75 },
    outputSpeed: 54.2,
    gitStatus: { branch: 'main', isDirty: true, ahead: 1, behind: 0 },
    usageData: {
      fiveHour: 20,
      sevenDay: 45,
      fiveHourResetAt: new Date(NOW + 90 * 60_000),
      sevenDayResetAt: new Date(NOW + 4 * 86400_000),
    },
    agyQuota: {
      models: [
        {
          id: 'gemini-3-pro',
          displayName: 'Gemini 3 Pro (High)',
          remainingFraction: 0.8,
          resetTime: new Date(NOW + 90 * 60_000).toISOString(),
          modelProvider: 'MODEL_PROVIDER_GOOGLE',
          windows: {
            fiveHour: { remainingFraction: 0.8, resetTime: new Date(NOW + 90 * 60_000).toISOString() },
            weekly: { remainingFraction: 0.55, resetTime: new Date(NOW + 4 * 86400_000).toISOString() },
          },
        },
        {
          id: 'gemini-3-image',
          displayName: 'Gemini 3 Image',
          remainingFraction: 0.9,
          resetTime: new Date(NOW + 180 * 60_000).toISOString(),
          modelProvider: 'MODEL_PROVIDER_GOOGLE',
        },
      ],
      providerQuota: {
        google: {
          fiveHour: { remainingFraction: 0.8, resetTime: new Date(NOW + 90 * 60_000).toISOString() },
          weekly: { remainingFraction: 0.55, resetTime: new Date(NOW + 4 * 86400_000).toISOString() },
        },
        claude: {
          fiveHour: { remainingFraction: 0.95, resetTime: new Date(NOW + 60 * 60_000).toISOString() },
          weekly: { remainingFraction: 0.7, resetTime: new Date(NOW + 5 * 86400_000).toISOString() },
        },
      },
      unavailableReason: null,
      tierName: 'Google AI Pro',
      accountEmail: 'dev@example.com',
      updateInfo: { updateAvailable: true, latestVersion: '0.5.0' },
    },
    memoryUsage: { totalBytes: 16 * 1024 ** 3, usedBytes: 8 * 1024 ** 3, freeBytes: 8 * 1024 ** 3, usedPercent: 50 },
    authInfo: { method: 'Claude Max', user: 'devuser', email: 'dev@example.com' },
    config: mergeConfig({}),
    extraLabel: extraCmdLabel('build ok'),
    unicodeSupported: true,
    ...overrides,
  };
}

describe('render / expanded, compact, i18n, colors, quota styles, wrapping', () => {
  test('default full configuration renders rich telemetry while minimal preset stays 2 lines', () => {
    const minimal = stripAnsi(renderPlain(baseCtx({
      agyQuota: { ...baseCtx().agyQuota, updateInfo: null },
      config: mergeConfig({
        language: 'en',
        gitStatus: { enabled: true, showDirty: true, showAheadBehind: false, showFileStats: false },
        display: {
          showTools: false, showSkills: false, showMcp: false, showAgents: false, showTodos: false,
          showConfigCounts: false, showCost: false, showDuration: false, showSpeed: false,
          showMemoryUsage: false, showPromptCache: false, showSessionTokens: false, showCompactions: false,
          showEffortLevel: false, showClaudeCodeVersion: false, showOutputStyle: false,
          quotaStyle: 'minimal', usageValue: 'percent', usageDecimals: false, usageCompact: false,
          sevenDayThreshold: 80,
        },
      }),
    }), 140, NOW));
    const lines = minimal.split('\n');
    assert.equal(lines.length, 2);
    assert.match(lines[0], /^\[Gemini 3 Pro \(High\)\] │ my-repo git:\(main\*\) │ build ok$/);
    assert.match(lines[1], /^Context .* 35% │ Usage .* 20% \(resets in 1h 30m\)$/);

    const rich = stripAnsi(renderPlain(baseCtx({ agyQuota: { ...baseCtx().agyQuota, updateInfo: null } }), 160, NOW));
    assert.match(rich, /\[Gemini 3 Pro \(High\)\]/);
    assert.match(rich, /Google 5h\s+█████░\s+80\.00%/);
    assert.match(rich, /Google week\s+███░░░\s+55\.00%/);
    assert.match(rich, /Claude 5h\s+██████\s+95\.00%/);
    assert.match(rich, /Tokens 30k \(in: 12k, out: 3k, cache: 15k\)/);
    assert.match(rich, /Skills \(1\): brainstorming/);
    assert.match(rich, /MCPs \(2\): codegraph, ✗ tavily/);
    assert.match(rich, /reviewer:high/);
  });

  test('renders Gemini 4 Argon multi-provider remaining table by default and labels Argon 7d in minimal mode', () => {
    const argonStdin = {
      ...baseCtx().stdin,
      model: { id: 'gemini-4-argon-medium', display_name: 'Gemini 4 Argon (Medium)' },
      quota: {
        'gemini-5h': { remaining_fraction: 1, reset_time: new Date(NOW + 5 * 3600_000).toISOString() },
        'gemini-weekly': { remaining_fraction: 0.6063206, reset_time: new Date(NOW + 156 * 3600_000).toISOString() },
        '3p-5h': { remaining_fraction: 0.99999, reset_time: new Date(NOW + 5 * 3600_000).toISOString() },
        '3p-weekly': { remaining_fraction: 0.57, reset_time: new Date(NOW + 6 * 86400_000).toISOString() },
        'gemini-argon-wtu-weekly': { remaining_fraction: 1, reset_time: new Date(NOW + 7 * 86400_000).toISOString() },
      },
    };
    const argonProbe = {
      models: [],
      providerQuota: {
        google: {
          fiveHour: { remainingFraction: 1, resetTime: argonStdin.quota['gemini-5h'].reset_time },
          weekly: { remainingFraction: 0.6063206, resetTime: argonStdin.quota['gemini-weekly'].reset_time },
        },
        claude: {
          fiveHour: { remainingFraction: 0.99999, resetTime: argonStdin.quota['3p-5h'].reset_time },
          weekly: { remainingFraction: 0.57, resetTime: argonStdin.quota['3p-weekly'].reset_time },
        },
        argon: {
          weekly: { remainingFraction: 1, resetTime: argonStdin.quota['gemini-argon-wtu-weekly'].reset_time },
        },
      },
      unavailableReason: null,
      tierName: 'Google AI Pro',
      accountEmail: null,
      updateInfo: null,
    };
    const argonUsage = {
      fiveHour: null,
      sevenDay: 0,
      fiveHourResetAt: null,
      sevenDayResetAt: new Date(NOW + 7 * 86400_000),
      sevenDayLabel: 'Argon 7d',
      fiveHourRemainingExact: null,
      sevenDayRemainingExact: 100,
    };

    const tableOut = stripAnsi(renderPlain(baseCtx({
      stdin: argonStdin,
      agyQuota: argonProbe,
      usageData: argonUsage,
    }), 140, NOW));
    assert.doesNotMatch(tableOut, /Context .* │ .* 7d:/);
    assert.match(tableOut, /Google 5h\s+██████\s+100\.00%/);
    assert.match(tableOut, /Google week\s+████░░\s+60\.63%/);
    // Rounding can display 100.00% before the raw fraction is full, so the active countdown stays visible.
    assert.match(tableOut, /Claude 5h\s+██████\s+100\.00%\s+~5h/);
    assert.match(tableOut, /Claude week\s+███░░░\s+57\.00%/);
    // 满额窗口服务端的 resetTime 只是 now+窗口长度（滑动值），不展示倒计时以免各机器不一致
    assert.match(tableOut, /Argon week\s+██████\s+100\.00%\s*$/m);

    const minimalArgon = stripAnsi(renderPlain(baseCtx({
      stdin: argonStdin,
      agyQuota: argonProbe,
      usageData: argonUsage,
      config: mergeConfig({ display: { quotaStyle: 'minimal' } }),
    }), 140, NOW));
    assert.match(minimalArgon, /Argon 7d: 100\.00%$/m);
  });

  test('supports zh-Hans, zh-Hant, compact layout, and Antigravity table/models/compact quota styles', () => {
    const zhHans = stripAnsi(renderPlain(baseCtx({ config: mergeConfig({ language: 'zh-Hans', lineLayout: 'compact', display: { showCost: true, showSpeed: true } }) }), 200, NOW));
    assert.match(zhHans, /35%/);
    assert.match(zhHans, /\$0\.42/);

    const zhHant = stripAnsi(renderPlain(baseCtx({ config: mergeConfig({ language: 'zh-Hant', display: { quotaStyle: 'minimal', usageCompact: false } }) }), 140, NOW));
    assert.match(zhHant, /上下文/);
    assert.match(zhHant, /用量/);

    const table = stripAnsi(renderPlain(baseCtx({
      config: mergeConfig({ display: { quotaStyle: 'table', showImageQuota: true, showTier: true, showSessionSteps: true, showUpdateNotice: true } }),
    }), 140, NOW));
    assert.match(table, /Google AI Pro/);
    assert.match(table, /⚡7/);
    assert.match(table, /⟳ v0\.5\.0/);
    assert.match(table, /Google 5h/);
    assert.match(table, /Claude week/);
    assert.match(table, /Image Quota:/);

    const models = stripAnsi(renderPlain(baseCtx({ config: mergeConfig({ display: { quotaStyle: 'models' } }) }), 140, NOW));
    assert.match(models, /Gemini 3 Pro\(Hi…/);

    const wideModels = stripAnsi(renderPlain(baseCtx({ config: mergeConfig({ display: { quotaStyle: 'models', columnWidth: 42 } }) }), 140, NOW));
    assert.match(wideModels, /Gemini 3 Pro\(High\)/);

    const compactBars = stripAnsi(renderPlain(baseCtx({ config: mergeConfig({ display: { quotaStyle: 'compact' } }) }), 140, NOW));
    assert.match(compactBars, /Google:/);

    // Expired model quota window recovers to 100.00% instead of falling back to expired top-level 0%
    const expiredPast = new Date(NOW - 10_000).toISOString();
    const expiredModelsOut = stripAnsi(renderPlain(baseCtx({
      config: mergeConfig({ display: { quotaStyle: 'models' } }),
      agyQuota: {
        ...baseCtx().agyQuota,
        models: [
          {
            id: 'gemini-3-pro',
            displayName: 'Gemini 3 Pro (High)',
            remainingFraction: 0,
            resetTime: expiredPast,
            modelProvider: 'MODEL_PROVIDER_GOOGLE',
            windows: {
              fiveHour: { remainingFraction: 0, resetTime: expiredPast },
            },
          },
        ],
      },
    }), 140, NOW));
    assert.match(expiredModelsOut, /Gemini 3 Pro\(Hi…\s+██████\s+100\.00%/);

    // imageQuotaLine renders dynamic countdown while active and clears Exhausted once resetTime <= f.now
    const activeExhaustedOut = stripAnsi(renderPlain(baseCtx({
      config: mergeConfig({ language: 'en', display: { showImageQuota: true } }),
      transcript: {
        ...baseCtx().transcript,
        imageExhausted: { exhausted: true, resetTime: new Date(NOW + 4 * 60_000).toISOString() },
      },
    }), 140, NOW));
    assert.match(activeExhaustedOut, /Image Quota: Image Quota Exhausted \(4m 0s\)/);

    const expiredExhaustedOut = stripAnsi(renderPlain(baseCtx({
      config: mergeConfig({ language: 'en', display: { showImageQuota: true } }),
      transcript: {
        ...baseCtx().transcript,
        imageExhausted: { exhausted: true, resetTime: expiredPast },
      },
    }), 140, NOW));
    assert.doesNotMatch(expiredExhaustedOut, /Exhausted/);
    assert.match(expiredExhaustedOut, /Image Quota: Gemini 3 Image .* 90%/);
  });

  test('renders custom colors (256-color & #hex), activity lines, rightAlign, and wraps wide lines cleanly', () => {
    const colored = renderPlain(baseCtx({
      config: mergeConfig({
        colors: { model: '#ff8800', project: 141 },
        elementOrder: ['project', 'context', 'usage', 'cost', 'tools', 'skills', 'mcp', 'agents', 'todos', 'memory', 'sessionTokens', 'environment', 'sessionTime'],
        display: {
          mergeGroups: [['context', 'cost']],
          rightAlign: ['cost'],
          showTools: true,
          showSkills: true,
          showMcp: true,
          showAgents: true,
          showAgentEffort: true,
          showTodos: true,
          showCost: true,
          showMemoryUsage: true,
          showSessionTokens: true,
          showConfigCounts: true,
          showSessionStartDate: true,
          showLastResponseAt: true,
          showCacheHitRate: true,
          showPromptCache: true,
        },
      }),
    }), 120, NOW);
    assert.ok(colored.includes('\x1b[38;2;255;136;0m'));
    assert.ok(colored.includes('\x1b[38;5;141m'));
    const plain = stripAnsi(colored);
    assert.match(plain, /Read/);
    assert.match(plain, /Skills \(1\): brainstorming/);
    assert.match(plain, /MCPs \(2\): codegraph/);
    assert.match(plain, /reviewer:high/);
    assert.match(plain, /Finish tests/);
    assert.match(plain, /Approx RAM/);
    assert.match(plain, /1 AGENTS\.md/);
    assert.match(plain, /2 agents/);

    const completedAgent = stripAnsi(renderPlain(baseCtx({
      config: mergeConfig({ language: 'zh-Hans', display: { showAgentEffort: true } }),
      memoryLabelName: 'GEMINI.md',
      claudeMdCount: 2,
      transcript: {
        ...baseCtx().transcript,
        agents: [
          {
            id: 'a2',
            type: 'worker',
            model: 'gemini-4-hydrogen',
            effort: 'high',
            description: '清查配置',
            status: 'completed',
            startTime: new Date(NOW - 34_000),
            endTime: new Date(NOW),
          },
        ],
      },
    }), 160, NOW));
    assert.match(completedAgent, /2 GEMINI\.md/);
    assert.match(completedAgent, /2 Agents/);
    assert.doesNotMatch(completedAgent, /✓ worker|清查配置/);

    const mixedAgents = stripAnsi(renderPlain(baseCtx({
      config: mergeConfig({ language: 'zh-Hans', display: { showAgentEffort: true } }),
      transcript: {
        ...baseCtx().transcript,
        agents: [
          {
            id: 'a2-done',
            type: 'worker',
            model: 'gemini-4-hydrogen',
            effort: 'high',
            description: '清查配置',
            status: 'completed',
            startTime: new Date(NOW - 34_000),
            endTime: new Date(NOW),
          },
          {
            id: 'a2-live',
            type: 'coder',
            model: 'gemini-4-hydrogen',
            effort: 'high',
            description: '修复逻辑',
            status: 'running',
            startTime: new Date(NOW - 12_000),
          },
        ],
      },
    }), 160, NOW));
    assert.match(mixedAgents, /◐ coder \[Gemini 4 Hydrogen:high\] \(修复逻辑\) 12s/);
    assert.doesNotMatch(mixedAgents, /✓ worker|清查配置/);

    const inheritAgent = stripAnsi(renderPlain(baseCtx({
      config: mergeConfig({ language: 'zh-Hans', display: { showAgentEffort: true } }),
      transcript: {
        ...baseCtx().transcript,
        agents: [
          {
            id: 'a3',
            type: 'research',
            model: 'inherit',
            description: '保留继承',
            status: 'running',
            startTime: new Date(NOW - 5_000),
          },
        ],
      },
    }), 160, NOW));
    assert.match(inheritAgent, /◐ research \(保留继承\) 5s/);
    assert.doesNotMatch(inheritAgent, /\[inherit\]/);

    const wrapped = wrapToWidth('AAAA │ BBBB │ CCCC │ DDDD', 14);
    assert.ok(wrapped.length >= 2);
    assert.ok(wrapped.every((row) => visibleWidth(row) <= 14));
  });

  test('renders each running subagent on its own line in expanded and compact layouts', () => {
    const agents = [
      { id: 'b1', type: 'scout', description: 'scan repo', status: 'running', startTime: new Date(NOW - 419_000) },
      { id: 'b2', type: 'scout', description: 'scan docs', status: 'running', startTime: new Date(NOW - 419_000) },
      { id: 'b3', type: 'reviewer', description: 'check diff', status: 'running', startTime: new Date(NOW - 12_000) },
    ];
    for (const lineLayout of ['expanded', 'compact']) {
      const plain = stripAnsi(renderPlain(baseCtx({
        config: mergeConfig({ lineLayout, display: { showAgents: true } }),
        transcript: { ...baseCtx().transcript, agents },
      }), 160, NOW));
      const rows = plain.split('\n');
      const agentRows = rows.filter((row) => /◐ (scout|reviewer)/.test(row));
      assert.equal(agentRows.length, agents.length, `${lineLayout}: expected one row per subagent in ${plain}`);
      assert.equal(rows.filter((row) => row.includes('scout')).length, 2);
      assert.equal(rows.filter((row) => row.includes('reviewer')).length, 1);
      for (const row of rows) assert.ok(!row.includes('│ ◐'), `${lineLayout}: subagents must not share a row: ${row}`);
    }

    const manyRunning = Array.from({ length: 6 }, (_, i) => ({
      id: `o${i}`, type: 'coder', description: `task ${i}`, status: 'running', startTime: new Date(NOW - 5_000),
    }));
    for (const lineLayout of ['expanded', 'compact']) {
      const rendered = stripAnsi(renderPlain(baseCtx({
        config: mergeConfig({ lineLayout, display: { showAgents: true } }),
        transcript: { ...baseCtx().transcript, agents: manyRunning },
      }), 160, NOW));
      const rows = rendered.split('\n');
      const coderRows = rows.filter((row) => row.includes('◐ coder'));
      assert.equal(coderRows.length, manyRunning.length, `${lineLayout}: expected all ${manyRunning.length} running coder rows`);
      for (let i = 0; i < manyRunning.length; i += 1) {
        assert.equal(coderRows[i], `◐ coder (task ${i}) 5s`, `${lineLayout}: missing or misordered running coder row ${i}`);
        assert.ok(!coderRows[i].includes('│'), `${lineLayout}: running subagent row must not contain separator: ${coderRows[i]}`);
      }
      assert.doesNotMatch(rendered, /\+\d+\s+running/, `${lineLayout}: must not render any +N running truncation line`);
    }
  });

  test('hides completed subagents and keeps running subagents and project out of mergeGroups', () => {
    const completed = [
      { id: 'c1', type: 'scout', description: 'old scan', status: 'completed', startTime: new Date(NOW - 30_000), endTime: new Date(NOW - 20_000) },
      { id: 'c2', type: 'coder', description: 'write fix', status: 'completed', startTime: new Date(NOW - 18_000), endTime: new Date(NOW - 10_000) },
      { id: 'c3', type: 'reviewer', description: 'audit fix', status: 'completed', startTime: new Date(NOW - 9_000), endTime: new Date(NOW - 1_000) },
    ];
    for (const lineLayout of ['expanded', 'compact']) {
      const plain = stripAnsi(renderPlain(baseCtx({
        config: mergeConfig({ lineLayout, display: { showAgents: true } }),
        transcript: { ...baseCtx().transcript, agents: completed },
      }), 160, NOW));
      const rows = plain.split('\n');
      const agentRows = rows.filter((row) => /^[✓◐] (scout|coder|reviewer)\b/.test(row));
      assert.equal(agentRows.length, 0, `${lineLayout}: completed subagents must produce 0 agent rows in ${plain}`);
      assert.doesNotMatch(plain, /\b(scout|coder|reviewer)\b|old scan|write fix|audit fix/);
    }

    const agents = [
      { id: 'm0', type: 'worker', description: 'finished setup', status: 'completed', startTime: new Date(NOW - 30_000), endTime: new Date(NOW - 20_000) },
      { id: 'm1', type: 'scout', description: 'scan repo', status: 'running', startTime: new Date(NOW - 10_000) },
      { id: 'm2', type: 'scout', description: 'scan docs', status: 'running', startTime: new Date(NOW - 8_000) },
      { id: 'm3', type: 'coder', description: 'write fix', status: 'completed', startTime: new Date(NOW - 15_000), endTime: new Date(NOW - 6_000) },
      { id: 'm4', type: 'reviewer', description: 'check diff', status: 'running', startTime: new Date(NOW - 5_000) },
      { id: 'm5', type: 'planner', description: 'plan next', status: 'running', startTime: new Date(NOW - 3_000) },
    ];
    const runningCount = agents.filter((a) => a.status === 'running').length;
    const mergedCfg = mergeConfig({
      display: { showAgents: true, mergeGroups: [['agents', 'todos'], ['tools', 'agents']] },
    });
    assert.deepEqual(mergedCfg.display.mergeGroups, [['context', 'usage']]);

    const rawFrameCfg = mergeConfig({ display: { showAgents: true } });
    rawFrameCfg.display.mergeGroups = [['agents', 'todos'], ['tools', 'agents']];

    for (const [labelName, cfg] of [['normalized', mergedCfg], ['unnormalized-frame', rawFrameCfg]]) {
      const plain = stripAnsi(renderPlain(baseCtx({
        config: cfg,
        transcript: { ...baseCtx().transcript, agents },
      }), 160, NOW));
      const rows = plain.split('\n');
      const agentRows = rows.filter((row) => /^◐ (scout|reviewer|planner)\b/.test(row));
      assert.equal(agentRows.length, runningCount, `${labelName}: expected one row per running subagent in ${plain}`);
      assert.doesNotMatch(plain, /✓\s*(?:worker|coder|scout|reviewer|planner)|worker|finished setup|coder|write fix|\+\d+\s+running/);
      for (const row of agentRows) {
        assert.ok(!row.includes('│'), `${labelName}: subagent row must not contain separator: ${row}`);
        assert.ok(
          !row.includes('Finish tests') && !row.includes('Read') && !row.includes('Edit'),
          `${labelName}: subagent row must not merge with tools or todos: ${row}`,
        );
      }
      const toolsRow = rows.find((row) => row.includes('Read') && row.includes('Edit'));
      const todosRow = rows.find((row) => row.includes('Finish tests'));
      assert.ok(toolsRow, `${labelName}: expected tools row`);
      assert.ok(todosRow, `${labelName}: expected todos row`);
      assert.notEqual(toolsRow, todosRow, `${labelName}: tools and todos should remain separate`);
      assert.ok(!/\b(worker|scout|coder|reviewer|planner)\b/.test(toolsRow), `${labelName}: tools row must not include subagents`);
      assert.ok(!/\b(worker|scout|coder|reviewer|planner)\b/.test(todosRow), `${labelName}: todos row must not include subagents`);
    }

    const mixedGroupCfg = mergeConfig({
      display: { showAgents: true, mergeGroups: [['agents', 'tools', 'todos']] },
    });
    assert.deepEqual(mixedGroupCfg.display.mergeGroups, [['tools', 'todos']]);
    const mixedRawCfg = mergeConfig({ display: { showAgents: true } });
    mixedRawCfg.display.mergeGroups = [['agents', 'tools', 'todos']];
    for (const [labelName, cfg] of [['mixed-normalized', mixedGroupCfg], ['mixed-unnormalized', mixedRawCfg]]) {
      const plain = stripAnsi(renderPlain(baseCtx({
        config: cfg,
        transcript: { ...baseCtx().transcript, agents },
      }), 160, NOW));
      const rows = plain.split('\n');
      const agentRows = rows.filter((row) => /^◐ (scout|reviewer|planner)\b/.test(row));
      assert.equal(agentRows.length, runningCount, `${labelName}: expected each running subagent on its own row`);
      assert.doesNotMatch(plain, /✓\s*(?:worker|coder|scout|reviewer|planner)|worker|finished setup|coder|write fix|\+\d+\s+running/);
      for (const row of agentRows) {
        assert.ok(!row.includes('│'), `${labelName}: subagent row must not contain separator: ${row}`);
      }
      assert.ok(
        rows.some((row) => row.includes('Read') && row.includes('Finish tests') && !/\b(worker|scout|coder|reviewer|planner)\b/.test(row)),
        `${labelName}: mergeable members tools and todos should still merge without agents`,
      );
    }

    const projectGroupCfg = mergeConfig({
      language: 'en',
      display: { quotaStyle: 'minimal', mergeGroups: [['project', 'context', 'usage']] },
    });
    assert.deepEqual(projectGroupCfg.display.mergeGroups, [['context', 'usage']]);
    const projectRawCfg = mergeConfig({ language: 'en', display: { quotaStyle: 'minimal' } });
    projectRawCfg.display.mergeGroups = [['project', 'context', 'usage']];
    for (const [labelName, cfg] of [['project-normalized', projectGroupCfg], ['project-unnormalized', projectRawCfg]]) {
      const rows = stripAnsi(renderPlain(baseCtx({ config: cfg }), 160, NOW)).split('\n');
      const projectRow = rows.find((row) => row.includes('[Gemini 3 Pro (High)]'));
      const contextRow = rows.find((row) => row.includes('Context'));
      assert.ok(projectRow && !projectRow.includes('Context'), `${labelName}: project row must not merge with context`);
      assert.ok(contextRow && contextRow.includes('5h:') && !contextRow.includes('Gemini 3 Pro'), `${labelName}: context and usage should merge without project`);
    }
  });

  test('CLI entrypoint handles piped stdin, empty stdin, baseline env, and /hud subcommands cleanly', () => {
    const payload = JSON.stringify({
      model: { id: 'gemini-3-pro', display_name: 'Gemini 3 Pro' },
      cwd: projectRoot,
      context_window: { context_window_size: 200_000, used_percentage: 12 },
    });
    const res = spawnSync(process.execPath, ['hud.mjs'], {
      cwd: projectRoot,
      input: `${payload}\n`,
      encoding: 'utf8',
    });
    assert.equal(res.status, 0, res.stderr);
    const plain = stripAnsi(res.stdout).replace(/\u00A0/g, ' ');
    assert.match(plain, /\[Gemini 3 Pro\]/);
    assert.match(plain, /12%/);

    const empty = spawnSync(process.execPath, ['hud.mjs'], { cwd: projectRoot, input: '', encoding: 'utf8' });
    assert.equal(empty.status, 0);
    assert.equal(empty.stdout, '');

    const baseline = spawnSync(process.execPath, ['hud.mjs'], {
      cwd: projectRoot,
      input: '',
      env: { ...process.env, AGY_HUD_BASELINE_ON_EMPTY: '1' },
      encoding: 'utf8',
    });
    assert.equal(baseline.status, 0);
    assert.match(stripAnsi(baseline.stdout), /0%/);

    const pkgVer = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8')).version;
    const doc = spawnSync(process.execPath, ['hud.mjs', 'doctor'], { cwd: projectRoot, encoding: 'utf8' });
    assert.equal(doc.status, 0);
    assert.equal(JSON.parse(doc.stdout).plugin.version, pkgVer);

    // End-to-end runCage execution with isolated fake HOME containing config/agents + brain subagent transcript
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-sub-e2e-'));
    try {
      const agyCli = path.join(fakeHome, '.gemini', 'antigravity-cli');
      const agentsDir = path.join(fakeHome, '.gemini', 'config', 'agents');
      fs.mkdirSync(path.join(agentsDir, 'worker'), { recursive: true });
      fs.writeFileSync(path.join(agentsDir, 'worker', 'agent.md'), '# worker');
      const mainConv = 'conv-main-12345678';
      const subConv = 'conv-sub-87654321';
      fs.mkdirSync(path.join(agyCli, 'brain', mainConv, '.system_generated', 'logs'), { recursive: true });
      fs.mkdirSync(path.join(agyCli, 'brain', subConv, '.system_generated', 'logs'), { recursive: true });
      fs.writeFileSync(path.join(fakeHome, '.gemini', 'GEMINI.md'), '# g');
      fs.writeFileSync(
        path.join(agyCli, 'brain', subConv, '.system_generated', 'logs', 'transcript.jsonl'),
        `${JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini-4-hydrogen-tiered-high' })}\n`,
      );
      const mainTranscript = path.join(agyCli, 'brain', mainConv, '.system_generated', 'logs', 'transcript.jsonl');
      fs.writeFileSync(
        mainTranscript,
        [
          JSON.stringify({
            type: 'PLANNER_RESPONSE',
            created_at: '2026-11-18T10:00:00Z',
            tool_calls: [{ name: 'invoke_subagent', args: { TypeName: '"worker"', Role: '"Scan"', Model: '"inherit"' } }],
          }),
          JSON.stringify({
            type: 'GENERIC',
            created_at: '2026-11-18T10:00:01Z',
            content: `Created the following subagent:\n{\n  "conversationId": "${subConv}"\n}`,
          }),
        ].join('\n') + '\n',
      );
      const subPayload = JSON.stringify({
        model: { id: 'gemini-4-hydrogen-xhigh', display_name: 'Gemini 4 Hydrogen (XHigh)' },
        cwd: projectRoot,
        conversation_id: mainConv,
        context_window: { context_window_size: 200_000, used_percentage: 20 },
      });
      const subEnv = { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome, AGY_HUD_DATA_DIR: agyCli, LANG: 'zh_CN.UTF-8', AGY_HUD_FORCE_UNICODE: '1' };
      delete subEnv.APPDATA;
      delete subEnv.LOCALAPPDATA;
      delete subEnv.XDG_DATA_HOME;
      delete subEnv.XDG_CONFIG_HOME;
      delete subEnv.AGY_CONFIG_DIR;
      delete subEnv.CLAUDE_CONFIG_DIR;
      delete subEnv.LC_ALL;
      delete subEnv.LC_CTYPE;
      delete subEnv.AGY_HUD_FORCE_ASCII;
      const subRes = spawnSync(process.execPath, ['hud.mjs'], {
        cwd: projectRoot,
        input: `${subPayload}\n`,
        env: subEnv,
        encoding: 'utf8',
      });
      assert.equal(subRes.status, 0, subRes.stderr);
      const subPlain = stripAnsi(subRes.stdout).replace(/\u00A0/g, ' ');
      assert.match(subPlain, /1 GEMINI\.md/);
      assert.match(subPlain, /1 Agents/);
      assert.match(subPlain, /◐ worker \[Gemini 4 Hydrogen:high\] \(Scan\) \d+[hms]/);

      fs.appendFileSync(
        mainTranscript,
        `${JSON.stringify({
          type: 'SYSTEM_MESSAGE',
          created_at: '2026-11-18T10:00:10Z',
          content: `[Message] sender=${subConv} content=ok`,
        })}\n`,
      );
      const subDoneRes = spawnSync(process.execPath, ['hud.mjs'], {
        cwd: projectRoot,
        input: `${subPayload}\n`,
        env: subEnv,
        encoding: 'utf8',
      });
      assert.equal(subDoneRes.status, 0, subDoneRes.stderr);
      const subDonePlain = stripAnsi(subDoneRes.stdout).replace(/\u00A0/g, ' ');
      assert.match(subDonePlain, /1 GEMINI\.md/);
      assert.match(subDonePlain, /1 Agents/);
      assert.doesNotMatch(subDonePlain, /[✓◐]\s*worker|worker\s+\[Gemini 4 Hydrogen|\(Scan\)/);
    } finally {
      fs.rmSync(fakeHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  test('formatResetTime uses 3-tier dynamic precision while keeping formatAgo unchanged', () => {
    const wc = wallClock(undefined);
    const fmt = (ms) => formatResetTime(new Date(NOW + ms), 'relative', wc, NOW);

    assert.equal(formatResetTime(null, 'relative', wc, NOW), '');
    assert.equal(fmt(0), '');
    assert.equal(fmt(-1000), '');
    assert.equal(formatResetTime(new Date(Number.NaN), 'relative', wc, NOW), '');

    // < 60s
    assert.equal(fmt(1), '1s');
    assert.equal(fmt(42_000), '42s');
    assert.equal(fmt(59_000), '59s');

    // 60s .. < 1h (always includes seconds, monotonic at 1h boundary)
    assert.equal(fmt(59_001), '1m 0s');
    assert.equal(fmt(4 * 60_000), '4m 0s');
    assert.equal(fmt(3599_000), '59m 59s');
    assert.equal(fmt(3599_001), '1h');
    assert.equal(fmt(3600_000), '1h');
    assert.equal(fmt(3600_001), '1h');
    assert.equal(fmt(3659_999), '1h');
    assert.equal(fmt(3660_000), '1h 1m');

    // 1h .. < 24h
    assert.equal(fmt(90 * 60_000), '1h 30m');
    assert.equal(fmt(23 * 3600_000 + 59 * 60_000), '23h 59m');

    // >= 24h (all 4 remHours/mins branches)
    assert.equal(fmt(24 * 3600_000), '1d');
    assert.equal(fmt(7 * 86400_000), '7d');
    assert.equal(fmt(24 * 3600_000 + 5 * 60_000), '1d 0h 5m');
    assert.equal(fmt(25 * 3600_000), '1d 1h');
    assert.equal(fmt(162 * 3600_000 + 3 * 60_000), '6d 18h 3m');
    assert.equal(fmt(6 * 86400_000 + 26 * 60_000 + 56_000), '6d 0h 26m');

    // Past durations via formatAgo remain unchanged
    assert.equal(formatAgo(4 * 60_000), '4m ago');
    assert.equal(formatAgo(45_000), '45s ago');
    assert.equal(formatAgo(25 * 3600_000), '1d 1h ago');
  });

  test('status line replays both quota timers through a weekly minute boundary and an exhausted reset', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-quota-clock-'));
    try {
      const capturedAt = Date.parse('2026-12-02T10:36:10Z');
      const fiveHourReset = '2026-12-02T11:01:06Z';
      const stdin = {
        model: { id: 'gemini-3-pro' },
        quota: {
          'gemini-5h': { remaining_fraction: 0, reset_time: fiveHourReset },
          'gemini-weekly': { remaining_fraction: 0.8940946, reset_time: '2026-12-08T11:03:06Z' },
          '3p-weekly': { remaining_fraction: 1, reset_in_seconds: 0 },
        },
      };
      const paths = collector.logicPaths(collector.agyPaths({}, home), stdin);
      const ask = async () => ({
        'agy.quota': { models: [], providerQuota: { google: { fiveHour: { remainingFraction: 0, resetTime: fiveHourReset } } } },
        'agy.unicode': true,
      });
      const at = async (elapsedMs) => {
        const frame = await renderStdin(stdin, paths, ask, capturedAt + elapsedMs, 100, capturedAt);
        return frame.lines.map(stripAnsiAndNbsp).join('\n');
      };

      const first = await at(0);
      assert.match(first, /Google 5h\s+\S+\s+0\.00%\s+~24m56s/);
      assert.match(first, /Google week\s+\S+\s+89\.41%\s+~6d0h26m\s+│\s+Claude week\s+\S+\s+100\.00%$/m);
      assert.match(await at(1_000), /Google 5h\s+\S+\s+0\.00%\s+~24m55s/);
      assert.match(await at(56_000), /Google week.*~6d0h26m/);
      assert.match(await at(56_001), /Google week.*~6d0h25m/);
      assert.match(await at(1_495_999), /Google 5h.*~1s/);
      assert.match(await at(1_496_000), /Google 5h\s+\S+\s+100\.00%\s+│/);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test('minimal status line hides the full Antigravity timer while keeping real reset times', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-quota-minimal-'));
    try {
      const userPaths = collector.agyPaths({}, home);
      fs.mkdirSync(userPaths.hudDir, { recursive: true });
      fs.writeFileSync(userPaths.configPath, JSON.stringify({ display: { quotaStyle: 'minimal' } }));
      const resetAt = NOW + 3_656_000;
      const resetTime = new Date(resetAt).toISOString();
      const paths = collector.logicPaths(userPaths, null);
      const status = async (fraction, rateLimits) => {
        const input = {
          model: { id: 'gemini-3-pro' },
          quota: { 'gemini-5h': { remaining_fraction: fraction, reset_time: resetTime } },
          rate_limits: rateLimits,
        };
        const frame = await renderStdin(input, paths, async () => ({ 'agy.unicode': true }), NOW, 100);
        return frame.lines.map(stripAnsiAndNbsp).join('\n');
      };

      assert.match(await status(1), /5h: 100\.00%$/m);
      assert.match(await status(0.99999), /5h: 99\.99% \(1h\)/);
      assert.match(await status(0), /Limit \(1h\)/);
      assert.match(await status(1, { five_hour: { used_percentage: 0, resets_at: resetAt / 1000 } }), /5h: 100% \(1h\)/);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test('provider table and models table align vertical bars cleanly within 80-column terminal', () => {
    const tableOut = stripAnsi(renderPlain(baseCtx({
      config: mergeConfig({
        language: 'en',
        display: { quotaStyle: 'table', showTier: false, showSessionSteps: false, showUpdateNotice: false },
      }),
      agyQuota: {
        models: [],
        providerQuota: {
          google: {
            fiveHour: { remainingFraction: 0.42, resetTime: new Date(NOW + 59 * 60_000 + 42_000).toISOString() },
            weekly: { remainingFraction: 0.55, resetTime: new Date(NOW + 162 * 3600_000 + 30 * 60_000).toISOString() },
          },
          claude: {
            fiveHour: { remainingFraction: 0.1, resetTime: new Date(NOW + 42_000).toISOString() },
            weekly: { remainingFraction: 0.88, resetTime: new Date(NOW + 7 * 86400_000).toISOString() },
          },
          argon: {
            fiveHour: { remainingFraction: 1, resetTime: new Date(NOW + 4 * 3600_000).toISOString() },
            weekly: { remainingFraction: 1, resetTime: new Date(NOW + 24 * 3600_000 + 5 * 60_000).toISOString() },
          },
        },
        unavailableReason: null,
        tierName: null,
        accountEmail: null,
        updateInfo: null,
      },
    }), 80, NOW));

    const lines = tableOut.split('\n');
    const ruleLine = lines.find((line) => /^\s+─+$/.test(line));
    assert.ok(ruleLine, `expected horizontal rule line in:\n${tableOut}`);
    assert.equal(visibleWidth(ruleLine), 79, '2-space indent + 77-char rule should total 79 <= 80');

    const tableRows = lines.filter((line) => line.includes('│') && /(Google|Claude|Argon)/.test(line));
    assert.equal(tableRows.length, 3);
    const barColumns = new Set(tableRows.map((row) => visibleWidth(row.slice(0, row.indexOf('│')))));
    assert.equal(barColumns.size, 1, 'middle │ separator must align vertically across all provider rows');
    for (const row of tableRows) {
      assert.ok(visibleWidth(row) <= 80, `row exceeds 80 columns (${visibleWidth(row)}): ${row}`);
    }
    assert.match(tableOut, /~59m42s/);
    assert.match(tableOut, /~6d18h30m/);
    assert.match(tableOut, /~42s/);
    // Argon 两个窗口均满额 → 无倒计时；改为校验满额行不出现在倒计时列
    assert.match(tableOut, /Argon week\s+██████\s+100\.00%\s*$/m);
    assert.doesNotMatch(tableOut, /Argon week\s+██████\s+100\.00%\s+~/);

    // Models table respects nameWidth = Math.max(8, columnWidth - 24) even at minimum columnWidth (24)
    const minModelsOut = stripAnsi(renderPlain(baseCtx({
      config: mergeConfig({ display: { quotaStyle: 'models', columnWidth: 24 } }),
      agyQuota: {
        ...baseCtx().agyQuota,
        models: [
          {
            id: 'gemini-3-pro',
            displayName: 'Gemini 3 Pro (High)',
            remainingFraction: 0.5,
            resetTime: new Date(NOW + 162 * 3600_000 + 30 * 60_000).toISOString(),
            modelProvider: 'MODEL_PROVIDER_GOOGLE',
          },
          {
            id: 'claude-sonnet-4-6',
            displayName: 'Claude Sonnet 4.6 (High)',
            remainingFraction: 0.75,
            resetTime: new Date(NOW + 45_000).toISOString(),
            modelProvider: 'MODEL_PROVIDER_ANTHROPIC',
          },
        ],
      },
    }), 140, NOW));
    assert.match(minModelsOut, /Gemini …\s+███░░░\s+50\.00%\s+~6d18h30m/);
    assert.match(minModelsOut, /Sonnet …\s+█████░\s+75\.00%\s+~45s/);
  });

  test('isLimitReached, limitNotice, and imageQuotaLine recover cleanly when reset windows expire', () => {
    const past = new Date(NOW - 5_000);
    const futureSoon = new Date(NOW + 60 * 60_000);
    const futureLater = new Date(NOW + 3 * 86400_000);

    // isLimitReached ignores expired 100% windows
    assert.equal(isLimitReached({
      fiveHour: 100, sevenDay: 20, fiveHourResetAt: past, sevenDayResetAt: futureLater,
    }, NOW), false);
    assert.equal(isLimitReached({
      fiveHour: 20, sevenDay: 100, fiveHourResetAt: futureSoon, sevenDayResetAt: past,
    }, NOW), false);
    assert.equal(isLimitReached({
      fiveHour: 100, sevenDay: 20, fiveHourResetAt: null, sevenDayResetAt: null,
    }, NOW), true);
    assert.equal(isLimitReached({
      fiveHour: 100, sevenDay: 100, fiveHourResetAt: past, sevenDayResetAt: futureLater,
    }, NOW), true);

    const minimalCfg = mergeConfig({ language: 'en', display: { quotaStyle: 'minimal', usageCompact: false } });

    // Expired 5h=100% clears Limit reached in minimal HUD
    const clearedLimit = stripAnsi(renderPlain(baseCtx({
      config: minimalCfg,
      usageData: { fiveHour: 100, sevenDay: 20, fiveHourResetAt: past, sevenDayResetAt: futureLater },
    }), 140, NOW));
    assert.doesNotMatch(clearedLimit, /Limit reached/);

    // Expired 5h=100% + active 7d=100% picks active 7d resetAt
    const activeSevenOnly = stripAnsi(renderPlain(baseCtx({
      config: minimalCfg,
      usageData: { fiveHour: 100, sevenDay: 100, fiveHourResetAt: past, sevenDayResetAt: futureLater },
    }), 140, NOW));
    assert.match(activeSevenOnly, /Limit reached \(resets in 3d\)/);

    // Both active 100% -> picks later resetAt
    const bothActive = stripAnsi(renderPlain(baseCtx({
      config: minimalCfg,
      usageData: { fiveHour: 100, sevenDay: 100, fiveHourResetAt: futureSoon, sevenDayResetAt: futureLater },
    }), 140, NOW));
    assert.match(bothActive, /Limit reached \(resets in 3d\)/);

    // Both active 100%, one null resetAt -> picks non-null resetAt
    const sevenNull = stripAnsi(renderPlain(baseCtx({
      config: minimalCfg,
      usageData: { fiveHour: 100, sevenDay: 100, fiveHourResetAt: futureSoon, sevenDayResetAt: null },
    }), 140, NOW));
    assert.match(sevenNull, /Limit reached \(resets in 1h\)/);

    const fiveNull = stripAnsi(renderPlain(baseCtx({
      config: minimalCfg,
      usageData: { fiveHour: 100, sevenDay: 100, fiveHourResetAt: null, sevenDayResetAt: futureLater },
    }), 140, NOW));
    assert.match(fiveNull, /Limit reached \(resets in 3d\)/);

    // imageQuotaLine resets expired imgModel (0% + past resetTime) to 100% and hides countdown
    const recoveredImg = stripAnsi(renderPlain(baseCtx({
      config: mergeConfig({ language: 'en', display: { showImageQuota: true } }),
      agyQuota: {
        ...baseCtx().agyQuota,
        models: [
          {
            id: 'gemini-3-image',
            displayName: 'Gemini 3 Image',
            remainingFraction: 0,
            resetTime: past.toISOString(),
            modelProvider: 'MODEL_PROVIDER_GOOGLE',
          },
        ],
      },
    }), 140, NOW));
    assert.match(recoveredImg, /Image Quota: Gemini 3 Image .* 100%$/m);
    assert.doesNotMatch(recoveredImg, /Image Quota: Gemini 3 Image .* \(/);

    // imageQuotaLine matches uppercase IMAGE models via isAgyImageModel and guards NaN remainingFraction
    const upperNanImg = stripAnsi(renderPlain(baseCtx({
      config: mergeConfig({ language: 'en', display: { showImageQuota: true } }),
      agyQuota: {
        ...baseCtx().agyQuota,
        models: [
          {
            id: 'gemini-3-IMAGE',
            displayName: 'IMAGEN 3',
            remainingFraction: Number.NaN,
            resetTime: futureSoon.toISOString(),
            modelProvider: 'MODEL_PROVIDER_GOOGLE',
          },
        ],
      },
    }), 140, NOW));
    assert.match(upperNanImg, /Image Quota: IMAGEN 3 .* 0% \(1h\)$/m);
    assert.doesNotMatch(upperNanImg, /NaN%/);
  });

  test('renders 80-col CJK tables without wrapping, labels single Argon 5h, aligns models table, and handles 1h boundary', () => {
    const providerQuotaAll = {
      google: {
        fiveHour: { remainingFraction: 0.42, resetTime: new Date(NOW + 59 * 60_000 + 42_000).toISOString() },
        weekly: { remainingFraction: 0.55, resetTime: new Date(NOW + 162 * 3600_000 + 30 * 60_000).toISOString() },
      },
      claude: {
        fiveHour: { remainingFraction: 0.1, resetTime: new Date(NOW + 42_000).toISOString() },
        weekly: { remainingFraction: 0.88, resetTime: new Date(NOW + 7 * 86400_000).toISOString() },
      },
      argon: {
        fiveHour: { remainingFraction: 0.9, resetTime: new Date(NOW + 4 * 3600_000).toISOString() },
        weekly: { remainingFraction: 1, resetTime: new Date(NOW + 24 * 3600_000 + 5 * 60_000).toISOString() },
      },
    };

    for (const language of ['zh-Hans', 'zh-Hant']) {
      const tableOut = stripAnsi(renderPlain(baseCtx({
        config: mergeConfig({
          language,
          display: { quotaStyle: 'table', showTier: false, showSessionSteps: false, showUpdateNotice: false },
        }),
        agyQuota: {
          models: [],
          providerQuota: providerQuotaAll,
          unavailableReason: null,
          tierName: null,
          accountEmail: null,
          updateInfo: null,
        },
      }), 80, NOW));

      const lines = tableOut.split('\n');
      const ruleLine = lines.find((line) => /^\s+─+$/.test(line));
      assert.ok(ruleLine, `${language}: expected horizontal rule line in:\n${tableOut}`);
      assert.equal(visibleWidth(ruleLine), 79, `${language}: rule line width must be 79 <= 80`);

      const tableRows = lines.filter((line) => /^\s{2}(?:Google|Claude|Argon)\b.*│/.test(line));
      assert.equal(tableRows.length, 3, `${language}: provider table rows must not wrap across lines:\n${tableOut}`);
      const barColumns = new Set(tableRows.map((row) => visibleWidth(row.slice(0, row.indexOf('│')))));
      assert.equal(barColumns.size, 1, `${language}: │ separators must align vertically`);
      for (const row of tableRows) {
        assert.ok(visibleWidth(row) <= 80, `${language}: row exceeds 80 cols (${visibleWidth(row)}): ${row}`);
      }
    }

    // Single Argon 5h window renders 'Argon 5h' rather than 'Argon week'
    const argonFiveOnly = stripAnsi(renderPlain(baseCtx({
      config: mergeConfig({
        language: 'en',
        display: { quotaStyle: 'table', showTier: false, showSessionSteps: false, showUpdateNotice: false },
      }),
      agyQuota: {
        models: [],
        providerQuota: {
          google: providerQuotaAll.google,
          claude: providerQuotaAll.claude,
          argon: {
            fiveHour: { remainingFraction: 0.75, resetTime: new Date(NOW + 3 * 3600_000).toISOString() },
          },
        },
        unavailableReason: null,
        tierName: null,
        accountEmail: null,
        updateInfo: null,
      },
    }), 80, NOW));
    assert.match(argonFiveOnly, /^\s+Argon 5h\s+█████░\s+75\.00%\s+~3h/m);
    assert.doesNotMatch(argonFiveOnly, /Argon week/);

    // Models table with default columnWidth (40) stays <= 80 cols and aligns ruleBar in both en and zh-Hans
    for (const language of ['en', 'zh-Hans']) {
      const modelsOut = stripAnsi(renderPlain(baseCtx({
        config: mergeConfig({
          language,
          display: { quotaStyle: 'models', showTier: false, showSessionSteps: false, showUpdateNotice: false },
        }),
        agyQuota: {
          ...baseCtx().agyQuota,
          models: [
            {
              id: 'gemini-3-pro',
              displayName: 'Gemini 3 Pro (High)',
              remainingFraction: 0.5,
              resetTime: new Date(NOW + 162 * 3600_000 + 30 * 60_000).toISOString(),
              modelProvider: 'MODEL_PROVIDER_GOOGLE',
            },
            {
              id: 'claude-sonnet-4-6',
              displayName: 'Claude Sonnet 4.6 (High)',
              remainingFraction: 0.75,
              resetTime: new Date(NOW + 45_000).toISOString(),
              modelProvider: 'MODEL_PROVIDER_ANTHROPIC',
            },
            {
              id: 'gemini-3.5-flash',
              displayName: 'Gemini 3.5 Flash (Low)',
              remainingFraction: 0.9,
              resetTime: new Date(NOW + 3 * 3600_000).toISOString(),
              modelProvider: 'MODEL_PROVIDER_GOOGLE',
            },
            {
              id: 'gpt-oss-120b',
              displayName: 'GPT-OSS 120B (Medium)',
              remainingFraction: 0.85,
              resetTime: new Date(NOW + 4 * 3600_000).toISOString(),
              modelProvider: 'MODEL_PROVIDER_OPENAI',
            },
          ],
        },
      }), 80, NOW));

      const lines = modelsOut.split('\n');
      const rules = lines.filter((line) => /^\s+─+$/.test(line));
      assert.equal(rules.length, 2, `${language}: expected top and bottom rule bars`);
      const ruleWidth = visibleWidth(rules[0]);
      assert.equal(ruleWidth, 79, `${language}: default 80-col models ruleBar should be 79`);
      assert.equal(visibleWidth(rules[1]), ruleWidth);

      const modelRows = lines.filter((line) => /^\s{2}.*\d+\.\d{2}%.*│.*\d+\.\d{2}%/.test(line));
      assert.equal(modelRows.length, 2, `${language}: expected 2 un-wrapped two-column rows:\n${modelsOut}`);
      const barCols = new Set(modelRows.map((row) => visibleWidth(row.slice(0, row.indexOf('│')))));
      assert.equal(barCols.size, 1, `${language}: models table │ must align vertically`);
      for (const row of modelRows) {
        assert.ok(visibleWidth(row) <= ruleWidth, `${language}: row width (${visibleWidth(row)}) must not exceed ruleBar (${ruleWidth}): ${row}`);
        assert.ok(!row.endsWith(' '), `${language}: right column must not have trailing padding spaces: ${JSON.stringify(row)}`);
      }
    }

    // Exact 1h (3_600_000ms) boundary in formatResetTime and computeNextRefreshDelay
    const wc = wallClock(undefined);
    assert.equal(formatResetTime(new Date(NOW + 3_599_000), 'relative', wc, NOW), '59m 59s');
    assert.equal(formatResetTime(new Date(NOW + 3_600_000), 'relative', wc, NOW), '1h');
    assert.equal(formatResetTime(new Date(NOW + 3_600_001), 'relative', wc, NOW), '1h');

    const exactHourDelay = computeNextRefreshDelay({
      stdin: {
        quota: {
          'gemini-5h': { remaining_fraction: 0.5, reset_time: new Date(NOW + 3_600_000).toISOString() },
        },
      },
    }, NOW);
    assert.equal(exactHourDelay, 1_020, 'exact 1h boundary must schedule 1s tick instead of 30s minute check');
  });

  test('materializes reset_in_seconds across hostState and renderWorker ticks and blocks control/bidi chars in file links', async () => {
    // 1. terminalFilter rejects file: links containing control or Unicode bidi characters
    const filter = terminalFilter({});
    const badFileCtrl = '\x1b]8;;file:///tmp/\nevil\x1b\\bad\x1b]8;;\x1b\\';
    const badFileBidi = '\x1b]8;;file:///tmp/\u202eevil\x1b\\bidi\x1b]8;;\x1b\\';
    const goodFile = '\x1b]8;;file:///tmp/my-repo\x1b\\ok\x1b]8;;\x1b\\';
    assert.equal(filter(badFileCtrl), 'bad\x1b]8;;\x1b\\');
    assert.equal(filter(badFileBidi), 'bidi\x1b]8;;\x1b\\');
    assert.doesNotMatch(filter(badFileCtrl), /file:\/\//);
    assert.doesNotMatch(filter(badFileBidi), /\u202e|file:\/\//);
    assert.equal(filter(goodFile), goodFile);

    // 2. reset_in_seconds counts down across repeated renderWorker ticks and materializes reset_time in hostState
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-rel-reset-'));
    try {
      const home = path.join(tmp, 'home');
      const cwd = path.join(tmp, 'repo');
      const agyCli = path.join(home, '.gemini', 'antigravity-cli');
      const cfgDir = path.join(agyCli, 'agy-hud');
      const hostStatePath = path.join(tmp, 'session', 'state.json');
      fs.mkdirSync(cfgDir, { recursive: true });
      fs.mkdirSync(cwd, { recursive: true });
      fs.writeFileSync(path.join(cfgDir, 'config.json'), JSON.stringify({
        display: { quotaStyle: 'minimal', showMemoryUsage: false },
      }));

      const env = {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        AGY_HUD_DATA_DIR: agyCli,
        AGY_HUD_HOST_STATE: hostStatePath,
        COLUMNS: '100',
        TZ: 'UTC',
        LANG: 'en_US.UTF-8',
      };

      const stdinRelative = {
        cwd,
        model: { id: 'gemini-3-pro', display_name: 'Gemini 3 Pro' },
        context_window: { context_window_size: 200_000, used_percentage: 25 },
        quota: { 'gemini-5h': { remaining_fraction: 0.5, reset_in_seconds: 42 } },
      };

      const cliRes = spawnSync(process.execPath, [path.join(projectRoot, 'hud.mjs')], {
        input: JSON.stringify(stdinRelative),
        env,
        encoding: 'utf8',
      });
      assert.equal(cliRes.status, 0, cliRes.stderr);
      const savedState = JSON.parse(fs.readFileSync(hostStatePath, 'utf8'));
      const savedBucket = savedState.stdin.quota['gemini-5h'];
      assert.equal(savedBucket.reset_in_seconds, 42);
      assert.equal(Date.parse(savedBucket.reset_time), savedState.seq + 42_000);

      let cloudQuota = null;
      const worker = createRenderWorker({
        env,
        paths: collector.agyPaths(env),
        createProbesFn: () => async (names) => {
          const out = {};
          for (const n of names) {
            if (n === 'agy.unicode') out[n] = true;
            else if (n === 'agy.quota') out[n] = cloudQuota;
            else out[n] = null;
          }
          return out;
        },
      });
      try {
        const now0 = 1_700_000_000_000;
        const r1 = await worker.renderSnapshot(stdinRelative, { now: now0, cols: 100 });
        const r2 = await worker.renderSnapshot(stdinRelative, { now: now0 + 5_000, cols: 100 });
        const r3 = await worker.renderSnapshot(stdinRelative, { now: now0 + 12_000, cols: 100 });
        assert.match(r1.plainLines.join('\n'), /\(42s\)/);
        assert.match(r2.plainLines.join('\n'), /\(37s\)/);
        assert.match(r3.plainLines.join('\n'), /\(30s\)/);

        cloudQuota = {
          models: [],
          providerQuota: {
            google: { fiveHour: { remainingFraction: 0.24, resetTime: new Date(now0 + 42_000).toISOString(), observedAt: now0 + 5_000 } },
          },
        };
        const replay = await worker.renderSnapshot({
          ...stdinRelative,
          quota: { 'gemini-5h': { remaining_fraction: 1, reset_in_seconds: 0 } },
        }, { now: now0 + 12_000, stdinObservedAt: now0, cols: 100 });
        assert.match(replay.plainLines.join('\n'), /24(?:\.00)?% \(30s\)/);
      } finally {
        worker.close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  test('default 76-col provider table avoids truncation and keeps vertical bars aligned in en and zh-Hans', () => {
    const providerQuota = {
      google: {
        fiveHour: { remainingFraction: 0.42, resetTime: new Date(NOW + 59 * 60_000 + 42_000).toISOString() },
        weekly: { remainingFraction: 0.55, resetTime: new Date(NOW + 162 * 3600_000 + 30 * 60_000).toISOString() },
      },
      claude: {
        fiveHour: { remainingFraction: 0.1, resetTime: new Date(NOW + 42_000).toISOString() },
        weekly: { remainingFraction: 0.88, resetTime: new Date(NOW + 162 * 3600_000 + 30 * 60_000).toISOString() },
      },
      argon: {
        fiveHour: { remainingFraction: 1, resetTime: new Date(NOW + 4 * 3600_000).toISOString() },
        weekly: { remainingFraction: 0.95, resetTime: new Date(NOW + 162 * 3600_000 + 30 * 60_000).toISOString() },
      },
    };

    for (const language of ['en', 'zh-Hans']) {
      const cfg = mergeConfig({ language });
      assert.equal(cfg.display.quotaStyle, 'table');
      const out = stripAnsi(renderPlain(baseCtx({
        config: cfg,
        agyQuota: {
          ...baseCtx().agyQuota,
          models: [],
          providerQuota,
        },
      }), 76, NOW));

      const lines = out.split('\n');
      for (const line of lines) {
        assert.ok(visibleWidth(line) <= 76, `${language}: line exceeds 76 columns (${visibleWidth(line)}): ${line}`);
      }
      const tableLines = lines.filter((line) => /^\s{2}(?:─+|(?:Google|Claude|Argon)\b)/.test(line));
      assert.equal(tableLines.length, 4, `${language}: expected 4 provider table lines (rule + 3 rows):\n${out}`);
      assert.doesNotMatch(tableLines.join('\n'), /\.{3}|…/, `${language}: 76-col provider table must not contain truncation ellipsis:\n${out}`);
      assert.match(out, /Google week\s+[█░]{5}\s+55\.00%\s+~6d18h30m/);
      assert.match(out, /Claude week\s+[█░]{5}\s+88\.00%\s+~6d18h30m/);
      assert.match(out, /Argon week\s+[█░]{5}\s+95\.00%\s+~6d18h30m/);

      const tableRows = tableLines.filter((line) => line.includes('│'));
      assert.equal(tableRows.length, 3, `${language}: expected 3 un-wrapped provider table rows:\n${out}`);
      const barColumns = new Set(tableRows.map((row) => visibleWidth(row.slice(0, row.indexOf('│')))));
      assert.equal(barColumns.size, 1, `${language}: provider table │ must align vertically at 76 cols`);
      assert.ok(!tableRows[0].endsWith(' '), `${language}: short right-column countdown must not have trailing padding`);
    }

    // Narrower widths (< 75 and < 65) also stay within frame width without ellipsis truncation
    for (const width of [74, 64]) {
      const out = stripAnsi(renderPlain(baseCtx({
        config: mergeConfig({ language: 'en' }),
        agyQuota: { ...baseCtx().agyQuota, models: [], providerQuota },
      }), width, NOW));
      const lines = out.split('\n');
      for (const line of lines) {
        assert.ok(visibleWidth(line) <= width, `width=${width}: line exceeds width (${visibleWidth(line)}): ${line}`);
      }
      const tableLines = lines.filter((line) => /^\s{2}(?:─+|(?:Google|Claude|Argon)\b)/.test(line));
      assert.equal(tableLines.length, width === 64 ? 7 : 4, `width=${width}: unexpected provider table line count:\n${out}`);
      assert.doesNotMatch(tableLines.join('\n'), /\.{3}|…/, `width=${width}: provider table should adapt without ellipsis:\n${out}`);
    }
  });

  test('models table handles CJK full-width and surrogate-pair characters without lone surrogates or misaligned bars', () => {
    const loneSurrogateRe = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

    assert.equal(truncateTextToWidth('通义千问Qwen测试模型😀', 12, '…'), '通义千问Qwe…');
    assert.equal(textWidth('通义千问Qwe…'), 12);
    assert.equal(truncateTextToWidth('通义千问Qwen测试😀', 17, '…'), '通义千问Qwen测试…');
    assert.equal(textWidth('通义千问Qwen测试…'), 17);
    assert.equal(truncateTextToWidth('通义', 2, '...'), '..');
    assert.equal(truncateTextToWidth('通义', 0, '…'), '');

    const cjkModels = [
      {
        id: 'qwen-test',
        displayName: '通义千问Qwen测试模型😀',
        remainingFraction: 0.6,
        resetTime: new Date(NOW + 162 * 3600_000 + 30 * 60_000).toISOString(),
        modelProvider: 'MODEL_PROVIDER_OPENAI',
      },
      {
        id: 'gemini-3-pro',
        displayName: 'Gemini 3 Pro (High)',
        remainingFraction: 0.5,
        resetTime: new Date(NOW + 45_000).toISOString(),
        modelProvider: 'MODEL_PROVIDER_GOOGLE',
      },
      {
        id: 'qwen-emoji-edge',
        displayName: '通义千问Qwen测试😀',
        remainingFraction: 0.8,
        resetTime: new Date(NOW + 3 * 3600_000).toISOString(),
        modelProvider: 'MODEL_PROVIDER_OPENAI',
      },
      {
        id: 'claude-sonnet-4-6',
        displayName: 'Claude Sonnet 4.6 (High)',
        remainingFraction: 0.75,
        resetTime: new Date(NOW + 4 * 3600_000).toISOString(),
        modelProvider: 'MODEL_PROVIDER_ANTHROPIC',
      },
    ];

    for (const language of ['en', 'zh-Hans']) {
      for (const width of [80, 76]) {
        const out = stripAnsi(renderPlain(baseCtx({
          config: mergeConfig({
            language,
            display: { quotaStyle: 'models', showTier: false, showSessionSteps: false, showUpdateNotice: false },
          }),
          agyQuota: { ...baseCtx().agyQuota, models: cjkModels },
        }), width, NOW));

        assert.ok(out.isWellFormed(), `${language}@${width}: output must not contain lone surrogates`);
        assert.doesNotMatch(out, loneSurrogateRe, `${language}@${width}: detected unpaired surrogate`);

        const lines = out.split('\n');
        for (const line of lines) {
          assert.ok(visibleWidth(line) <= width, `${language}@${width}: line exceeds width (${visibleWidth(line)}): ${line}`);
        }
        const rules = lines.filter((line) => /^\s+─+$/.test(line));
        assert.equal(rules.length, 2, `${language}@${width}: expected top and bottom rule bars`);
        const ruleWidth = visibleWidth(rules[0]);

        const modelRows = lines.filter((line) => /^\s{2}.*\d+\.\d{2}%.*│.*\d+\.\d{2}%/.test(line));
        assert.equal(modelRows.length, 2, `${language}@${width}: expected 2 two-column model rows:\n${out}`);
        const barCols = new Set(modelRows.map((row) => visibleWidth(row.slice(0, row.indexOf('│')))));
        assert.equal(barCols.size, 1, `${language}@${width}: models table │ must align vertically`);
        for (const row of modelRows) {
          assert.ok(visibleWidth(row) <= ruleWidth, `${language}@${width}: row exceeds ruleWidth (${ruleWidth}): ${row}`);
        }
      }
    }

    // Surrogate pair boundary check: nameWidth=17 (columnWidth=41) drops 😀 cleanly; nameWidth=18 (columnWidth=42) preserves 😀
    for (const [columnWidth, expectedNameRe] of [[41, /通义千问Qwen测试…/], [42, /通义千问Qwen测试😀/]]) {
      const out = stripAnsi(renderPlain(baseCtx({
        config: mergeConfig({ language: 'zh-Hans', display: { quotaStyle: 'models', columnWidth } }),
        agyQuota: { ...baseCtx().agyQuota, models: cjkModels },
      }), 140, NOW));
      assert.ok(out.isWellFormed());
      assert.doesNotMatch(out, loneSurrogateRe);
      assert.match(out, expectedNameRe);
      const modelRows = out.split('\n').filter((line) => /^\s{2}.*\d+\.\d{2}%.*│.*\d+\.\d{2}%/.test(line));
      assert.equal(modelRows.length, 2);
      const barCols = new Set(modelRows.map((row) => visibleWidth(row.slice(0, row.indexOf('│')))));
      assert.equal(barCols.size, 1, `columnWidth=${columnWidth}: models table │ must align vertically`);
    }

    // Ultra-narrow (< 71) automatically falls back to single-column layout without overflowing
    const narrowOut = stripAnsi(renderPlain(baseCtx({
      config: mergeConfig({ language: 'zh-Hans', display: { quotaStyle: 'models' } }),
      agyQuota: { ...baseCtx().agyQuota, models: cjkModels },
    }), 70, NOW));
    assert.ok(narrowOut.isWellFormed());
    assert.doesNotMatch(narrowOut, loneSurrogateRe);
    const narrowLines = narrowOut.split('\n');
    for (const line of narrowLines) {
      assert.ok(visibleWidth(line) <= 70, `70-col line exceeds 70 (${visibleWidth(line)}): ${line}`);
    }
    const narrowModelRows = narrowLines.filter((line) => /^\s{2}.*\d+\.\d{2}%/.test(line));
    assert.equal(narrowModelRows.length, 4, `expected 4 single-column rows at 70 cols:\n${narrowOut}`);
    for (const row of narrowModelRows) {
      assert.ok(!row.includes('│'), `70-col single-column row must not contain │: ${row}`);
    }
  });

  test('renders Gemini 4 Neon, Gemini 4 Carbon, and Orchestrator (Argon) in models/compact views and humanizeModelId', () => {
    assert.equal(humanizeModelId('gemini-4-neon-xhigh'), 'Gemini 4 Neon');
    assert.equal(humanizeModelId('gemini-4-neon'), 'Gemini 4 Neon');
    assert.equal(humanizeModelId('gemini-4-carbon-high'), 'Gemini 4 Carbon');
    assert.equal(humanizeModelId('gemini-4-carbon'), 'Gemini 4 Carbon');
    assert.equal(humanizeModelId('orchestrator-argon'), 'Orchestrator (Argon)');
    assert.equal(humanizeModelId('orchestrator-neon'), 'Orchestrator (Neon)');
    assert.equal(humanizeModelId('orchestrator-carbon'), 'Orchestrator (Carbon)');

    const v1526Models = [
      {
        id: 'gemini-4-neon',
        displayName: 'Gemini 4 Neon (XHigh)',
        remainingFraction: 0.82,
        resetTime: new Date(NOW + 2 * 3600_000).toISOString(),
        modelProvider: 'MODEL_PROVIDER_GOOGLE',
      },
      {
        id: 'gemini-4-carbon',
        displayName: 'Gemini 4 Carbon (High)',
        remainingFraction: 0.74,
        resetTime: new Date(NOW + 3 * 3600_000).toISOString(),
        modelProvider: 'MODEL_PROVIDER_GOOGLE',
      },
      {
        id: 'orchestrator-argon',
        displayName: 'Orchestrator (Argon)',
        remainingFraction: 0.65,
        resetTime: new Date(NOW + 4 * 3600_000).toISOString(),
        modelProvider: 'MODEL_PROVIDER_GOOGLE',
      },
      {
        id: 'claude-opus-5-5',
        displayName: 'Claude Opus 5.5 (High)',
        remainingFraction: 0.91,
        resetTime: new Date(NOW + 5 * 3600_000).toISOString(),
        modelProvider: 'MODEL_PROVIDER_ANTHROPIC',
      },
    ];

    const modelsOut = stripAnsi(renderPlain(baseCtx({
      config: mergeConfig({ display: { quotaStyle: 'models', columnWidth: 46 } }),
      agyQuota: { ...baseCtx().agyQuota, models: v1526Models },
    }), 140, NOW));
    assert.match(modelsOut, /Gemini 4 Neon\(XHigh\)\s+\S+\s+82\.00%/);
    assert.match(modelsOut, /Gemini 4 Carbon\(High\)\s+\S+\s+74\.00%/);
    assert.match(modelsOut, /Orchestrator\(Argon\)\s+\S+\s+65\.00%/);
    assert.match(modelsOut, /Opus 5\.5\(High\)\s+\S+\s+91\.00%/);

    const compactOut = stripAnsi(renderPlain(baseCtx({
      config: mergeConfig({ display: { quotaStyle: 'compact' } }),
      agyQuota: { ...baseCtx().agyQuota, models: v1526Models },
    }), 140, NOW));
    assert.match(compactOut, /Google:.*Neon[█░]{3}/);
    assert.match(compactOut, /Google:.*Carbon[█░]{3}/);
    assert.match(compactOut, /Google:.*Orch[█░]{3}/);
    assert.match(compactOut, /Anthropic:.*Opus[█░]{3}/);
  });
});
