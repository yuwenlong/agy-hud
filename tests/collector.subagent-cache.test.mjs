import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { discoverAgySubagentTranscripts, logicPaths, readGrants, stripLogic } from '../collector.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

function createSubagentFile(configDir, id) {
  const file = path.join(configDir, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{"type":"PLANNER_RESPONSE"}\n');
  return fs.realpathSync(file);
}

describe('collector / subagent map cache, stripLogic tmp guard & version sync', () => {
  test('discoverAgySubagentTranscripts caches by (realpath, ino, size) and scans incremental slice on append', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-collector-cache-'));
    try {
      const configDir = path.join(tmp, 'config');
      const dataDir = path.join(tmp, 'data');
      const transcriptPath = path.join(tmp, 'main-transcript.jsonl');

      const id1 = 'subagent-alpha-1111';
      const id2 = 'subagent-bravo-2222';
      const id3 = 'subagent-charlie-3333';
      const sub1 = createSubagentFile(configDir, id1);

      // Pad past 512 bytes so the overlap window [cachedSize - 512 .. size] excludes the beginning
      const initialLine = JSON.stringify({
        type: 'GENERIC',
        content: `Launched subagent conversationId: ${id1} and conversation://${id3}`,
      });
      const padding = JSON.stringify({ type: 'GENERIC', content: 'x'.repeat(800) });
      fs.writeFileSync(transcriptPath, `${initialLine}\n${padding}\n`);

      // 1. Cold scan populates dataDir/agy-subagent-map.json (id3 not materialized yet)
      const first = discoverAgySubagentTranscripts(configDir, transcriptPath, dataDir);
      assert.equal(first[id1], sub1);
      assert.equal(first[id3], undefined);
      const mapFile = path.join(dataDir, 'agy-subagent-map.json');
      assert.equal(fs.existsSync(mapFile), true);

      // 2. Unchanged (realpath, ino, size) skips reading transcript, yet still re-checks disk candidates
      const sub2 = createSubagentFile(configDir, id2);
      const sub3 = createSubagentFile(configDir, id3);
      const origSize = fs.statSync(transcriptPath).size;
      // Overwrite first bytes in-place (preserving ino & size) to prove read/regex are skipped on cache hit
      const fd = fs.openSync(transcriptPath, 'r+');
      try {
        const blank = Buffer.alloc(initialLine.length, ' ');
        fs.writeSync(fd, blank, 0, blank.length, 0);
      } finally {
        fs.closeSync(fd);
      }
      assert.equal(fs.statSync(transcriptPath).size, origSize);

      const second = discoverAgySubagentTranscripts(configDir, transcriptPath, dataDir);
      assert.equal(second[id1], sub1, 'cache hit must preserve cached id without re-reading file');
      assert.equal(second[id3], sub3, 'cache hit must still re-check candidate files on disk');

      // 3. Append on same inode only scans [cachedSize - 512 .. size], keeping cached id1 and finding new id2
      fs.appendFileSync(transcriptPath, `${JSON.stringify({ type: 'GENERIC', content: `conversation://${id2}` })}\n`);
      const third = discoverAgySubagentTranscripts(configDir, transcriptPath, dataDir);
      assert.equal(third[id1], sub1);
      assert.equal(third[id2], sub2);

      // 4. Missing dataDir or unwritable/failing cache path falls back gracefully without leaving .tmp
      const unwritableDataDir = path.join(tmp, 'not-a-dir');
      fs.writeFileSync(unwritableDataDir, 'blocker');
      const badCacheDataDir = path.join(tmp, 'bad-cache-dir');
      fs.mkdirSync(path.join(badCacheDataDir, 'agy-subagent-map.json'), { recursive: true });
      const fallbackNoDir = discoverAgySubagentTranscripts(configDir, transcriptPath);
      const fallbackBadDir = discoverAgySubagentTranscripts(configDir, transcriptPath, unwritableDataDir);
      const fallbackRenameFail = discoverAgySubagentTranscripts(configDir, transcriptPath, badCacheDataDir);
      assert.equal(fallbackNoDir[id2], sub2);
      assert.equal(fallbackBadDir[id2], sub2);
      assert.equal(fallbackRenameFail[id2], sub2);
      assert.equal(fs.readdirSync(tmp).some((f) => f.endsWith('.tmp')), false);
      assert.equal(fs.readdirSync(badCacheDataDir).some((f) => f.endsWith('.tmp')), false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('logicPaths passes paths.dataDir into discoverAgySubagentTranscripts', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-logic-paths-'));
    try {
      const configDir = path.join(tmp, 'config');
      const dataDir = path.join(tmp, 'data');
      const transcriptPath = path.join(tmp, 'main.jsonl');
      const id = 'subagent-logic-9999';
      const subFile = createSubagentFile(configDir, id);
      fs.writeFileSync(transcriptPath, `{"conversationId":"${id}"}\n`);

      const out = logicPaths(
        {
          home: tmp,
          configDir,
          claudeConfigDir: path.join(tmp, '.claude'),
          hudDir: path.join(tmp, 'hud'),
          claudeJson: path.join(tmp, '.claude.json'),
          dataDir,
          strippedDir: path.join(tmp, 'stripped'),
          configPath: path.join(tmp, 'config.json'),
          overridePath: path.join(tmp, 'override.json'),
          legacyConfigPath: path.join(tmp, 'legacy.json'),
          heartbeat: path.join(tmp, 'heartbeat.json'),
        },
        { transcript_path: transcriptPath },
      );

      assert.equal(out.agySubagentTranscripts[id], subFile);
      assert.equal(fs.existsSync(path.join(dataDir, 'agy-subagent-map.json')), true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('discoverAgySubagentTranscripts orders duplicate IDs by latest offset, ignores missing bogus IDs before slicing, and clears cache when truncated', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-collector-order-'));
    try {
      const configDir = path.join(tmp, 'config');
      const dataDir = path.join(tmp, 'data');
      const transcriptPath = path.join(tmp, 'main.jsonl');

      const realIds = Array.from({ length: 65 }, (_, i) => `subagent-real-${String(i).padStart(2, '0')}`);
      const subFiles = Object.fromEntries(realIds.map((id) => [id, createSubagentFile(configDir, id)]));

      // Mention all 65 real IDs, mention real-00 again later (moves to tail so real-01 is evicted instead of real-00),
      // then append 25 bogus conversation:// IDs that do NOT exist on disk.
      const lines = [
        ...realIds.map((id) => JSON.stringify({ type: 'GENERIC', content: `conversation://${id}` })),
        JSON.stringify({ type: 'GENERIC', content: `Re-referencing conversation://${realIds[0]} later in session` }),
        ...Array.from({ length: 25 }, (_, i) => JSON.stringify({ type: 'GENERIC', content: `conversation://bogus-id-${i}` })),
      ];
      fs.writeFileSync(transcriptPath, `${lines.join('\n')}\n`);

      const mapped = discoverAgySubagentTranscripts(configDir, transcriptPath, dataDir);
      assert.equal(Object.keys(mapped).length, 64, 'should keep 64 real existing subagents despite 25 trailing bogus IDs');
      assert.equal(mapped[realIds[0]], subFiles[realIds[0]], 'repeated real-00 moved to tail and must not be evicted');
      assert.equal(mapped[realIds[1]], undefined, 'real-01 is now oldest after real-00 moved to tail and gets evicted');
      assert.equal(mapped[realIds[64]], subFiles[realIds[64]]);

      // Truncate transcript to 0 bytes -> clears stale cache file and returns {}
      fs.truncateSync(transcriptPath, 0);
      const afterTruncate = discoverAgySubagentTranscripts(configDir, transcriptPath, dataDir);
      assert.deepEqual(afterTruncate, {});
      assert.equal(fs.existsSync(path.join(dataDir, 'agy-subagent-map.json')), false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('stripLogic skips recent .tmp files (<60s) and removes stale .tmp and obsolete files', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-strip-tmp-'));
    try {
      const strippedDir = path.join(tmp, 'stripped');
      fs.mkdirSync(strippedDir, { recursive: true });

      const now = Date.now();
      const recentTmp = path.join(strippedDir, 'concurrent.1234.tmp');
      fs.writeFileSync(recentTmp, '// active');
      fs.utimesSync(recentTmp, new Date(now - 5_000), new Date(now - 5_000));

      const staleTmp = path.join(strippedDir, 'stale.5678.tmp');
      fs.writeFileSync(staleTmp, '// stale');
      fs.utimesSync(staleTmp, new Date(now - 120_000), new Date(now - 120_000));

      const obsoleteJs = path.join(strippedDir, 'old-hash.js');
      fs.writeFileSync(obsoleteJs, '// old');

      const res = stripLogic(strippedDir, ROOT);
      assert.ok(res);
      assert.equal(fs.existsSync(recentTmp), true, 'recent .tmp must not be removed by concurrent stripLogic');
      assert.equal(fs.existsSync(staleTmp), false, 'stale .tmp (>60s) must be removed');
      assert.equal(fs.existsSync(obsoleteJs), false, 'obsolete .js must be removed');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('logicPaths discovers and grants only verified single todo/task.md files from write/edit tools', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-todo-grants-'));
    try {
      const home = path.join(tmp, 'home');
      const configDir = path.join(home, '.gemini', 'antigravity-cli');
      const dataDir = path.join(configDir, 'agy-hud', 'data');
      const cwd = path.join(home, 'workspace', 'repo');
      const convId = 'conv-todo-12345678';
      const convBrainDir = path.join(configDir, 'brain', convId);
      const homeAiTasksDir = path.join(home, 'ai-tasks');
      const forbiddenDir = path.join(home, 'secret-vault');

      fs.mkdirSync(cwd, { recursive: true });
      fs.mkdirSync(path.join(convBrainDir, '.system_generated', 'logs'), { recursive: true });
      fs.mkdirSync(homeAiTasksDir, { recursive: true });
      fs.mkdirSync(forbiddenDir, { recursive: true });

      const cwdTodo = path.join(cwd, 'ai-tasks', 'todo.md');
      fs.mkdirSync(path.dirname(cwdTodo), { recursive: true });
      fs.writeFileSync(cwdTodo, '- [ ] task 1\n');

      const brainTask = path.join(convBrainDir, 'task.md');
      fs.writeFileSync(brainTask, '- [x] task 2\n');

      const homeTodo = path.join(homeAiTasksDir, 'todo.md');
      fs.writeFileSync(homeTodo, '- [/] task 3\n');

      const readOnlyTodo = path.join(cwd, 'readonly-todo.md');
      fs.writeFileSync(readOnlyTodo, '- [ ] should not be granted via read_file\n');

      const outsideTodo = path.join(forbiddenDir, 'todo.md');
      fs.writeFileSync(outsideTodo, '- [ ] outside safe roots\n');

      const secretToken = path.join(configDir, 'antigravity-oauth-token');
      fs.writeFileSync(secretToken, 'SECRET');
      const symlinkTodo = path.join(cwd, 'evil-todo.md');
      try {
        fs.symlinkSync(secretToken, symlinkTodo);
      } catch {}

      const transcriptPath = path.join(convBrainDir, '.system_generated', 'logs', 'transcript.jsonl');
      const lines = [
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          tool_calls: [
            { name: 'write_file', args: { Path: JSON.stringify(cwdTodo), Content: '"- [ ] task 1"' } },
            { name: 'replace_file_content', args: { TargetFile: brainTask, TargetContent: 'a', ReplacementContent: 'b' } },
            { name: 'edit_file', args: { path: homeTodo, Target: 'a', Replacement: 'b' } },
            { name: 'read_file', args: { Path: readOnlyTodo } },
            { name: 'write_file', args: { Path: outsideTodo, Content: '"- [ ] no"' } },
            { name: 'edit_file', args: { file_path: symlinkTodo, Target: 'a', Replacement: 'b' } },
          ],
        }),
      ];
      fs.writeFileSync(transcriptPath, `${lines.join('\n')}\n`);

      const named = logicPaths(
        {
          home,
          configDir,
          claudeConfigDir: path.join(home, '.claude'),
          hudDir: path.join(configDir, 'agy-hud'),
          claudeJson: path.join(home, '.claude.json'),
          dataDir,
          strippedDir: path.join(configDir, 'agy-hud', 'stripped'),
          configPath: path.join(configDir, 'agy-hud', 'config.json'),
          overridePath: path.join(configDir, 'agy-hud.json'),
          legacyConfigPath: path.join(configDir, 'legacy.json'),
          heartbeat: path.join(configDir, 'agy-hud', 'heartbeat.json'),
        },
        { cwd, conversation_id: convId, transcript_path: transcriptPath },
      );

      assert.deepEqual(named.todoFiles, [
        fs.realpathSync(cwdTodo),
        fs.realpathSync(brainTask),
        fs.realpathSync(homeTodo),
      ]);
      const grants = readGrants(ROOT, named);
      assert.equal(grants.includes(fs.realpathSync(cwdTodo)), true);
      assert.equal(grants.includes(fs.realpathSync(brainTask)), true);
      assert.equal(grants.includes(fs.realpathSync(homeTodo)), true);
      assert.equal(grants.includes(path.dirname(fs.realpathSync(cwdTodo))), false, 'must never grant parent directory');
      assert.equal(grants.includes(fs.realpathSync(readOnlyTodo)), false, 'must never grant read_file todo.md');
      assert.equal(grants.includes(fs.realpathSync(outsideTodo)), false, 'must reject todo.md outside safe roots');
      assert.equal(grants.includes(fs.realpathSync(secretToken)), false, 'must reject symlink resolving to non-todo file');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('logicPaths and readGrants reject escaped project rule/agent symlinks while keeping in-repo dirs', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-project-grants-'));
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    try {
      const home = path.join(tmp, 'home');
      const configDir = path.join(home, '.gemini', 'antigravity-cli');
      const claudeConfigDir = path.join(home, '.claude');
      const cwd = path.join(tmp, 'workspace', 'repo');
      const outsideSecret = path.join(tmp, 'outside-secret');
      const outsideRules = path.join(outsideSecret, 'rules');
      const outsideAgents = path.join(outsideSecret, 'agents');

      fs.mkdirSync(configDir, { recursive: true });
      fs.mkdirSync(claudeConfigDir, { recursive: true });
      fs.mkdirSync(outsideRules, { recursive: true });
      fs.mkdirSync(outsideAgents, { recursive: true });
      fs.writeFileSync(path.join(configDir, 'antigravity-oauth-token'), '{"access_token":"secret"}');

      const realGeminiRules = path.join(cwd, '.gemini', 'rules');
      const realAgentsAgents = path.join(cwd, '.agents', 'agents');
      const sharedInRepoRules = path.join(cwd, 'shared-rules');
      fs.mkdirSync(realGeminiRules, { recursive: true });
      fs.mkdirSync(realAgentsAgents, { recursive: true });
      fs.mkdirSync(sharedInRepoRules, { recursive: true });
      fs.mkdirSync(path.join(cwd, '.cursor'), { recursive: true });
      fs.mkdirSync(path.join(cwd, '.claude'), { recursive: true });
      fs.mkdirSync(path.join(cwd, '.github'), { recursive: true });
      fs.mkdirSync(path.join(cwd, '.agents'), { recursive: true });

      const cursorRulesLink = path.join(cwd, '.cursor', 'rules');
      const claudeAgentsLink = path.join(cwd, '.claude', 'agents');
      const githubRulesLink = path.join(cwd, '.github', 'rules');
      const inRepoRulesLink = path.join(cwd, '.agents', 'rules');

      fs.symlinkSync(outsideRules, cursorRulesLink, linkType);
      fs.symlinkSync(outsideAgents, claudeAgentsLink, linkType);
      fs.symlinkSync(configDir, githubRulesLink, linkType);
      fs.symlinkSync(sharedInRepoRules, inRepoRulesLink, linkType);

      const paths = {
        home,
        configDir,
        claudeConfigDir,
        hudDir: path.join(configDir, 'agy-hud'),
        claudeJson: path.join(home, '.claude.json'),
        dataDir: path.join(configDir, 'agy-hud', 'data'),
        strippedDir: path.join(configDir, 'agy-hud', 'stripped'),
        configPath: path.join(configDir, 'agy-hud', 'config.json'),
        overridePath: path.join(configDir, 'agy-hud.json'),
        legacyConfigPath: path.join(configDir, 'legacy.json'),
        heartbeat: path.join(configDir, 'agy-hud', 'heartbeat.json'),
      };

      const named = logicPaths(paths, { cwd });
      assert.equal(named.project.cursorRules, null, 'escaped .cursor/rules symlink must be nulled');
      assert.equal(named.project.agents, null, 'escaped .claude/agents symlink must be nulled');
      assert.equal(named.project.githubRules, null, 'escaped .github/rules symlink must be nulled');
      assert.equal(named.project.rules, null, 'non-existent .claude/rules must be nulled');
      assert.equal(named.project.geminiAgents, null, 'non-existent .gemini/agents must be nulled');
      assert.equal(named.project.geminiRules, realGeminiRules);
      assert.equal(named.project.agentsAgents, realAgentsAgents);
      assert.equal(named.project.agentsRules, inRepoRulesLink);

      const grants = readGrants(ROOT, named);
      assert.equal(grants.includes(fs.realpathSync(realGeminiRules)), true);
      assert.equal(grants.includes(fs.realpathSync(realAgentsAgents)), true);
      assert.equal(grants.includes(fs.realpathSync(sharedInRepoRules)), true);

      for (const forbidden of [
        cursorRulesLink,
        claudeAgentsLink,
        githubRulesLink,
        outsideRules,
        outsideAgents,
        configDir,
        fs.realpathSync(outsideRules),
        fs.realpathSync(outsideAgents),
        fs.realpathSync(configDir),
        path.join(cwd, '.claude', 'rules'),
        path.join(cwd, '.gemini', 'agents'),
      ]) {
        assert.equal(grants.includes(forbidden), false, `must not grant ${forbidden}`);
      }

      // Direct readGrants defense-in-depth when caller passes self-constructed named.project
      const forgedNamed = {
        project: {
          claudeMd: path.join(cwd, 'CLAUDE.md'),
          cursorRules: cursorRulesLink,
          agents: claudeAgentsLink,
          geminiRules: realGeminiRules,
        },
      };
      const forgedGrants = readGrants(ROOT, forgedNamed);
      assert.equal(forgedGrants.includes(fs.realpathSync(realGeminiRules)), true);
      assert.equal(forgedGrants.includes(cursorRulesLink), false);
      assert.equal(forgedGrants.includes(claudeAgentsLink), false);
      assert.equal(forgedGrants.includes(fs.realpathSync(outsideRules)), false);
      assert.equal(forgedGrants.includes(fs.realpathSync(outsideAgents)), false);
      assert.equal(forgedNamed.project.cursorRules, cursorRulesLink, 'readGrants must not mutate caller input');

      // Minimal forged named.project without anchor files or valid subdir structure
      const unanchoredGrants = readGrants(ROOT, { project: { cursorRules: outsideRules } });
      assert.equal(unanchoredGrants.includes(outsideRules), false);
      assert.equal(unanchoredGrants.includes(fs.realpathSync(outsideRules)), false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('discoverAgySubagentTranscripts stores multi-session v2 map without clobbering, selectively prunes truncated sessions, caps at 16, and reads legacy v1', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-multi-session-cache-'));
    try {
      const configDir = path.join(tmp, 'config');
      const dataDir = path.join(tmp, 'data');
      const mapFile = path.join(dataDir, 'agy-subagent-map.json');

      const transcriptA = path.join(tmp, 'session-a.jsonl');
      const transcriptB = path.join(tmp, 'session-b.jsonl');
      const idA = 'subagent-session-a-1111';
      const idB = 'subagent-session-b-2222';
      const subA = createSubagentFile(configDir, idA);
      const subB = createSubagentFile(configDir, idB);

      const lineA = `${JSON.stringify({ type: 'GENERIC', content: `conversation://${idA}` })}\n`;
      const lineB = `${JSON.stringify({ type: 'GENERIC', content: `conversation://${idB}` })}\n`;
      fs.writeFileSync(transcriptA, lineA);
      fs.writeFileSync(transcriptB, lineB);

      // 1. Alternating calls on transcriptA and transcriptB must both be cached without clobbering
      assert.deepEqual(discoverAgySubagentTranscripts(configDir, transcriptA, dataDir), { [idA]: subA });
      assert.deepEqual(discoverAgySubagentTranscripts(configDir, transcriptB, dataDir), { [idB]: subB });

      const v2Cache = JSON.parse(fs.readFileSync(mapFile, 'utf8'));
      assert.equal(v2Cache.version, 2);
      const realA = fs.realpathSync(transcriptA);
      const realB = fs.realpathSync(transcriptB);
      assert.ok(v2Cache.entries[realA]);
      assert.ok(v2Cache.entries[realB]);

      // Overwrite both files in-place (preserving ino & size) to prove both hit cache without re-reading disk
      for (const file of [transcriptA, transcriptB]) {
        const size = fs.statSync(file).size;
        const fd = fs.openSync(file, 'r+');
        try {
          fs.writeSync(fd, Buffer.alloc(size, ' '), 0, size, 0);
        } finally {
          fs.closeSync(fd);
        }
      }

      assert.deepEqual(
        discoverAgySubagentTranscripts(configDir, transcriptA, dataDir),
        { [idA]: subA },
        'session A must hit v2 cache after session B was scanned',
      );
      assert.deepEqual(
        discoverAgySubagentTranscripts(configDir, transcriptB, dataDir),
        { [idB]: subB },
        'session B must hit v2 cache after session A was scanned',
      );

      // 2. Truncating session A to 0 bytes removes only A, keeping B intact in agy-subagent-map.json
      fs.truncateSync(transcriptA, 0);
      assert.deepEqual(discoverAgySubagentTranscripts(configDir, transcriptA, dataDir), {});
      assert.equal(fs.existsSync(mapFile), true, 'map file must remain while session B is still cached');
      const afterTruncA = JSON.parse(fs.readFileSync(mapFile, 'utf8'));
      assert.equal(afterTruncA.entries[realA], undefined);
      assert.ok(afterTruncA.entries[realB]);
      assert.deepEqual(
        discoverAgySubagentTranscripts(configDir, transcriptB, dataDir),
        { [idB]: subB },
        'session B must still hit cache after session A was truncated',
      );

      // Truncating remaining session B to 0 bytes leaves entries empty -> removes agy-subagent-map.json
      fs.truncateSync(transcriptB, 0);
      assert.deepEqual(discoverAgySubagentTranscripts(configDir, transcriptB, dataDir), {});
      assert.equal(fs.existsSync(mapFile), false, 'map file must be removed when last session is truncated');

      // 3. Smoothly reads legacy v1 single-slot cache format and preserves it when upgraded to v2
      const legacyTx = path.join(tmp, 'legacy-session.jsonl');
      const idLegacy = 'subagent-legacy-3333';
      const subLegacy = createSubagentFile(configDir, idLegacy);
      const legacyContent = `${JSON.stringify({ type: 'GENERIC', content: `conversation://${idLegacy}` })}\n`;
      fs.writeFileSync(legacyTx, legacyContent);
      const realLegacy = fs.realpathSync(legacyTx);
      const stLegacy = fs.statSync(realLegacy);
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(
        mapFile,
        JSON.stringify({
          realpath: realLegacy,
          ino: stLegacy.ino,
          size: stLegacy.size,
          ids: [idLegacy],
          todoFiles: [],
        }),
      );
      // Wipe file bytes in-place to prove legacy v1 cache entry was actually read and matched
      const fdLegacy = fs.openSync(legacyTx, 'r+');
      try {
        fs.writeSync(fdLegacy, Buffer.alloc(stLegacy.size, ' '), 0, stLegacy.size, 0);
      } finally {
        fs.closeSync(fdLegacy);
      }
      assert.deepEqual(
        discoverAgySubagentTranscripts(configDir, legacyTx, dataDir),
        { [idLegacy]: subLegacy },
        'must read legacy v1 single-slot agy-subagent-map.json seamlessly',
      );
      // Writing a new session upgrades v1 -> v2 while preserving legacyTx entry intact
      const upgradedTx = path.join(tmp, 'upgraded-session.jsonl');
      const idUpgraded = 'subagent-upgraded-4444';
      const subUpgraded = createSubagentFile(configDir, idUpgraded);
      fs.writeFileSync(upgradedTx, `${JSON.stringify({ type: 'GENERIC', content: `conversation://${idUpgraded}` })}\n`);
      assert.deepEqual(discoverAgySubagentTranscripts(configDir, upgradedTx, dataDir), { [idUpgraded]: subUpgraded });
      const upgradedMap = JSON.parse(fs.readFileSync(mapFile, 'utf8'));
      assert.equal(upgradedMap.version, 2);
      assert.ok(upgradedMap.entries[realLegacy], 'legacy v1 entry must be preserved after upgrading to v2');
      assert.ok(upgradedMap.entries[fs.realpathSync(upgradedTx)], 'new session must be stored in upgraded v2 map');
      assert.deepEqual(
        discoverAgySubagentTranscripts(configDir, legacyTx, dataDir),
        { [idLegacy]: subLegacy },
        'legacy session must still hit cache after v2 upgrade',
      );

      // 4. Sweeps stale (>60s) agy-subagent-map.json.*.tmp while keeping active (<60s) .tmp files
      const staleTmp = path.join(dataDir, 'agy-subagent-map.json.9999.stale.tmp');
      const recentTmp = path.join(dataDir, 'agy-subagent-map.json.8888.active.tmp');
      const nowMs = Date.now();
      fs.writeFileSync(staleTmp, '{}');
      fs.writeFileSync(recentTmp, '{}');
      fs.utimesSync(staleTmp, new Date(nowMs - 120_000), new Date(nowMs - 120_000));
      fs.utimesSync(recentTmp, new Date(nowMs - 5_000), new Date(nowMs - 5_000));
      fs.appendFileSync(upgradedTx, `${JSON.stringify({ type: 'GENERIC', content: 'tick' })}\n`);
      discoverAgySubagentTranscripts(configDir, upgradedTx, dataDir);
      assert.equal(fs.existsSync(staleTmp), false, 'stale (>60s) agy-subagent-map.json.*.tmp must be cleaned');
      assert.equal(fs.existsSync(recentTmp), true, 'active (<60s) agy-subagent-map.json.*.tmp must be preserved');

      // 5. Merge-before-write prevents long-window RMW clobbering of concurrent sessions and avoids size regression
      const rmwDataDir = path.join(tmp, 'data-rmw');
      const rmwMapFile = path.join(rmwDataDir, 'agy-subagent-map.json');
      const txSlow = path.join(tmp, 'rmw-slow.jsonl');
      const txPeer = path.join(tmp, 'rmw-peer.jsonl');
      const idSlow = 'subagent-rmw-slow-5555';
      const idPeer = 'subagent-rmw-peer-6666';
      const subSlow = createSubagentFile(configDir, idSlow);
      const subPeer = createSubagentFile(configDir, idPeer);
      fs.writeFileSync(txSlow, `${JSON.stringify({ type: 'GENERIC', content: `conversation://${idSlow}` })}\n`);
      fs.writeFileSync(txPeer, `${JSON.stringify({ type: 'GENERIC', content: `conversation://${idPeer}` })}\n`);
      const realSlow = fs.realpathSync(txSlow);
      const realPeer = fs.realpathSync(txPeer);
      const stSlow = fs.statSync(realSlow);

      const origReadSync = fs.readSync;
      let injectedPeer = false;
      fs.readSync = function patchedReadSync(...args) {
        const bytesRead = origReadSync.apply(this, args);
        if (!injectedPeer) {
          injectedPeer = true;
          // Simulate another process updating agy-subagent-map.json with txPeer AND a newer larger size for txSlow mid-scan
          const peerData = {
            version: 2,
            entries: {
              [realPeer]: {
                ino: fs.statSync(realPeer).ino,
                size: fs.statSync(realPeer).size,
                ids: [idPeer],
                todoFiles: [],
                updatedAt: Date.now() + 100,
              },
            },
          };
          fs.mkdirSync(rmwDataDir, { recursive: true });
          fs.writeFileSync(rmwMapFile, JSON.stringify(peerData));
        }
        return bytesRead;
      };
      try {
        assert.deepEqual(discoverAgySubagentTranscripts(configDir, txSlow, rmwDataDir), { [idSlow]: subSlow });
      } finally {
        fs.readSync = origReadSync;
      }
      const afterRmwPeer = JSON.parse(fs.readFileSync(rmwMapFile, 'utf8'));
      assert.ok(afterRmwPeer.entries[realSlow], 'slow session entry must be written');
      assert.ok(afterRmwPeer.entries[realPeer], 'concurrent peer session entry must not be clobbered by RMW');
      assert.deepEqual(discoverAgySubagentTranscripts(configDir, txPeer, rmwDataDir), { [idPeer]: subPeer });

      // Same-inode size regression protection: if disk already holds larger size for same inode, stale scan must not overwrite it
      const txRegress = path.join(tmp, 'rmw-regress.jsonl');
      const idReg1 = 'subagent-reg-one-7777';
      const idReg2 = 'subagent-reg-two-8888';
      createSubagentFile(configDir, idReg1);
      createSubagentFile(configDir, idReg2);
      fs.writeFileSync(txRegress, `${JSON.stringify({ type: 'GENERIC', content: `conversation://${idReg1}` })}\n`);
      const realReg = fs.realpathSync(txRegress);
      const stRegSmall = fs.statSync(realReg);

      let injectedNewerSameIno = false;
      fs.readSync = function patchedReadSyncRegress(...args) {
        const bytesRead = origReadSync.apply(this, args);
        if (!injectedNewerSameIno) {
          injectedNewerSameIno = true;
          const disk = JSON.parse(fs.readFileSync(rmwMapFile, 'utf8'));
          disk.entries[realReg] = {
            ino: stRegSmall.ino,
            size: stRegSmall.size + 500,
            ids: [idReg1, idReg2],
            todoFiles: [],
            updatedAt: Date.now() + 500,
          };
          fs.writeFileSync(rmwMapFile, JSON.stringify(disk));
        }
        return bytesRead;
      };
      try {
        discoverAgySubagentTranscripts(configDir, txRegress, rmwDataDir);
      } finally {
        fs.readSync = origReadSync;
      }
      const afterRegress = JSON.parse(fs.readFileSync(rmwMapFile, 'utf8'));
      assert.equal(
        afterRegress.entries[realReg].size,
        stRegSmall.size + 500,
        'stale smaller scan for same inode must not regress newer larger cached size on disk',
      );
      assert.deepEqual(afterRegress.entries[realReg].ids, [idReg1, idReg2]);
      assert.ok(stSlow.size > 0);

      // 5b. Same-inode in-place truncate-and-shrink to non-zero bytes MUST update cache (not blocked by regression guard)
      const txShrink = path.join(tmp, 'shrink-same-ino.jsonl');
      const idOld = 'subagent-shrink-old-1111';
      const idNew = 'subagent-shrink-new-2222';
      const subOld = createSubagentFile(configDir, idOld);
      const subNew = createSubagentFile(configDir, idNew);
      const oldPayload = `${JSON.stringify({ type: 'GENERIC', content: `conversation://${idOld} ${'a'.repeat(4000)}` })}\n`;
      fs.writeFileSync(txShrink, oldPayload);
      const realShrink = fs.realpathSync(txShrink);
      const origIno = fs.statSync(realShrink).ino;
      const origBigSize = fs.statSync(realShrink).size;
      assert.deepEqual(discoverAgySubagentTranscripts(configDir, txShrink, rmwDataDir), { [idOld]: subOld });

      // Truncate in-place (preserving inode) and write a much smaller non-zero payload containing idNew
      const newSmallPayload = `${JSON.stringify({ type: 'GENERIC', content: `conversation://${idNew}` })}\n`;
      const shrinkFd = fs.openSync(txShrink, 'r+');
      try {
        fs.ftruncateSync(shrinkFd, 0);
        fs.writeSync(shrinkFd, newSmallPayload, 0, 'utf8');
      } finally {
        fs.closeSync(shrinkFd);
      }
      assert.equal(fs.statSync(realShrink).ino, origIno, 'must preserve inode on in-place truncate');
      assert.ok(fs.statSync(realShrink).size > 0 && fs.statSync(realShrink).size < origBigSize);

      assert.deepEqual(discoverAgySubagentTranscripts(configDir, txShrink, rmwDataDir), { [idNew]: subNew });
      const afterShrinkCache = JSON.parse(fs.readFileSync(rmwMapFile, 'utf8'));
      assert.equal(
        afterShrinkCache.entries[realShrink].size,
        fs.statSync(realShrink).size,
        'in-place truncated smaller file must update cached size',
      );
      assert.deepEqual(afterShrinkCache.entries[realShrink].ids, [idNew]);

      // Grow back to exact original big size on same inode -> must return idNew, never stale idOld
      const padNeeded = origBigSize - fs.statSync(realShrink).size;
      fs.appendFileSync(txShrink, `${' '.repeat(Math.max(0, padNeeded - 1))}\n`);
      assert.equal(fs.statSync(realShrink).size, origBigSize);
      assert.deepEqual(
        discoverAgySubagentTranscripts(configDir, txShrink, rmwDataDir),
        { [idNew]: subNew },
        'regrowing back to prior size on same inode must not hit stale old cache entry',
      );

      // 6. Retains at most 16 most recently updated session entries
      const capDataDir = path.join(tmp, 'data-cap');
      const capMapFile = path.join(capDataDir, 'agy-subagent-map.json');
      const txPaths = [];
      for (let i = 0; i < 20; i++) {
        const subId = `subagent-cap-${String(i).padStart(2, '0')}99`;
        createSubagentFile(configDir, subId);
        const tx = path.join(tmp, `cap-${String(i).padStart(2, '0')}.jsonl`);
        fs.writeFileSync(tx, `${JSON.stringify({ type: 'GENERIC', content: `conversation://${subId}` })}\n`);
        txPaths.push(fs.realpathSync(tx));
        discoverAgySubagentTranscripts(configDir, tx, capDataDir);
      }
      const capped = JSON.parse(fs.readFileSync(capMapFile, 'utf8'));
      assert.equal(capped.version, 2);
      assert.equal(Object.keys(capped.entries).length, 16, 'must cap multi-session cache at 16 entries');
      assert.equal(capped.entries[txPaths[0]], undefined, 'oldest session must be evicted');
      assert.ok(capped.entries[txPaths[19]], 'newest session must be retained');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('manifest versions are synchronized at 0.4.18', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    const lock = JSON.parse(fs.readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8'));
    const plugin = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugin.json'), 'utf8'));
    const ext = JSON.parse(fs.readFileSync(path.join(ROOT, 'gemini-extension.json'), 'utf8'));

    assert.equal(pkg.version, '0.4.18');
    assert.equal(lock.version, '0.4.18');
    assert.equal(lock.packages?.['']?.version, '0.4.18');
    assert.equal(plugin.version, pkg.version);
    assert.equal(ext.version, pkg.version);
  });
});
