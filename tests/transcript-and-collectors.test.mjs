import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { parseTranscript, addSubagentEfforts, extractMarkdownTodos } from '../src/transcript.ts';
import { calculateTokenCost, getSessionCostUsd } from '../src/cost.ts';
import { getCostTotals } from '../src/daily-cost.ts';
import { getOutputSpeed } from '../src/speed.ts';
import { resolveUsagePaces } from '../src/usage-pace.ts';
import { getUsageFromExternalSnapshot, externalUsageSnapshot } from '../src/external-usage.ts';
import { getGitStatus, parseNumstat } from '../src/git.ts';
import { getJjStatus } from '../src/jj.ts';
import { deriveAuthInfo, formatAuthSegment, readAuthInfo } from '../src/auth.ts';
import { agyQuotaToUsageData, mergeAgyQuotaProbe } from '../src/agy-quota.ts';
import { countConfigs } from '../src/config-reader.ts';
import { mergeConfig } from '../src/config.ts';

describe('transcript / Claude + Antigravity JSONL & incremental cursor resume', () => {
  test('parses Claude transcript + incremental checkpoint append + MCP error tracking + skills + agents + todos', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tx-claude-'));
    try {
      const dataDir = path.join(tmp, 'data');
      const txPath = path.join(tmp, 'session.jsonl');
      const chunk1 = [
        JSON.stringify({ type: 'user', timestamp: '2026-11-18T10:00:00Z' }),
        JSON.stringify({
          type: 'assistant',
          timestamp: '2026-11-18T10:00:05Z',
          message: {
            id: 'm1',
            model: 'claude-sonnet-4-6',
            usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 500, cache_creation_input_tokens: 100 },
            content: [
              { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/src/a.ts' } },
              { type: 'tool_use', id: 't2', name: 'Skill', input: { skill: 'brainstorming' } },
              { type: 'tool_use', id: 't3', name: 'Agent', input: { subagent_type: 'reviewer', description: 'audit diff' } },
              { type: 'tool_use', id: 't4', name: 'TodoWrite', input: { todos: [{ content: 'Fix bug', status: 'in_progress' }] } },
              { type: 'tool_use', id: 't5', name: 'mcp__github__list_issues', input: {} },
            ],
          },
        }),
        JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', is_error: false }, { type: 'tool_result', tool_use_id: 't5', is_error: true }] } }),
      ].join('\n') + '\n';

      fs.writeFileSync(txPath, chunk1);
      const first = await parseTranscript(txPath, dataDir);
      assert.equal(first.tools[0].status, 'completed');
      assert.equal(first.tools[0].target, '/src/a.ts');
      assert.deepEqual(first.skills, ['brainstorming']);
      assert.deepEqual(first.mcpServers, ['github']);
      assert.deepEqual(first.mcpErrors, ['github']);
      assert.equal(first.agents[0].status, 'running');
      assert.equal(first.todos[0].content, 'Fix bug');
      assert.equal(first.sessionTokens.inputTokens, 1000);

      // Append new line -> resumes via saved inode+offset cursor without duplicating tokens!
      const chunk2 = JSON.stringify({
        type: 'user',
        message: { content: [{ type: 'tool_result', tool_use_id: 't3', is_error: false }] },
      }) + '\n';
      fs.appendFileSync(txPath, chunk2);
      const second = await parseTranscript(txPath, dataDir);
      assert.equal(second.agents[0].status, 'completed');
      assert.equal(second.sessionTokens.inputTokens, 1000);

      // Subagent effort lookup
      const subDir = path.join(tmp, 'subagents');
      fs.mkdirSync(subDir, { recursive: true });
      fs.writeFileSync(path.join(subDir, 'agent-a123.jsonl'), `${JSON.stringify({ type: 'assistant', effort: 'high' })}\n`);
      const agents = [{ id: '1', type: 'research', status: 'running', startTime: new Date(), agentId: 'a123' }];
      await addSubagentEfforts(subDir, agents);
      assert.equal(agents[0].effort, 'high');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('parses Antigravity transcript events (USER_INPUT, PLANNER_RESPONSE, JSON-quoted args, steps, 429 image quota)', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tx-agy-'));
    try {
      const txPath = path.join(tmp, 'transcript.jsonl');
      const futureReset = new Date(Date.now() + 252_000).toISOString();
      const lines = [
        JSON.stringify({
          type: 'USER_INPUT',
          step_index: 1,
          created_at: '2026-11-18T09:00:00Z',
          content: 'User changed setting `Model Selection` from Gemini Flash to Gemini 3 Pro (High).\nUser changed setting `Agent Mode` from Planning to accept-edits.',
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          step_index: 2,
          created_at: '2026-11-18T09:00:06Z',
          model: 'gemini-3-pro',
          input_tokens: 1200,
          output_tokens: 300,
          cache_read_input_tokens: 800,
          tool_calls: [
            { name: 'read_file', args: { Path: '"/src/main.ts"' } },
            { name: 'read_file', args: { Path: '"/home/u/.gemini/config/plugins/superpowers/skills/brainstorming/SKILL.md"' } },
            { name: 'mcp_tavily_search', args: {} },
            { name: 'invoke_subagent', args: { TypeName: 'reviewer', Role: 'Audit code', Model: 'gemini-3-pro' } },
            { name: 'write_file', args: { Path: '"/tmp/ai-tasks/todo.md"', Content: '"- [x] Step 1\\n- [/] Step 2"' } },
          ],
        }),
        JSON.stringify({
          type: 'GENERIC',
          status: 'DONE',
          content: 'Launched subagent conversationId: sub-uuid-1234',
        }),
        JSON.stringify({
          type: 'SYSTEM_MESSAGE',
          step_index: 3,
          created_at: '2026-11-18T09:00:20Z',
          content: '<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-18T09:00:20Z sender=sub-uuid-1234 content=finished',
        }),
        JSON.stringify({
          type: 'GENERIC',
          status: 'ERROR',
          error: { status: 'RESOURCE_EXHAUSTED', quotaResetTimeStamp: futureReset },
        }),
      ];
      fs.writeFileSync(txPath, `${lines.join('\n')}\n`);
      const res = await parseTranscript(txPath, path.join(tmp, 'data'));
      assert.equal(res.steps, 3);
      assert.equal(res.transcriptModelSelection, 'Gemini 3 Pro (High)');
      assert.equal(res.transcriptMode, 'accept-edits');
      assert.equal(res.mcpServers.includes('tavily'), true);
      assert.equal(res.skills.includes('superpowers:brainstorming'), true);
      assert.equal(res.agents[0]?.type, 'reviewer');
      assert.equal(res.agents[0]?.status, 'completed');
      assert.equal(res.todos.length, 2);
      assert.equal(res.tools[0].target, '/src/main.ts');
      assert.equal(res.imageExhausted?.exhausted, true);
      assert.equal(res.imageExhausted?.resetTime, futureReset);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('pairs concurrent Antigravity subagents FIFO, ignores file reads containing conversationId, and extracts agy subagent model/effort', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tx-agy-multi-'));
    try {
      const txPath = path.join(tmp, 'transcript.jsonl');
      const workerTx = path.join(tmp, 'worker-transcript.jsonl');
      fs.writeFileSync(workerTx, `${JSON.stringify({
        type: 'PLANNER_RESPONSE',
        step_index: 1,
        created_at: '2026-11-18T09:00:05Z',
        model: 'gemini-4-hydrogen-tiered-high',
      })}\n`);

      const lines = [
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          step_index: 1,
          created_at: '2026-11-18T09:00:00Z',
          tool_calls: [
            { name: 'invoke_subagent', args: { TypeName: '"worker"', Role: '"Scan configs"', Model: '"inherit"' } },
            { name: 'read_file', args: { Path: '"/src/transcript.ts"' } },
            { name: 'invoke_subagent', args: { TypeName: '"reviewer"', Role: '"Audit changes"', Model: '"flash"' } },
          ],
        }),
        JSON.stringify({
          type: 'GENERIC',
          status: 'DONE',
          content: 'Created At: 2026-11-18T15:00:51+08:00\nCreated the following subagent:\n{\n  "conversationId":  "sub-worker-11111111",\n  "logAbsoluteUri":  "file:///tmp/x"\n}',
        }),
        JSON.stringify({
          type: 'GENERIC',
          status: 'DONE',
          content: 'Created At: 2026-11-18T15:00:52+08:00\nShowing lines 1-5 of 5\n1: const x = "conversationId: fake";',
        }),
        JSON.stringify({
          type: 'GENERIC',
          status: 'DONE',
          content: 'Created At: 2026-11-18T15:00:53+08:00\nCreated the following subagent:\n{\n  "conversationId":  "sub-review-22222222"\n}',
        }),
        JSON.stringify({
          type: 'SYSTEM_MESSAGE',
          step_index: 2,
          created_at: '2026-11-18T09:00:12Z',
          content: '<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-18T09:00:12Z sender=sub-worker-11111111 priority=MESSAGE_PRIORITY_HIGH content=done',
        }),
      ];
      fs.writeFileSync(txPath, `${lines.join('\n')}\n`);
      const res = await parseTranscript(txPath, path.join(tmp, 'data'));
      assert.equal(res.tools[0]?.name, 'read_file');
      assert.equal(res.tools[0]?.status, 'completed');
      assert.equal(res.agents.length, 2);
      assert.equal(res.agents[0]?.agentId, 'sub-worker-11111111');
      assert.equal(res.agents[0]?.status, 'completed');
      assert.equal(res.agents[0]?.model, undefined);
      assert.equal(res.agents[1]?.agentId, 'sub-review-22222222');
      assert.equal(res.agents[1]?.status, 'running');
      assert.equal(res.agents[1]?.model, 'flash');

      await addSubagentEfforts('', res.agents, { 'sub-worker-11111111': workerTx });
      assert.equal(res.agents[0]?.model, 'gemini-4-hydrogen');
      assert.equal(res.agents[0]?.effort, 'high');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('extractMarkdownTodos ignores fenced code blocks, splits top-level sections, aggregates ### subheadings, and selects active section', () => {
    const md = [
      '# 历史任务：版本 0.4.9',
      '### 执行清单',
      '- [x] 旧任务 A',
      '- [x] 旧任务 B',
      '```markdown',
      '# 伪造章节',
      '- [ ] 代码块里的假未完成项',
      '```',
      '---',
      '## 当前任务：版本 0.4.10',
      '### 阶段一',
      '- [x] 修复 collector 授权',
      '- [/] 修复 transcript 解析',
      '### 阶段二',
      '* [ ] 补充单元测试',
      '* [ ] 运行回归校验',
    ].join('\n');

    const active = extractMarkdownTodos(md);
    assert.deepEqual(active, [
      { content: '修复 collector 授权', status: 'completed' },
      { content: '修复 transcript 解析', status: 'in_progress' },
      { content: '补充单元测试', status: 'pending' },
      { content: '运行回归校验', status: 'pending' },
    ]);

    // When all sections are completed, picks the last section containing todos (never mixes historical [x])
    const allDoneMd = md.replace('- [/]', '- [x]').replaceAll('* [ ]', '* [x]');
    const allDone = extractMarkdownTodos(allDoneMd);
    assert.equal(allDone.length, 4);
    assert.equal(allDone.every((t) => t.status === 'completed'), true);
    assert.equal(allDone[0].content, '修复 collector 授权');

    // When a hint matches an earlier section, selects the last matching section
    const hinted = extractMarkdownTodos(md, '- [x] 旧任务 B');
    assert.deepEqual(hinted, [
      { content: '旧任务 A', status: 'completed' },
      { content: '旧任务 B', status: 'completed' },
    ]);
  });

  test('parseTranscript updates todos from edit_file/replace_file_content/multi_replace_file_content, disk fallback on truncated_fields, and respects TodoWrite tool source', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tx-todo-e2e-'));
    try {
      const dataDir = path.join(tmp, 'data');
      const txPath = path.join(tmp, 'transcript.jsonl');
      const diskTodoPath = path.join(tmp, 'todo.md');

      // 1. write_file with truncated_fields in transcript, while real todo.md exists on disk
      fs.writeFileSync(
        diskTodoPath,
        [
          '# 历史章节',
          '- [x] 历史 1',
          '---',
          '## 本轮任务',
          '- [ ] 任务 1',
          '- [ ] 任务 2',
          '- [ ] 任务 3',
          '- [ ] 任务 4',
        ].join('\n') + '\n',
      );

      fs.writeFileSync(
        txPath,
        `${JSON.stringify({
          type: 'PLANNER_RESPONSE',
          step_index: 1,
          created_at: '2026-11-18T10:00:00Z',
          tool_calls: [{ name: 'write_file', args: { Path: JSON.stringify(diskTodoPath), Content: '"... [truncated]"' } }],
        })}\n`,
      );

      const r1 = await parseTranscript(txPath, dataDir);
      assert.equal(r1.todos.length, 4);
      assert.equal(r1.todos.filter((t) => t.status === 'completed').length, 0);

      // 2. edit_file updates disk todo.md to (2/4) and transcript logs edit_file
      fs.writeFileSync(
        diskTodoPath,
        [
          '# 历史章节',
          '- [x] 历史 1',
          '---',
          '## 本轮任务',
          '- [x] 任务 1',
          '- [x] 任务 2',
          '- [/] 任务 3',
          '- [ ] 任务 4',
        ].join('\n') + '\n',
      );
      fs.appendFileSync(
        txPath,
        `${JSON.stringify({
          type: 'PLANNER_RESPONSE',
          step_index: 2,
          created_at: '2026-11-18T10:00:10Z',
          tool_calls: [
            {
              name: 'edit_file',
              args: {
                Path: JSON.stringify(diskTodoPath),
                Target: '"- [ ] 任务 1\\n- [ ] 任务 2\\n- [ ] 任务 3"',
                Replacement: '"- [x] 任务 1\\n- [x] 任务 2\\n- [/] 任务 3"',
              },
            },
          ],
        })}\n`,
      );

      const r2 = await parseTranscript(txPath, dataDir);
      assert.equal(r2.todos.length, 4);
      assert.equal(r2.todos.filter((t) => t.status === 'completed').length, 2);
      assert.equal(r2.todos[2].status, 'in_progress');

      // 3. Even when transcript.jsonl has 0 new bytes (cursor hit), disk change to (4/4) is picked up before return
      fs.writeFileSync(
        diskTodoPath,
        [
          '# 历史章节',
          '- [x] 历史 1',
          '---',
          '## 本轮任务',
          '- [x] 任务 1',
          '- [x] 任务 2',
          '- [x] 任务 3',
          '- [x] 任务 4',
        ].join('\n') + '\n',
      );
      const r3 = await parseTranscript(txPath, dataDir);
      assert.equal(r3.todos.length, 4);
      assert.equal(r3.todos.every((t) => t.status === 'completed'), true);

      // 4. Pure in-memory fallback when disk file does not exist (ENOENT) across edit_file, replace_file_content, multi_replace_file_content
      const ghostTodoPath = path.join(tmp, 'nonexistent-dir', 'task.md');
      fs.appendFileSync(
        txPath,
        [
          JSON.stringify({
            type: 'PLANNER_RESPONSE',
            step_index: 3,
            tool_calls: [
              {
                name: 'write_to_file',
                args: { TargetFile: ghostTodoPath, CodeContent: '"- [ ] Mem 1\\n- [ ] Mem 2\\n- [ ] Mem 3"' },
              },
              {
                name: 'replace_file_content',
                args: { TargetFile: ghostTodoPath, TargetContent: '"- [ ] Mem 1"', ReplacementContent: '"- [x] Mem 1"' },
              },
              {
                name: 'multi_replace_file_content',
                args: {
                  TargetFile: ghostTodoPath,
                  ReplacementChunks: JSON.stringify([
                    { TargetContent: '- [ ] Mem 2', ReplacementContent: '- [/] Mem 2' },
                    { TargetContent: '- [ ] Mem 3', ReplacementContent: '- [x] Mem 3' },
                  ]),
                },
              },
            ],
          }),
        ].join('\n') + '\n',
      );

      const r4 = await parseTranscript(txPath, dataDir);
      assert.deepEqual(r4.todos, [
        { content: 'Mem 1', status: 'completed' },
        { content: 'Mem 2', status: 'in_progress' },
        { content: 'Mem 3', status: 'completed' },
      ]);

      // 5. Claude TodoWrite sets lastTodoSource = 'tool' and persists across cursor resume so old disk .md does not overwrite it
      fs.appendFileSync(
        txPath,
        `${JSON.stringify({
          type: 'assistant',
          message: {
            id: 'm-todo-tool',
            content: [{ type: 'tool_use', id: 'tu-1', name: 'TodoWrite', input: { todos: [{ content: 'Tool task', status: 'in_progress' }] } }],
          },
        })}\n`,
      );
      const r5 = await parseTranscript(txPath, dataDir);
      assert.deepEqual(r5.todos, [{ content: 'Tool task', status: 'in_progress' }]);

      // 6. Claude tool_use block invoking write_file/edit_file with relative path 'ai-tasks/todo.md' or '~/ai-tasks/todo.md' resolves via todoFiles parameter
      const resolvedWorkspaceTodo = path.join(tmp, 'workspace', 'ai-tasks', 'todo.md');
      fs.mkdirSync(path.dirname(resolvedWorkspaceTodo), { recursive: true });
      fs.writeFileSync(resolvedWorkspaceTodo, '- [x] Resolved 1\n- [/] Resolved 2\n');

      fs.appendFileSync(
        txPath,
        `${JSON.stringify({
          type: 'assistant',
          message: {
            id: 'm-claude-write-file',
            content: [
              {
                type: 'tool_use',
                id: 'tu-2',
                name: 'write_file',
                input: { Path: 'ai-tasks/todo.md', Content: '...truncated...' },
              },
            ],
          },
        })}\n`,
      );
      const r6 = await parseTranscript(txPath, dataDir, [fs.realpathSync(resolvedWorkspaceTodo)]);
      assert.deepEqual(r6.todos, [
        { content: 'Resolved 1', status: 'completed' },
        { content: 'Resolved 2', status: 'in_progress' },
      ]);

      // Claude tool_use edit_file with '~/ai-tasks/todo.md' also resolves via todoFiles
      fs.writeFileSync(resolvedWorkspaceTodo, '- [x] Resolved 1\n- [x] Resolved 2\n');
      fs.appendFileSync(
        txPath,
        `${JSON.stringify({
          type: 'assistant',
          message: {
            id: 'm-claude-edit-file',
            content: [
              {
                type: 'tool_use',
                id: 'tu-3',
                name: 'edit_file',
                input: { Path: '~/ai-tasks/todo.md', Target: '- [/] Resolved 2', Replacement: '- [x] Resolved 2' },
              },
            ],
          },
        })}\n`,
      );
      const r7 = await parseTranscript(txPath, dataDir, [fs.realpathSync(resolvedWorkspaceTodo)]);
      assert.deepEqual(r7.todos, [
        { content: 'Resolved 1', status: 'completed' },
        { content: 'Resolved 2', status: 'completed' },
      ]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('detectRateLimits extracts resetTime from string entry.content (quotaResetTimeStamp, quotaResetDelay/retryDelay, Resets in / try again in)', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tx-ratelimit-str-'));
    try {
      const dataDir = path.join(tmp, 'data');
      const txPath = path.join(tmp, 'transcript.jsonl');
      const baseIso = '2026-11-18T09:00:00.000Z';
      const baseMs = Date.parse(baseIso);

      // 1. String content with quotaResetDelay
      fs.writeFileSync(
        txPath,
        `${JSON.stringify({
          type: 'GENERIC',
          status: 'ERROR',
          created_at: baseIso,
          content: 'Error: HTTP 429 RESOURCE_EXHAUSTED {"quotaResetDelay":"2m30s"}',
        })}\n`,
      );
      const r1 = await parseTranscript(txPath, dataDir);
      assert.equal(r1.imageExhausted?.exhausted, true);
      assert.equal(r1.imageExhausted?.resetTime, new Date(baseMs + 150_000).toISOString());

      // 2. String content with "Resets in 1h 5m" advances resetTime
      fs.appendFileSync(
        txPath,
        `${JSON.stringify({
          type: 'GENERIC',
          status: 'ERROR',
          created_at: baseIso,
          content: 'HTTP 429 Too Many Requests. Resets in 1h 5m.',
        })}\n`,
      );
      const r2 = await parseTranscript(txPath, dataDir);
      assert.equal(r2.imageExhausted?.resetTime, new Date(baseMs + (60 + 5) * 60_000).toISOString());

      // 3. String content with explicit quotaResetTimeStamp advances resetTime
      const explicitIso = new Date(baseMs + 2 * 3600_000).toISOString();
      fs.appendFileSync(
        txPath,
        `${JSON.stringify({
          type: 'GENERIC',
          status: 'ERROR',
          created_at: baseIso,
          content: `RESOURCE_EXHAUSTED: {"quotaResetTimeStamp": "${explicitIso}"}`,
        })}\n`,
      );
      const r3 = await parseTranscript(txPath, dataDir);
      assert.equal(r3.imageExhausted?.resetTime, explicitIso);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('computes Antigravity transcriptOutputSpeed forward to first tool GENERIC (fixes 2772 tok/s bug, parallel tools, 0s skip, notice ignore)', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tx-agy-speed-fwd-'));
    try {
      // 1. Real agy timeline replay (reproduces 2772 tok/s bug caused by backward diff against previous GENERIC)
      const tx1 = path.join(tmp, 'replay.jsonl');
      fs.writeFileSync(
        tx1,
        [
          { type: 'GENERIC', created_at: '2026-12-08T07:52:58Z', status: 'DONE', content: 'prev tool output' },
          {
            type: 'PLANNER_RESPONSE',
            created_at: '2026-12-08T07:52:59Z',
            input_tokens: 1000,
            output_tokens: 2772,
            tool_calls: [{ name: 'read_file', args: { Path: '"/src/a.ts"' } }],
          },
          { type: 'GENERIC', created_at: '2026-12-08T07:53:18Z', status: 'DONE', content: 'Showing lines 1-10 of 10' },
        ].map((e) => JSON.stringify(e)).join('\n') + '\n',
      );
      const r1 = await parseTranscript(tx1, path.join(tmp, 'data-1'));
      assert.equal(r1.totalApiDurationMs, 19_000);
      assert.ok(typeof r1.transcriptOutputSpeed === 'number');
      assert.ok(Math.abs(r1.transcriptOutputSpeed - 2772 / 19) < 0.01, `expected ~145.89, got ${r1.transcriptOutputSpeed}`);

      // 2. Parallel multi-tool calls settle only on the first following tool GENERIC
      const tx2 = path.join(tmp, 'parallel.jsonl');
      fs.writeFileSync(
        tx2,
        [
          {
            type: 'PLANNER_RESPONSE',
            created_at: '2026-12-08T10:00:00Z',
            input_tokens: 500,
            output_tokens: 1000,
            tool_calls: [
              { name: 'read_file', args: { Path: '"/src/1.ts"' } },
              { name: 'read_file', args: { Path: '"/src/2.ts"' } },
              { name: 'read_file', args: { Path: '"/src/3.ts"' } },
            ],
          },
          { type: 'GENERIC', created_at: '2026-12-08T10:00:10Z', status: 'DONE', content: 'tool 1 done' },
          { type: 'GENERIC', created_at: '2026-12-08T10:00:10Z', status: 'DONE', content: 'tool 2 done' },
          { type: 'GENERIC', created_at: '2026-12-08T10:00:13Z', status: 'DONE', content: 'tool 3 done' },
        ].map((e) => JSON.stringify(e)).join('\n') + '\n',
      );
      const r2 = await parseTranscript(tx2, path.join(tmp, 'data-2'));
      assert.equal(r2.transcriptOutputSpeed, 100);
      assert.equal(r2.totalApiDurationMs, 10_000);

      // 3. Same-second completion (0s) neither divides by zero nor overwrites previous valid speed
      const tx3 = path.join(tmp, 'zero-sec.jsonl');
      fs.writeFileSync(
        tx3,
        [
          {
            type: 'PLANNER_RESPONSE',
            created_at: '2026-12-08T10:00:00Z',
            input_tokens: 500,
            output_tokens: 600,
            tool_calls: [{ name: 'read_file', args: { Path: '"/src/1.ts"' } }],
          },
          { type: 'GENERIC', created_at: '2026-12-08T10:00:06Z', status: 'DONE', content: 'tool 1 done' },
          {
            type: 'PLANNER_RESPONSE',
            created_at: '2026-12-08T10:00:10Z',
            input_tokens: 600,
            output_tokens: 200,
            tool_calls: [{ name: 'read_file', args: { Path: '"/src/2.ts"' } }],
          },
          { type: 'GENERIC', created_at: '2026-12-08T10:00:10Z', status: 'DONE', content: 'tool 2 instant' },
        ].map((e) => JSON.stringify(e)).join('\n') + '\n',
      );
      const r3 = await parseTranscript(tx3, path.join(tmp, 'data-3'));
      assert.equal(r3.transcriptOutputSpeed, 100);
      assert.equal(r3.totalApiDurationMs, 6_000);

      // 4. Structured async notice GENERIC clears pending without attributing wait duration to LLM
      const tx4 = path.join(tmp, 'notice.jsonl');
      fs.writeFileSync(
        tx4,
        [
          {
            type: 'PLANNER_RESPONSE',
            created_at: '2026-12-08T10:00:00Z',
            input_tokens: 500,
            output_tokens: 400,
            tool_calls: [{ name: 'invoke_subagent', args: { TypeName: '"scout"' } }],
          },
          {
            type: 'GENERIC',
            created_at: '2026-12-08T10:03:00Z',
            status: 'DONE',
            content: '<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-08T10:03:00Z sender=sub-12345678 content=done\n</SYSTEM_MESSAGE>',
          },
          { type: 'GENERIC', created_at: '2026-12-08T10:03:05Z', status: 'DONE', content: 'late output' },
        ].map((e) => JSON.stringify(e)).join('\n') + '\n',
      );
      const r4 = await parseTranscript(tx4, path.join(tmp, 'data-4'));
      assert.equal(r4.transcriptOutputSpeed, undefined);
      assert.equal(r4.totalApiDurationMs, 0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('settles tail Antigravity PLANNER_RESPONSE via stat.mtimeMs (plain text freeze, bounds guard, pending tool_calls handoff, v3 cursor invalidation)', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tx-agy-speed-tail-'));
    try {
      // 4. Final plain-text reply (no tool_calls) settled via mtimeMs, frozen across later USER_INPUT long idle
      const txPlain = path.join(tmp, 'plain.jsonl');
      const dataPlain = path.join(tmp, 'data-plain');
      fs.writeFileSync(
        txPlain,
        `${JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-08T10:00:00Z',
          input_tokens: 500,
          output_tokens: 200,
          content: 'All done.',
        })}\n`,
      );
      const mtime4s = new Date('2026-12-08T10:00:04.000Z');
      fs.utimesSync(txPlain, mtime4s, mtime4s);

      const p1 = await parseTranscript(txPlain, dataPlain);
      assert.equal(p1.transcriptOutputSpeed, 50);
      assert.equal(p1.totalApiDurationMs, 4_000);

      fs.appendFileSync(
        txPlain,
        `${JSON.stringify({
          type: 'USER_INPUT',
          created_at: '2026-12-08T10:05:00Z',
          content: 'Next question after 5 minutes',
        })}\n`,
      );
      const mtime5m = new Date('2026-12-08T10:05:00.000Z');
      fs.utimesSync(txPlain, mtime5m, mtime5m);

      const p2 = await parseTranscript(txPlain, dataPlain);
      assert.equal(p2.transcriptOutputSpeed, 50);
      assert.equal(p2.totalApiDurationMs, 4_000);

      // 5a. Old file / external touch protection (> 15min)
      const txStale = path.join(tmp, 'stale.jsonl');
      fs.writeFileSync(
        txStale,
        `${JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-08T10:00:00Z',
          input_tokens: 500,
          output_tokens: 300,
          content: 'Historical reply',
        })}\n`,
      );
      const mtime20m = new Date('2026-12-08T10:20:00.000Z');
      fs.utimesSync(txStale, mtime20m, mtime20m);
      const staleRes = await parseTranscript(txStale, path.join(tmp, 'data-stale'));
      assert.equal(staleRes.transcriptOutputSpeed, undefined);
      assert.equal(staleRes.totalApiDurationMs, 0);

      // 5b. Too-short protection (< 500ms)
      const txShort = path.join(tmp, 'short.jsonl');
      fs.writeFileSync(
        txShort,
        `${JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-08T10:00:00Z',
          input_tokens: 500,
          output_tokens: 300,
          content: 'Instant write',
        })}\n`,
      );
      const mtime200ms = new Date('2026-12-08T10:00:00.200Z');
      fs.utimesSync(txShort, mtime200ms, mtime200ms);
      const shortRes = await parseTranscript(txShort, path.join(tmp, 'data-short'));
      assert.equal(shortRes.transcriptOutputSpeed, undefined);
      assert.equal(shortRes.totalApiDurationMs, 0);

      // 6. Tail PLANNER_RESPONSE with tool_calls (GENERIC not yet flushed) -> read-only estimate -> formal settle on next frame without double-counting
      const txPending = path.join(tmp, 'pending-tool.jsonl');
      const dataPending = path.join(tmp, 'data-pending');
      fs.writeFileSync(
        txPending,
        `${JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-08T10:00:00Z',
          input_tokens: 400,
          output_tokens: 800,
          tool_calls: [{ name: 'read_file', args: { Path: '"/src/a.ts"' } }],
        })}\n`,
      );
      const mtime8s = new Date('2026-12-08T10:00:08.000Z');
      fs.utimesSync(txPending, mtime8s, mtime8s);

      const f1 = await parseTranscript(txPending, dataPending);
      assert.equal(f1.transcriptOutputSpeed, 100);
      assert.equal(f1.totalApiDurationMs, 0);

      fs.appendFileSync(
        txPending,
        `${JSON.stringify({
          type: 'GENERIC',
          created_at: '2026-12-08T10:00:08Z',
          status: 'DONE',
          content: 'tool result',
        })}\n`,
      );
      const mtime9s = new Date('2026-12-08T10:00:09.000Z');
      fs.utimesSync(txPending, mtime9s, mtime9s);

      const f2 = await parseTranscript(txPending, dataPending);
      assert.equal(f2.transcriptOutputSpeed, 100);
      assert.equal(f2.totalApiDurationMs, 8_000);

      // 7. Legacy parserVersion: 3 cursor with bogus transcriptOutputSpeed=2772 is invalidated and reparsed to v4
      const txV3 = path.join(tmp, 'v3-cursor.jsonl');
      const dataV3 = path.join(tmp, 'data-v3');
      fs.writeFileSync(
        txV3,
        [
          { type: 'GENERIC', created_at: '2026-12-08T07:52:58Z', status: 'DONE', content: 'prev tool' },
          {
            type: 'PLANNER_RESPONSE',
            created_at: '2026-12-08T07:52:59Z',
            input_tokens: 1000,
            output_tokens: 2772,
            tool_calls: [{ name: 'read_file', args: { Path: '"/src/a.ts"' } }],
          },
          { type: 'GENERIC', created_at: '2026-12-08T07:53:18Z', status: 'DONE', content: 'current tool' },
        ].map((e) => JSON.stringify(e)).join('\n') + '\n',
      );
      const stV3 = fs.statSync(txV3);
      const pkgVersion = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
      const cursorDir = path.join(dataV3, 'transcript-cursors');
      fs.mkdirSync(cursorDir, { recursive: true });
      const cursorKey = createHash('sha256').update(path.resolve(txV3)).digest('hex');
      const cursorFile = path.join(cursorDir, `${cursorKey}.json`);
      fs.writeFileSync(
        cursorFile,
        JSON.stringify({
          version: pkgVersion,
          parserVersion: 3,
          ino: stV3.ino,
          offset: stV3.size,
          state: {
            tools: [],
            agents: [],
            skills: [],
            mcpServers: [],
            mcpErrors: [],
            todos: [],
            taskIndex: [],
            nextTaskId: 1,
            agentCompletions: [],
            agentIdToToolUseId: [],
            reopenedByTool: [],
            usageById: [],
            settled: { inputTokens: 1000, outputTokens: 2772, cacheCreationTokens: 0, cacheReadTokens: 0 },
            lastStepTimeMs: Date.parse('2026-12-08T07:53:18Z'),
            pendingAgyToolIds: [],
            agyLaunchReceipts: [],
            agyToolSeq: 1,
            data: {
              tools: [],
              skills: [],
              mcpServers: [],
              mcpErrors: [],
              agents: [],
              todos: [],
              compactionCount: 0,
              steps: 0,
              totalApiDurationMs: 1000,
              transcriptOutputSpeed: 2772,
            },
          },
        }),
      );

      const v4Res = await parseTranscript(txV3, dataV3);
      assert.equal(v4Res.totalApiDurationMs, 19_000);
      assert.ok(typeof v4Res.transcriptOutputSpeed === 'number');
      assert.ok(Math.abs(v4Res.transcriptOutputSpeed - 2772 / 19) < 0.01);
      const upgradedCursor = JSON.parse(fs.readFileSync(cursorFile, 'utf8'));
      assert.equal(upgradedCursor.parserVersion, 4);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('guards forward tool GENERIC duration against 15min upper bound (approval delay / sleep)', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tx-agy-speed-cap-'));
    try {
      const txPath = path.join(tmp, 'approval-delay.jsonl');
      fs.writeFileSync(
        txPath,
        [
          {
            type: 'PLANNER_RESPONSE',
            created_at: '2026-12-08T10:00:00Z',
            input_tokens: 500,
            output_tokens: 600,
            tool_calls: [{ name: 'read_file', args: { Path: '"/src/a.ts"' } }],
          },
          { type: 'GENERIC', created_at: '2026-12-08T10:00:06Z', status: 'DONE', content: 'ok' },
          {
            type: 'PLANNER_RESPONSE',
            created_at: '2026-12-08T10:00:10Z',
            input_tokens: 600,
            output_tokens: 180,
            tool_calls: [{ name: 'run_command', args: { CommandLine: '"rm -rf build"' } }],
          },
          // 30 minutes later after user returns to approve tool call
          { type: 'GENERIC', created_at: '2026-12-08T10:30:10Z', status: 'DONE', content: 'approved' },
        ].map((e) => JSON.stringify(e)).join('\n') + '\n',
      );
      const res = await parseTranscript(txPath, path.join(tmp, 'data'));
      assert.equal(res.transcriptOutputSpeed, 100);
      assert.equal(res.totalApiDurationMs, 6_000);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('clears pendingAgyPlanner on corrupt/non-object JSON lines and trailing partial rest, preserves across blank lines, and ignores nameless tool_calls', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tx-agy-speed-corrupt-'));
    try {
      // 1. Corrupt JSON line clears pendingAgyPlanner so later GENERIC cannot pair across bad line
      const txCorrupt = path.join(tmp, 'corrupt.jsonl');
      fs.writeFileSync(
        txCorrupt,
        [
          JSON.stringify({
            type: 'PLANNER_RESPONSE',
            created_at: '2026-12-08T10:00:00Z',
            input_tokens: 500,
            output_tokens: 500,
            tool_calls: [{ name: 'read_file', args: { Path: '"/src/a.ts"' } }],
          }),
          '{"type":"GENERIC", broken json',
          JSON.stringify({ type: 'GENERIC', created_at: '2026-12-08T10:00:10Z', status: 'DONE', content: 'late tool' }),
        ].join('\n') + '\n',
      );
      const rCorrupt = await parseTranscript(txCorrupt, path.join(tmp, 'data-corrupt'));
      assert.equal(rCorrupt.transcriptOutputSpeed, undefined);
      assert.equal(rCorrupt.totalApiDurationMs, 0);

      // 2. Non-object JSON (array) clears pendingAgyPlanner, while blank line preserves it
      const txArray = path.join(tmp, 'array.jsonl');
      fs.writeFileSync(
        txArray,
        [
          JSON.stringify({
            type: 'PLANNER_RESPONSE',
            created_at: '2026-12-08T10:00:00Z',
            input_tokens: 500,
            output_tokens: 500,
            tool_calls: [{ name: 'read_file', args: { Path: '"/src/a.ts"' } }],
          }),
          '[1, 2, 3]',
          JSON.stringify({ type: 'GENERIC', created_at: '2026-12-08T10:00:10Z', status: 'DONE', content: 'late tool' }),
        ].join('\n') + '\n',
      );
      const rArray = await parseTranscript(txArray, path.join(tmp, 'data-array'));
      assert.equal(rArray.transcriptOutputSpeed, undefined);
      assert.equal(rArray.totalApiDurationMs, 0);

      const txBlank = path.join(tmp, 'blank.jsonl');
      fs.writeFileSync(
        txBlank,
        [
          JSON.stringify({
            type: 'PLANNER_RESPONSE',
            created_at: '2026-12-08T10:00:00Z',
            input_tokens: 500,
            output_tokens: 500,
            tool_calls: [{ name: 'read_file', args: { Path: '"/src/a.ts"' } }],
          }),
          '   ',
          JSON.stringify({ type: 'GENERIC', created_at: '2026-12-08T10:00:10Z', status: 'DONE', content: 'ok' }),
        ].join('\n') + '\n',
      );
      const rBlank = await parseTranscript(txBlank, path.join(tmp, 'data-blank'));
      assert.equal(rBlank.transcriptOutputSpeed, 50);
      assert.equal(rBlank.totalApiDurationMs, 10_000);

      // 3. Trailing partial rest line (e.g. half-written USER_INPUT 5m later) must not flash bogus speed
      const txRest = path.join(tmp, 'rest-half.jsonl');
      const dataRest = path.join(tmp, 'data-rest');
      fs.writeFileSync(
        txRest,
        `${JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-08T10:00:00Z',
          input_tokens: 400,
          output_tokens: 600,
          tool_calls: [{ name: 'read_file', args: { Path: '"/src/a.ts"' } }],
        })}\n`,
      );
      const mtime6s = new Date('2026-12-08T10:00:06.000Z');
      fs.utimesSync(txRest, mtime6s, mtime6s);
      const restF1 = await parseTranscript(txRest, dataRest);
      assert.equal(restF1.transcriptOutputSpeed, 100);

      fs.appendFileSync(txRest, '{"type":"USER_INPUT","created_at":"2026-12-08T10:05:00Z"');
      const mtime5m = new Date('2026-12-08T10:05:00.000Z');
      fs.utimesSync(txRest, mtime5m, mtime5m);
      const restF2 = await parseTranscript(txRest, dataRest);
      assert.equal(restF2.transcriptOutputSpeed, undefined);
      assert.equal(restF2.totalApiDurationMs, 0);

      // 4. tool_calls containing only nameless entries ([{}]) is treated as having no valid tool calls
      const txNameless = path.join(tmp, 'nameless-tc.jsonl');
      fs.writeFileSync(
        txNameless,
        `${JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-08T10:00:00Z',
          input_tokens: 100,
          output_tokens: 200,
          tool_calls: [{}],
        })}\n`,
      );
      const mtime4s = new Date('2026-12-08T10:00:04.000Z');
      fs.utimesSync(txNameless, mtime4s, mtime4s);
      const rNameless = await parseTranscript(txNameless, path.join(tmp, 'data-nameless'));
      assert.equal(rNameless.transcriptOutputSpeed, 50);
      assert.equal(rNameless.totalApiDurationMs, 4_000);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('parseTranscript handles TOCTOU concurrent appends around stat/readLines without dropping tail speed or borrowing later mtimeMs', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tx-agy-speed-toctou-'));
    const origOpen = fs.promises.open;
    try {
      // Scenario A: plain-text PLANNER_RESPONSE\n appended AFTER initial file.stat() and BEFORE readLines()
      const txAppendBeforeRead = path.join(tmp, 'append-before-read.jsonl');
      const dataA = path.join(tmp, 'data-a');
      fs.writeFileSync(
        txAppendBeforeRead,
        `${JSON.stringify({ type: 'USER_INPUT', created_at: '2026-12-08T10:00:00Z', content: 'hi' })}\n`,
      );
      const t0 = new Date('2026-12-08T10:00:00.000Z');
      fs.utimesSync(txAppendBeforeRead, t0, t0);

      let injectedA = false;
      fs.promises.open = async (p, flags, mode) => {
        const handle = await origOpen(p, flags, mode);
        if (String(p) !== txAppendBeforeRead) return handle;
        const origStat = handle.stat.bind(handle);
        handle.stat = async (...args) => {
          const st = await origStat(...args);
          if (!injectedA) {
            injectedA = true;
            // Concurrent append right after initial stat(), before readLines()
            fs.appendFileSync(
              txAppendBeforeRead,
              `${JSON.stringify({
                type: 'PLANNER_RESPONSE',
                created_at: '2026-12-08T10:00:05Z',
                input_tokens: 300,
                output_tokens: 200,
                content: 'Done.',
              })}\n`,
            );
            const t9 = new Date('2026-12-08T10:00:09.000Z');
            fs.utimesSync(txAppendBeforeRead, t9, t9);
          }
          return st;
        };
        return handle;
      };

      const resA = await parseTranscript(txAppendBeforeRead, dataA);
      assert.equal(resA.transcriptOutputSpeed, 50);
      assert.equal(resA.totalApiDurationMs, 4_000);

      // Scenario B: subsequent USER_INPUT appended right AFTER readLines() finishes, BEFORE postStat (postStat.size > end)
      fs.promises.open = origOpen;
      const txGrowAfterRead = path.join(tmp, 'grow-after-read.jsonl');
      const dataB = path.join(tmp, 'data-b');
      fs.writeFileSync(
        txGrowAfterRead,
        `${JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-08T10:00:00Z',
          input_tokens: 300,
          output_tokens: 200,
          content: 'Finished reply.',
        })}\n`,
      );
      const t4 = new Date('2026-12-08T10:00:04.000Z');
      fs.utimesSync(txGrowAfterRead, t4, t4);

      let injectedB = false;
      fs.promises.open = async (p, flags, mode) => {
        const handle = await origOpen(p, flags, mode);
        if (String(p) !== txGrowAfterRead) return handle;
        const origRead = handle.read.bind(handle);
        handle.read = async (...args) => {
          const out = await origRead(...args);
          if (!injectedB && out.bytesRead === 0) {
            injectedB = true;
            // Concurrent later event written right as readLines() hit EOF
            fs.appendFileSync(
              txGrowAfterRead,
              `${JSON.stringify({
                type: 'USER_INPUT',
                created_at: '2026-12-08T10:05:00Z',
                content: 'Follow-up after 5m',
              })}\n`,
            );
            const t5m = new Date('2026-12-08T10:05:00.000Z');
            fs.utimesSync(txGrowAfterRead, t5m, t5m);
          }
          return out;
        };
        return handle;
      };

      const resB1 = await parseTranscript(txGrowAfterRead, dataB);
      // Must NOT settle with the later USER_INPUT mtimeMs nor estimate bogus 0.67 tok/s
      assert.equal(resB1.transcriptOutputSpeed, undefined);
      assert.equal(resB1.totalApiDurationMs, 0);

      // Next frame reads the appended USER_INPUT and clears pending cleanly
      fs.promises.open = origOpen;
      const resB2 = await parseTranscript(txGrowAfterRead, dataB);
      assert.equal(resB2.transcriptOutputSpeed, undefined);
      assert.equal(resB2.totalApiDurationMs, 0);
    } finally {
      fs.promises.open = origOpen;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('parseTranscript pauses on timeBudgetMs, persists checkpoint cursor without mid-file mtimeMs speed pollution, and resumes identically to full scan', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tx-time-budget-'));
    try {
      const txPath = path.join(tmp, 'multi-step.jsonl');
      const refDataDir = path.join(tmp, 'data-ref');
      const budgetDataDir = path.join(tmp, 'data-budget');

      const lines = [
        // Line 1: mid-file plain-text PLANNER_RESPONSE (no tool_calls) - MUST NOT be settled with file mtimeMs on truncation!
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          step_index: 1,
          created_at: '2026-12-08T10:00:00Z',
          model: 'gemini-3-pro',
          input_tokens: 500,
          output_tokens: 200,
          content: 'Mid-conversation plain reply.',
        }),
        // Line 2: subsequent USER_INPUT clears pending from line 1
        JSON.stringify({
          type: 'USER_INPUT',
          step_index: 2,
          created_at: '2026-12-08T10:00:10Z',
          content: 'Now inspect src/a.ts',
        }),
        // Line 3: mid-file PLANNER_RESPONSE with tool_calls (GENERIC not yet read on pause) - MUST NOT estimate via file mtimeMs!
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          step_index: 3,
          created_at: '2026-12-08T10:00:12Z',
          model: 'gemini-3-pro',
          input_tokens: 800,
          output_tokens: 400,
          tool_calls: [{ name: 'read_file', args: { Path: '"/src/a.ts"' } }],
        }),
        // Line 4: tool GENERIC completes line 3 -> 400 tokens / 8s = 50 tok/s, totalApiDurationMs += 8000
        JSON.stringify({
          type: 'GENERIC',
          step_index: 4,
          created_at: '2026-12-08T10:00:20Z',
          status: 'DONE',
          content: 'Showing lines 1-5 of 5',
        }),
        // Line 5: final plain-text PLANNER_RESPONSE -> settled via file mtimeMs (10:00:25 - 10:00:22 = 3s -> 100 tok/s, totalApiDurationMs += 3000)
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          step_index: 5,
          created_at: '2026-12-08T10:00:22Z',
          model: 'gemini-3-pro',
          input_tokens: 900,
          output_tokens: 300,
          content: 'All done.',
        }),
      ];
      fs.writeFileSync(txPath, `${lines.join('\n')}\n`);
      const fileMtime = new Date('2026-12-08T10:00:25.000Z');
      fs.utimesSync(txPath, fileMtime, fileMtime);
      const totalSize = fs.statSync(txPath).size;

      // Baseline full parse without time budget interruption
      const expected = await parseTranscript(txPath, refDataDir, undefined, { timeBudgetMs: Infinity });
      assert.equal(expected.steps, 5);
      assert.equal(expected.totalApiDurationMs, 11_000);
      assert.equal(expected.transcriptOutputSpeed, 100);
      assert.equal(expected.sessionTokens?.outputTokens, 900);

      // Step-by-step budgeted parse: clock jumps by 2000ms after first line each pass (budget 1500ms) -> 1 line per call
      const cursorKey = createHash('sha256').update(path.resolve(txPath)).digest('hex');
      const cursorFile = path.join(budgetDataDir, 'transcript-cursors', `${cursorKey}.json`);
      const makeOneLineClock = () => {
        let calls = 0;
        return () => (calls++ === 0 ? 0 : 2_000);
      };

      // Pass 1: stops right after Line 1 (plain-text PLANNER_RESPONSE)
      const pass1 = await parseTranscript(txPath, budgetDataDir, undefined, { timeBudgetMs: 1_500, now: makeOneLineClock() });
      assert.equal(pass1.steps, 1);
      assert.equal(pass1.transcriptOutputSpeed, undefined, 'truncated mid-file plain PLANNER_RESPONSE must not settle via mtimeMs');
      assert.equal(pass1.totalApiDurationMs, 0, 'truncated mid-file plain PLANNER_RESPONSE must not add mtimeMs duration');
      const cursor1 = JSON.parse(fs.readFileSync(cursorFile, 'utf8'));
      assert.ok(cursor1.offset > 0 && cursor1.offset < totalSize, 'must persist intermediate cursor offset');

      // Pass 2: stops after Line 2 (USER_INPUT)
      const pass2 = await parseTranscript(txPath, budgetDataDir, undefined, { timeBudgetMs: 1_500, now: makeOneLineClock() });
      assert.equal(pass2.steps, 2);
      assert.equal(pass2.transcriptOutputSpeed, undefined);
      assert.equal(pass2.totalApiDurationMs, 0);

      // Pass 3: stops right after Line 3 (tool_calls PLANNER_RESPONSE before its GENERIC)
      const pass3 = await parseTranscript(txPath, budgetDataDir, undefined, { timeBudgetMs: 1_500, now: makeOneLineClock() });
      assert.equal(pass3.steps, 3);
      assert.equal(pass3.transcriptOutputSpeed, undefined, 'truncated mid-file tool PLANNER_RESPONSE must not estimate via mtimeMs');
      assert.equal(pass3.totalApiDurationMs, 0);

      // Pass 4: reads Line 4 (GENERIC) -> settles Line 3 forward (50 tok/s, 8000ms)
      const pass4 = await parseTranscript(txPath, budgetDataDir, undefined, { timeBudgetMs: 1_500, now: makeOneLineClock() });
      assert.equal(pass4.steps, 4);
      assert.equal(pass4.transcriptOutputSpeed, 50);
      assert.equal(pass4.totalApiDurationMs, 8_000);

      // Pass 5: reads final Line 5 (EOF) -> settles tail plain-text PLANNER_RESPONSE via mtimeMs and matches full scan identically
      const pass5 = await parseTranscript(txPath, budgetDataDir, undefined, { timeBudgetMs: 1_500, now: makeOneLineClock() });
      const cursorFinal = JSON.parse(fs.readFileSync(cursorFile, 'utf8'));
      assert.equal(cursorFinal.offset, totalSize);
      assert.deepEqual(pass5, expected);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('cost, daily-cost (calendar weeklyCostPeriod), speed, usage-pace, external-usage', () => {
  test('computes native and token-estimated costs + honors calendar weeklyCostPeriod reset boundaries', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cost-test-'));
    try {
      const dataDir = path.join(tmp, 'data');
      assert.equal(getSessionCostUsd({ cost: { total_cost_usd: 1.23 } }, undefined), 1.23);
      assert.ok((calculateTokenCost('claude-sonnet-4-6', { input_tokens: 1_000_000, output_tokens: 0, cache_read_input_tokens: 0 }) ?? 0) > 2.5);

      const monMorning = Date.parse('2026-11-16T08:00:00');
      const r1 = getCostTotals(
        { session_id: 's1', cost: { total_cost_usd: 2.0 } },
        { weeklyCostPeriod: 'monday' },
        { dataDir: () => dataDir, now: () => monMorning },
      );
      assert.equal(r1?.todayUsd, 0);

      const t1 = getCostTotals(
        { session_id: 's1', cost: { total_cost_usd: 5.5 } },
        { weeklyCostPeriod: 'monday' },
        { dataDir: () => dataDir, now: () => monMorning + 60_000 },
      );
      assert.equal(t1?.todayUsd, 3.5);
      assert.equal(t1?.weekUsd, 3.5);

      // Next Monday resets previous week's $3.50 balance when tracking a new session spend!
      const nextMon = Date.parse('2026-11-23T09:00:00');
      getCostTotals(
        { session_id: 's2', cost: { total_cost_usd: 0 } },
        { weeklyCostPeriod: 'monday' },
        { dataDir: () => dataDir, now: () => nextMon },
      );
      const w2 = getCostTotals(
        { session_id: 's2', cost: { total_cost_usd: 1.0 } },
        { weeklyCostPeriod: 'monday' },
        { dataDir: () => dataDir, now: () => nextMon + 60_000 },
      );
      assert.equal(w2?.weekUsd, 1.0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('computes speed delta, usage pace warnings, and external usage snapshot R/W', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'speed-ext-'));
    try {
      const dataDir = path.join(tmp, 'data');
      const baseStdin = {
        transcript_path: '/tmp/tx.jsonl',
        cost: { total_api_duration_ms: 1000 },
        context_window: { current_usage: { input_tokens: 10, output_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } },
      };
      assert.equal(getOutputSpeed(baseStdin, dataDir), null);
      const speed2 = getOutputSpeed({
        ...baseStdin,
        cost: { total_api_duration_ms: 3000 },
        context_window: { current_usage: { input_tokens: 10, output_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 1 } },
      }, dataDir);
      assert.equal(speed2, 50);

      // Antigravity path (no native total_api_duration_ms): ignores stale speed-cache, immune to PTY clobbering, never writes speed-cache
      const agyTxPath = path.join(tmp, 'agy-tx.jsonl');
      const dirtyDataDir = path.join(tmp, 'agy-dirty-data');
      const dirtyCacheDir = path.join(dirtyDataDir, 'speed-cache');
      fs.mkdirSync(dirtyCacheDir, { recursive: true });
      const agyCacheKey = createHash('sha256').update(path.resolve(agyTxPath)).digest('hex');
      const dirtyCacheFile = path.join(dirtyCacheDir, `${agyCacheKey}.json`);
      const poisonedCache = JSON.stringify({ apiDurationMs: 19_000, usageKey: '1000:2772:0:0', speed: 2772 });
      fs.writeFileSync(dirtyCacheFile, poisonedCache);

      const agyStdin = {
        transcript_path: agyTxPath,
        context_window: { current_usage: { input_tokens: 1000, output_tokens: 2772, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } },
      };
      const agyTx1 = {
        tools: [],
        skills: [],
        mcpServers: [],
        mcpErrors: [],
        agents: [],
        todos: [],
        totalApiDurationMs: 19_000,
        transcriptOutputSpeed: 145.89,
        lastTurnUsage: { inputTokens: 1000, outputTokens: 2772, cacheCreationTokens: 0, cacheReadTokens: 0 },
      };
      assert.equal(getOutputSpeed(agyStdin, dirtyDataDir, agyTx1), 145.89);

      // Simulate PTY idle redraw with stale stdin + updated transcript speed (and higher totalApiDurationMs)
      const agyTx2 = { ...agyTx1, totalApiDurationMs: 25_000, transcriptOutputSpeed: 88.5 };
      assert.equal(getOutputSpeed(agyStdin, dirtyDataDir, agyTx2), 88.5);
      // Poisoned speed-cache file was not touched/rewritten
      assert.equal(fs.readFileSync(dirtyCacheFile, 'utf8'), poisonedCache);

      // Invalid transcriptOutputSpeed values yield null and clean dataDir never creates speed-cache
      const cleanAgyDataDir = path.join(tmp, 'agy-clean-data');
      assert.equal(getOutputSpeed(agyStdin, cleanAgyDataDir, { ...agyTx1, transcriptOutputSpeed: 0 }), null);
      assert.equal(getOutputSpeed(agyStdin, cleanAgyDataDir, { ...agyTx1, transcriptOutputSpeed: Number.NaN }), null);
      assert.equal(getOutputSpeed(agyStdin, cleanAgyDataDir, { ...agyTx1, transcriptOutputSpeed: undefined }), null);
      assert.equal(fs.existsSync(path.join(cleanAgyDataDir, 'speed-cache')), false);

      const now = Date.parse('2026-11-18T12:00:00Z');
      // 4h elapsed in 5h window? No, 1h elapsed (resets in 4h) and 80% used -> projected 400% (critical!)
      const paces = resolveUsagePaces(
        { fiveHour: 80, sevenDay: 10, fiveHourResetAt: new Date(now + 4 * 3600_000), sevenDayResetAt: new Date(now + 6 * 86400_000) },
        [],
        { usagePace: true },
        now,
      );
      assert.equal(paces.fiveHour, 'critical');
      assert.equal(paces.alert, true);

      const cfg = mergeConfig({ display: { externalUsageFreshnessMs: 60_000 } });
      const snap = externalUsageSnapshot({ text: null, mtimeMs: null }, { fiveHour: 30, sevenDay: 12, fiveHourResetAt: new Date(now + 3600_000), sevenDayResetAt: null }, now);
      assert.ok(snap);
      const parsedExt = getUsageFromExternalSnapshot(JSON.stringify(snap), cfg, now + 1000);
      assert.equal(parsedExt?.fiveHour, 30);
      assert.equal(getUsageFromExternalSnapshot(JSON.stringify(snap), cfg, now + 120_000), null);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('prunes speed-cache to 32 newest session files, sweeps stale .tmp files while preserving active .tmp, and cleans own .tmp on failure', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'speed-prune-'));
    try {
      const dataDir = path.join(tmp, 'data');
      const cacheDir = path.join(dataDir, 'speed-cache');
      fs.mkdirSync(cacheDir, { recursive: true });

      const nowMs = Date.now();
      const staleTmp = path.join(cacheDir, 'stale.json.12345.1000.tmp');
      const activeTmp = path.join(cacheDir, 'active.json.12345.2000.tmp');
      fs.writeFileSync(staleTmp, '{}');
      fs.writeFileSync(activeTmp, '{}');
      const staleDate = new Date(nowMs - 120_000);
      const activeDate = new Date(nowMs - 5_000);
      fs.utimesSync(staleTmp, staleDate, staleDate);
      fs.utimesSync(activeTmp, activeDate, activeDate);

      // Write 36 distinct sessions with monotonically increasing mtimes
      const sessionFiles = [];
      const baseTime = nowMs - 60_000;
      for (let i = 0; i < 36; i++) {
        const txPath = path.join(tmp, `session-${String(i).padStart(2, '0')}.jsonl`);
        const key = createHash('sha256').update(path.resolve(txPath)).digest('hex');
        const cacheFile = path.join(cacheDir, `${key}.json`);
        sessionFiles.push(cacheFile);

        getOutputSpeed({
          transcript_path: txPath,
          cost: { total_api_duration_ms: 1000 + i },
          context_window: { current_usage: { input_tokens: 10, output_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } },
        }, dataDir);

        const ts = new Date(baseTime + i * 1_000);
        fs.utimesSync(cacheFile, ts, ts);
      }

      const remainingJson = fs.readdirSync(cacheDir).filter((f) => f.endsWith('.json'));
      assert.equal(remainingJson.length, 32, `expected 32 speed-cache json files, got ${remainingJson.length}`);
      // Oldest 4 evicted, newest 32 kept
      for (let i = 0; i < 4; i++) {
        assert.equal(fs.existsSync(sessionFiles[i]), false, `expected oldest session ${i} to be pruned`);
      }
      for (let i = 4; i < 36; i++) {
        assert.equal(fs.existsSync(sessionFiles[i]), true, `expected recent session ${i} to be retained`);
      }
      // Stale .tmp removed, active .tmp preserved
      assert.equal(fs.existsSync(staleTmp), false, 'stale .tmp (>60s) must be swept');
      assert.equal(fs.existsSync(activeTmp), true, 'active .tmp (<60s) must be preserved');

      // Write failure cleans up its own .tmp without throwing
      const failTx = path.join(tmp, 'fail-session.jsonl');
      const failKey = createHash('sha256').update(path.resolve(failTx)).digest('hex');
      const failTargetAsDir = path.join(cacheDir, `${failKey}.json`);
      fs.mkdirSync(failTargetAsDir, { recursive: true });
      getOutputSpeed({
        transcript_path: failTx,
        cost: { total_api_duration_ms: 2000 },
        context_window: { current_usage: { input_tokens: 10, output_tokens: 50, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } },
      }, dataDir);
      const leakedTmps = fs.readdirSync(cacheDir).filter((f) => f.startsWith(`${failKey}.json`) && f.endsWith('.tmp'));
      assert.deepEqual(leakedTmps, [], 'failed writeState must clean up its own .tmp file');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('pruneSpeedCache preserves newly written keepFile under clock rollback and ignores .json subdirectories', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'speed-rollback-'));
    try {
      const dataDir = path.join(tmp, 'data');
      const cacheDir = path.join(dataDir, 'speed-cache');
      fs.mkdirSync(cacheDir, { recursive: true });

      const nowMs = Date.now();
      // Pre-seed 33 older cache files whose mtimes are in the future (simulates NTP clock rollback)
      const futureFiles = [];
      for (let i = 0; i < 33; i++) {
        const f = path.join(cacheDir, `future-${String(i).padStart(2, '0')}.json`);
        fs.writeFileSync(f, JSON.stringify({ apiDurationMs: 1000, usageKey: '1:1:0:0', speed: null }));
        const futureTs = new Date(nowMs + 10_000 + i * 1_000);
        fs.utimesSync(f, futureTs, futureTs);
        futureFiles.push(f);
      }

      // Also place a subdirectory ending with .json that must be ignored rather than stat-counted or removed
      const jsonSubdir = path.join(cacheDir, 'unrelated-dir.json');
      fs.mkdirSync(jsonSubdir, { recursive: true });

      const currentTx = path.join(tmp, 'current-session.jsonl');
      const currentKey = createHash('sha256').update(path.resolve(currentTx)).digest('hex');
      const currentCacheFile = path.join(cacheDir, `${currentKey}.json`);

      getOutputSpeed({
        transcript_path: currentTx,
        cost: { total_api_duration_ms: 1500 },
        context_window: { current_usage: { input_tokens: 10, output_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } },
      }, dataDir);

      // Newly written file has mtime ~= nowMs (< all 33 future files), yet MUST be preserved via keepFile
      assert.equal(fs.existsSync(currentCacheFile), true, 'newly written session file must be exempt from pruning under clock rollback');
      assert.equal(fs.existsSync(jsonSubdir) && fs.statSync(jsonSubdir).isDirectory(), true, '.json subdirectory must be ignored');

      const remainingRegularFiles = fs.readdirSync(cacheDir)
        .map((name) => path.join(cacheDir, name))
        .filter((full) => full.endsWith('.json') && fs.statSync(full).isFile());
      assert.equal(remainingRegularFiles.length, 32, `expected 32 regular .json files, got ${remainingRegularFiles.length}`);
      // Two oldest future files (index 0, 1) evicted; indices 2..32 (31 files) + currentCacheFile (1 file) = 32
      assert.equal(fs.existsSync(futureFiles[0]), false, 'oldest non-keep file 0 must be evicted');
      assert.equal(fs.existsSync(futureFiles[1]), false, 'second oldest non-keep file 1 must be evicted');
      assert.equal(fs.existsSync(futureFiles[2]), true, 'third oldest file 2 must be retained');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('vcs (git/jj), auth, agy-quota, and config-reader', () => {
  test('parses git porcelain v2 + numstat + github branch URLs and jj status', async () => {
    const porcelain = '# branch.head feat/test\u0000# branch.ab +2 -1\u00001 .M N... 100644 100644 100644 h1 h2 src/a.ts\u0000? untracked.txt\u0000';
    const numstat = '5\t2\tsrc/a.ts\u0000';
    const git = await getGitStatus(async ([probe]) => {
      if (probe === 'git.status') return { 'git.status': { stdout: porcelain } };
      if (probe === 'git.numstat') return { 'git.numstat': { stdout: numstat } };
      return {};
    }, { lineDiffs: true, repo: { host: 'github.com', owner: 'yuwenlong', name: 'agy-hud' } });
    assert.equal(git?.branch, 'feat/test');
    assert.equal(git?.ahead, 2);
    assert.equal(git?.lineDiff?.added, 5);
    assert.match(git?.branchUrl ?? '', /https:\/\/github\.com\/yuwenlong\/agy-hud\/tree\/feat\/test/);
    assert.equal(parseNumstat('-\t-\tbin.png\u0000').size, 0);

    const jj = await getJjStatus(async () => ({ jj: 'abc\u001fmain\u001f1\u001f0\n' }));
    assert.deepEqual(jj, { branch: 'main', isDirty: true, ahead: 0, behind: 0, vcs: 'jj', conflict: false });
  });

  test('auth, agy-quota merge + UsageData conversion, and config-reader counts work seamlessly', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'auth-cfg-'));
    try {
      const derived = deriveAuthInfo({ oauthAccount: { organizationType: 'claude_max', organizationRateLimitTier: 'tier_20x', emailAddress: 'alice@example.com' } }, {});
      assert.equal(derived.method, 'Claude Max 20x');
      assert.equal(formatAuthSegment(derived, { showAuth: true, showAuthUser: true, authUserLength: 3 }), 'Claude Max 20x · ali…');

      const probe = mergeAgyQuotaProbe(null, {
        model: { id: 'gemini-3-pro' },
        quota: { 'gemini-5h': { remaining_fraction: 0.75, reset_time: '2026-11-18T14:00:00Z' } },
      }, Date.parse('2026-11-18T12:00:00Z'));
      const usage = agyQuotaToUsageData(probe, { model: { id: 'gemini-3-pro' } }, Date.parse('2026-11-18T12:00:00Z'));
      assert.equal(usage?.fiveHour, 25);

      const argonProbe = mergeAgyQuotaProbe(null, {
        model: { id: 'gemini-4-argon-medium', display_name: 'Gemini 4 Argon (Medium)' },
        quota: {
          'gemini-5h': { remaining_fraction: 1, reset_time: '2026-11-18T17:00:00Z' },
          'gemini-weekly': { remaining_fraction: 0.6063206, reset_time: '2026-11-25T02:14:46Z' },
          'gemini-argon-wtu-weekly': { remaining_fraction: 1, reset_time: '2026-11-25T14:13:08Z' },
        },
      }, Date.parse('2026-11-18T12:00:00Z'));
      const argonUsage = agyQuotaToUsageData(argonProbe, {
        model: { id: 'gemini-4-argon-medium', display_name: 'Gemini 4 Argon (Medium)' },
      }, Date.parse('2026-11-18T12:00:00Z'));
      assert.equal(argonUsage?.fiveHour, null);
      assert.equal(argonUsage?.sevenDay, 0);
      assert.equal(argonUsage?.sevenDayRemainingExact, 100);
      assert.equal(argonUsage?.sevenDayLabel, 'Argon 7d');

      const agentsMd = path.join(tmp, 'AGENTS.md');
      fs.writeFileSync(agentsMd, '# rules');
      const rulesDir = path.join(tmp, '.gemini', 'rules');
      fs.mkdirSync(rulesDir, { recursive: true });
      fs.writeFileSync(path.join(rulesDir, 'a.md'), 'r');
      const agyMcp = path.join(tmp, 'agy_mcp.json');
      fs.writeFileSync(agyMcp, JSON.stringify({ mcpServers: { codegraph: {}, tavily: {} } }));
      const hookFile = path.join(tmp, 'hooks.json');
      fs.writeFileSync(hookFile, JSON.stringify({ 'rtk-rewrite': { enabled: true } }));

      const agyConfigAgents = path.join(tmp, '.gemini', 'config', 'agents');
      fs.mkdirSync(path.join(agyConfigAgents, 'reviewer'), { recursive: true });
      fs.mkdirSync(path.join(agyConfigAgents, 'worker'), { recursive: true });
      fs.writeFileSync(path.join(agyConfigAgents, 'reviewer', 'agent.md'), '# reviewer');
      fs.writeFileSync(path.join(agyConfigAgents, 'worker', 'agent.md'), '# worker');
      const claudeAgents = path.join(tmp, '.claude', 'agents');
      fs.mkdirSync(claudeAgents, { recursive: true });
      fs.writeFileSync(path.join(claudeAgents, 'reviewer.md'), '# duplicate name');

      const c = countConfigs({
        user: {
          claudeMd: path.join(tmp, 'x'), geminiMd: path.join(tmp, 'y'), rules: path.join(tmp, 'z'), agyRules: path.join(tmp, 'w'),
          agents: claudeAgents, agyConfigAgents,
          settings: path.join(tmp, 's'), agySettings: path.join(tmp, 'as'), agyMcpConfig: agyMcp, agyHookFiles: [hookFile],
        },
        project: {
          claudeMd: path.join(tmp, 'no1'), localMd: path.join(tmp, 'no2'), agentsMd, geminiMd: path.join(tmp, 'no3'), memoryMd: path.join(tmp, 'no4'),
          mcpJson: path.join(tmp, '.mcp.json'), localAgyHudConfig: path.join(tmp, 'no5'), dotClaudeMd: null, dotLocalMd: path.join(tmp, 'no6'),
          rules: null, geminiRules: rulesDir, agentsRules: path.join(tmp, 'ar'), cursorRules: path.join(tmp, 'cr'), githubRules: path.join(tmp, 'gr'),
          settings: null, localSettings: path.join(tmp, 'ls'),
        },
        projectMemory: null,
        claudeJson: path.join(tmp, 'cj'),
      });
      assert.equal(c.claudeMdCount, 1);
      assert.equal(c.memoryLabelName, 'AGENTS.md');
      assert.equal(c.rulesCount, 1);
      assert.equal(c.mcpCount, 2);
      assert.equal(c.hooksCount, 1);
      assert.equal(c.agentsCount, 2);

      // When user has ~/.gemini/GEMINI.md + ~/.claude/CLAUDE.md and project has no memory files, GEMINI.md label wins
      const userClaudeMd = path.join(tmp, 'CLAUDE.md');
      const userGeminiMd = path.join(tmp, 'GEMINI.md');
      fs.writeFileSync(userClaudeMd, '# c');
      fs.writeFileSync(userGeminiMd, '# g');
      const cGem = countConfigs({
        user: {
          claudeMd: userClaudeMd, geminiMd: userGeminiMd, rules: path.join(tmp, 'z'), agyRules: path.join(tmp, 'w'),
          agyConfigAgents, settings: path.join(tmp, 's'), agySettings: path.join(tmp, 'as'),
        },
        project: {
          claudeMd: path.join(tmp, 'no1'), localMd: path.join(tmp, 'no2'), agentsMd: path.join(tmp, 'no0'), geminiMd: path.join(tmp, 'no3'), memoryMd: path.join(tmp, 'no4'),
          mcpJson: path.join(tmp, '.mcp.json'), localAgyHudConfig: path.join(tmp, 'no5'), dotClaudeMd: null, dotLocalMd: path.join(tmp, 'no6'),
          rules: null, geminiRules: path.join(tmp, 'no7'), agentsRules: path.join(tmp, 'ar'), cursorRules: path.join(tmp, 'cr'), githubRules: path.join(tmp, 'gr'),
          settings: null, localSettings: path.join(tmp, 'ls'),
        },
        projectMemory: null,
        claudeJson: path.join(tmp, 'cj'),
      });
      assert.equal(cGem.claudeMdCount, 2);
      assert.equal(cGem.memoryLabelName, 'GEMINI.md');
      assert.equal(cGem.agentsCount, 2);
      assert.equal(readAuthInfo(path.join(tmp, 'missing'), { email: 'bob@example.com', tier: 'Pro' }).email, 'bob@example.com');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
