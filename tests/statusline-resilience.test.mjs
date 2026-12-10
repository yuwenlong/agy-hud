import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';

import * as hud from '../hud.mjs';
import * as collector from '../collector.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const HUD_ENTRY = path.join(ROOT, 'hud.mjs');
const isPosix = process.platform !== 'win32';

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  if (process.platform === 'linux') {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const rparen = stat.lastIndexOf(')');
      if (rparen !== -1) {
        const state = stat.slice(rparen + 1).trim()[0];
        if (state === 'Z' || state === 'X') return false;
      }
      return true;
    } catch (err) {
      if (err?.code === 'ENOENT') return false;
    }
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code !== 'ESRCH';
  }
}

async function waitForFileContent(filePath, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const content = fs.readFileSync(filePath, 'utf8').trim();
      if (content) return content;
    } catch {}
    await wait(15);
  }
  return null;
}

async function waitForPidDead(pid, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await wait(20);
  }
  return !isPidAlive(pid);
}

function cleanHudEnv(home, configDir, extra = {}) {
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    AGY_HUD_DATA_DIR: configDir,
    LANG: 'en_US.UTF-8',
    COLUMNS: '120',
    ...extra,
  };
  delete env.APPDATA;
  delete env.LOCALAPPDATA;
  delete env.XDG_DATA_HOME;
  delete env.XDG_CONFIG_HOME;
  delete env.AGY_CONFIG_DIR;
  delete env.CLAUDE_CONFIG_DIR;
  delete env.AGY_HUD_DISABLED;
  delete env.AGY_HUD_HOST_STATE;
  return env;
}

describe('statusline resilience / stdin unref, wall-clock budget, SIGKILL & dispose', () => {
  test('hud.mjs exits code 0 within 2s when parent writes valid JSON and keeps stdin pipe open', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-open-stdin-'));
    let child = null;
    try {
      const home = path.join(tmp, 'home');
      const configDir = path.join(home, '.gemini', 'antigravity-cli');
      const cwd = path.join(tmp, 'workspace');
      fs.mkdirSync(configDir, { recursive: true });
      fs.mkdirSync(cwd, { recursive: true });
      // Keep updateStatusPath recent so maybeCheckUpdates never spawns a background checker during test
      fs.writeFileSync(
        path.join(configDir, 'agy-hud-update-status.json'),
        JSON.stringify({ lastCheck: Date.now() }),
      );

      const env = cleanHudEnv(home, configDir);
      // Warm stripped logic cache to avoid cold-start TS stripping variance on loaded CI
      collector.stripLogic(collector.agyPaths(env, home).strippedDir, ROOT);
      const payload = JSON.stringify({
        model: { id: 'gemini-3-pro', display_name: 'Gemini 3 Pro' },
        cwd,
        context_window: { context_window_size: 200_000, used_percentage: 25 },
      });

      const t0 = Date.now();
      child = spawn(process.execPath, [HUD_ENTRY], {
        cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk) => { stdout += chunk; });
      child.stderr.on('data', (chunk) => { stderr += chunk; });

      // Write valid JSON WITHOUT closing child.stdin (reproduces parent keeping pipe open)
      child.stdin.write(`${payload}\n`);

      const exitResult = await new Promise((resolve) => {
        let done = false;
        const guard = setTimeout(() => {
          if (done) return;
          done = true;
          try { child.kill('SIGKILL'); } catch {}
          resolve({ timedOut: true, code: null, signal: 'SIGKILL' });
        }, 2000);
        child.once('close', (code, signal) => {
          if (done) return;
          done = true;
          clearTimeout(guard);
          resolve({ timedOut: false, code, signal });
        });
      });

      const elapsed = Date.now() - t0;
      assert.equal(exitResult.timedOut, false, `hud.mjs hung with open stdin pipe (>2000ms); stdout=${JSON.stringify(stdout)} stderr=${JSON.stringify(stderr)}`);
      assert.equal(exitResult.code, 0, `expected exit code 0, got ${exitResult.code} (signal ${exitResult.signal}), stderr=${stderr}`);
      assert.ok(elapsed < 2000, `expected exit within 2000ms, took ${elapsed}ms`);
      assert.match(hud.stripAnsiAndNbsp(stdout), /\[Gemini 3 Pro\]/);
    } finally {
      try { child?.stdin?.end(); } catch {}
      try { child?.kill('SIGKILL'); } catch {}
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  test('readStdin enforces maxWaitMs on slow trickle invalid chunks, removes listeners, pauses, and calls unref()', async () => {
    const stream = new PassThrough();
    let paused = false;
    let unrefCalled = false;
    const origPause = stream.pause.bind(stream);
    stream.pause = () => {
      paused = true;
      return origPause();
    };
    stream.unref = () => {
      unrefCalled = true;
      return stream;
    };

    const t0 = Date.now();
    // Continuously trickle partial invalid JSON faster than idleTimeoutMs so only maxWaitMs can terminate it
    stream.write('{ "incomplete": ');
    const trickle = setInterval(() => {
      if (!stream.destroyed) stream.write(' ');
    }, 20);

    try {
      const value = await Promise.race([
        hud.readStdin(stream, { noDataTimeoutMs: 60, idleTimeoutMs: 80, maxWaitMs: 150 }),
        wait(900).then(() => Symbol.for('READ_STDIN_HUNG')),
      ]);
      const elapsed = Date.now() - t0;
      assert.notEqual(value, Symbol.for('READ_STDIN_HUNG'), 'readStdin did not respect maxWaitMs on trickling invalid data');
      assert.equal(value, null);
      assert.ok(elapsed >= 120 && elapsed < 700, `expected completion near maxWaitMs=150ms, got ${elapsed}ms`);
      assert.equal(stream.listenerCount('data'), 0, 'data listener must be removed on finish');
      assert.equal(stream.listenerCount('end'), 0, 'end listener must be removed on finish');
      assert.equal(stream.listenerCount('error'), 0, 'error listener must be removed on finish');
      assert.equal(paused, true, 'stream.pause() must be called on finish');
      assert.equal(unrefCalled, true, 'stream.unref() must be called on finish');
    } finally {
      clearInterval(trickle);
      stream.destroy();
    }
  });

  test('runCage honors custom wallMs, rejects wallMs <= 0 immediately, SIGKILLs hung cage, and does not keep parent event loop alive', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-cage-timeout-'));
    let driverChild = null;
    try {
      const home = path.join(tmp, 'home');
      const configDir = path.join(home, '.gemini', 'antigravity-cli');
      const cwd = path.join(tmp, 'workspace');
      fs.mkdirSync(configDir, { recursive: true });
      fs.mkdirSync(cwd, { recursive: true });

      const env = cleanHudEnv(home, configDir);
      collector.stripLogic(collector.agyPaths(env, home).strippedDir, ROOT);
      const stdinPayload = {
        cwd,
        model: { id: 'gemini-3-pro', display_name: 'Gemini 3 Pro' },
      };
      // Real src/main.ts caged entry waiting on a never-resolving probe reproduces a true hung cage
      const hangingProbes = () => new Promise(() => {});

      // 0. Zero or negative wallMs rejects immediately without spawning a cage
      const tZero = Date.now();
      await assert.rejects(
        () => hud.runCage({ stdin: stdinPayload, probes: hangingProbes, env, wallMs: 0 }),
        /timed out/,
      );
      assert.ok(Date.now() - tZero < 200, 'wallMs <= 0 should fail immediately without spawning cage');

      // 1. Direct runCage call with short wallMs rejects promptly with 'timed out'
      const t0 = Date.now();
      const outcome = await Promise.race([
        hud.runCage({
          stdin: stdinPayload,
          probes: hangingProbes,
          env,
          wallMs: 250,
        }).then(
          (val) => ({ ok: true, val }),
          (err) => ({ ok: false, err }),
        ),
        wait(1800).then(() => ({ timedOutOuter: true })),
      ]);
      const elapsed = Date.now() - t0;
      assert.equal(outcome.timedOutOuter, undefined, 'runCage ignored custom wallMs and hung beyond 1800ms');
      assert.equal(outcome.ok, false);
      assert.match(outcome.err?.message ?? '', /timed out/);
      assert.ok(elapsed < 1500, `expected runCage timeout quickly, took ${elapsed}ms`);

      // 2. Spawned Node parent running runCage with hung probes must exit cleanly without hanging on child stdio/process handles
      const driver = path.join(tmp, 'driver.mjs');
      fs.writeFileSync(
        driver,
        [
          `import { runCage } from ${JSON.stringify(new URL('../hud.mjs', import.meta.url).href)};`,
          'try {',
          `  await runCage({ stdin: ${JSON.stringify(stdinPayload)}, probes: () => new Promise(() => {}), env: process.env, wallMs: 200 });`,
          '  process.exitCode = 2;',
          '} catch (err) {',
          "  if (!/timed out/.test(err?.message ?? '')) process.exitCode = 3;",
          '  process.stdout.write("CAUGHT_TIMEOUT\\n");',
          '}',
        ].join('\n'),
      );
      driverChild = spawn(process.execPath, [driver], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      let driverOut = '';
      let driverErr = '';
      driverChild.stdout.setEncoding('utf8');
      driverChild.stderr.setEncoding('utf8');
      driverChild.stdout.on('data', (c) => { driverOut += c; });
      driverChild.stderr.on('data', (c) => { driverErr += c; });
      const driverRes = await new Promise((resolve) => {
        let done = false;
        const guard = setTimeout(() => {
          if (done) return;
          done = true;
          try { driverChild.kill('SIGKILL'); } catch {}
          resolve({ hung: true, code: null });
        }, 2500);
        driverChild.once('close', (code) => {
          if (done) return;
          done = true;
          clearTimeout(guard);
          resolve({ hung: false, code });
        });
      });
      assert.equal(driverRes.hung, false, `parent hung after runCage timeout; out=${driverOut} err=${driverErr}`);
      assert.equal(driverRes.code, 0, `driver failed code=${driverRes.code}; out=${driverOut} err=${driverErr}`);
      assert.match(driverOut, /CAUGHT_TIMEOUT/);

      // 3. Monotonic clock guard: Date.now() jumping backward 60s during prepareCageContext must NOT inflate wallMs
      const origDateNow = Date.now;
      const origReaddirSync = fs.readdirSync;
      let jumpedBackward = false;
      let wallClockOffset = 0;
      Date.now = () => origDateNow() + wallClockOffset;
      fs.readdirSync = function patchedReaddirSync(...args) {
        if (!jumpedBackward) {
          jumpedBackward = true;
          wallClockOffset = -60_000;
        }
        return origReaddirSync.apply(this, args);
      };
      let backwardOutcome;
      const tMono0 = performance.now();
      try {
        backwardOutcome = await Promise.race([
          hud.runCage({
            stdin: stdinPayload,
            probes: hangingProbes,
            env,
            wallMs: 250,
          }).then(
            (val) => ({ ok: true, val }),
            (err) => ({ ok: false, err }),
          ),
          wait(1500).then(() => ({ inflatedByWallClock: true })),
        ]);
      } finally {
        Date.now = origDateNow;
        fs.readdirSync = origReaddirSync;
      }
      const monoElapsed = performance.now() - tMono0;
      assert.equal(jumpedBackward, true, 'expected prepareCageContext to trigger wall-clock rollback hook');
      assert.equal(
        backwardOutcome.inflatedByWallClock,
        undefined,
        'runCage timeout must use monotonic clock and not be inflated by backward Date.now() jump',
      );
      assert.equal(backwardOutcome.ok, false);
      assert.match(backwardOutcome.err?.message ?? '', /timed out/);
      assert.ok(monoElapsed < 1200, `expected monotonic timeout near 250ms, took ${Math.round(monoElapsed)}ms`);
    } finally {
      try { driverChild?.kill('SIGKILL'); } catch {}
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  test('resolveStatuslineWallMs clamps AGY_HUD_STATUSLINE_TIMEOUT_MS to [500, 10000] and defaults to 4000', () => {
    assert.equal(typeof hud.resolveStatuslineWallMs, 'function', 'hud.mjs must export resolveStatuslineWallMs');
    assert.equal(hud.STATUSLINE_WALL_MS, 4000);
    assert.equal(hud.resolveStatuslineWallMs({}), 4000);
    assert.equal(hud.resolveStatuslineWallMs({ AGY_HUD_STATUSLINE_TIMEOUT_MS: '' }), 4000);
    assert.equal(hud.resolveStatuslineWallMs({ AGY_HUD_STATUSLINE_TIMEOUT_MS: 'abc' }), 4000);
    assert.equal(hud.resolveStatuslineWallMs({ AGY_HUD_STATUSLINE_TIMEOUT_MS: '-100' }), 4000);
    assert.equal(hud.resolveStatuslineWallMs({ AGY_HUD_STATUSLINE_TIMEOUT_MS: '0' }), 4000);
    assert.equal(hud.resolveStatuslineWallMs({ AGY_HUD_STATUSLINE_TIMEOUT_MS: '1200ms' }), 4000);
    assert.equal(hud.resolveStatuslineWallMs({ AGY_HUD_STATUSLINE_TIMEOUT_MS: '100' }), 500);
    assert.equal(hud.resolveStatuslineWallMs({ AGY_HUD_STATUSLINE_TIMEOUT_MS: '500' }), 500);
    assert.equal(hud.resolveStatuslineWallMs({ AGY_HUD_STATUSLINE_TIMEOUT_MS: '2500' }), 2500);
    assert.equal(hud.resolveStatuslineWallMs({ AGY_HUD_STATUSLINE_TIMEOUT_MS: '99999' }), 10_000);
  });

  test('main() enforces AGY_HUD_STATUSLINE_TIMEOUT_MS, disposes hung probes with SIGKILL, and exits code 0 promptly', { skip: !isPosix }, async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-main-budget-'));
    let child = null;
    const spawnedPids = [];
    try {
      const home = path.join(tmp, 'home');
      const configDir = path.join(home, '.gemini', 'antigravity-cli');
      const hudDir = path.join(configDir, 'agy-hud');
      const cwd = path.join(tmp, 'repo');
      const fakeBin = path.join(tmp, 'fake-bin');
      const gitPidLog = path.join(tmp, 'git-pids.log');
      const extraPidFile = path.join(tmp, 'extra.pid');

      fs.mkdirSync(hudDir, { recursive: true });
      fs.mkdirSync(path.join(cwd, '.git'), { recursive: true });
      fs.mkdirSync(fakeBin, { recursive: true });
      fs.writeFileSync(
        path.join(configDir, 'agy-hud-update-status.json'),
        JSON.stringify({ lastCheck: Date.now() }),
      );
      fs.writeFileSync(
        path.join(hudDir, 'config.json'),
        JSON.stringify({ gitStatus: { enabled: true }, display: { showUsage: false } }),
      );

      // Fake git that ignores SIGTERM and sleeps forever
      const fakeGit = path.join(fakeBin, 'git');
      fs.writeFileSync(
        fakeGit,
        [
          '#!/bin/sh',
          "trap '' TERM",
          `echo $$ >> ${JSON.stringify(gitPidLog)}`,
          'exec sleep 30',
        ].join('\n'),
        { mode: 0o755 },
      );

      const env = cleanHudEnv(home, configDir, {
        PATH: `${fakeBin}${path.delimiter}${process.env.PATH ?? ''}`,
        AGY_HUD_STATUSLINE_TIMEOUT_MS: '700',
        AGY_HUD_ALLOW_EXTRA_CMD: '1',
      });
      collector.stripLogic(collector.agyPaths(env, home).strippedDir, ROOT);

      const extraCmd = `trap '' TERM; echo $$ > ${JSON.stringify(extraPidFile)}; exec sleep 30`;
      const payload = JSON.stringify({
        model: { id: 'gemini-3-pro', display_name: 'Gemini 3 Pro' },
        cwd,
        context_window: { context_window_size: 200_000, used_percentage: 30 },
      });

      const t0 = Date.now();
      child = spawn(process.execPath, [HUD_ENTRY, '--extra-cmd', extraCmd], {
        cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk) => { stdout += chunk; });
      child.stderr.on('data', (chunk) => { stderr += chunk; });
      // Intentionally keep stdin open as well
      child.stdin.write(`${payload}\n`);

      const exitResult = await new Promise((resolve) => {
        let done = false;
        const guard = setTimeout(() => {
          if (done) return;
          done = true;
          try { child.kill('SIGKILL'); } catch {}
          resolve({ timedOut: true, code: null, signal: 'SIGKILL' });
        }, 3000);
        child.once('close', (code, signal) => {
          if (done) return;
          done = true;
          clearTimeout(guard);
          resolve({ timedOut: false, code, signal });
        });
      });

      const elapsed = Date.now() - t0;
      const gitPidsRaw = fs.existsSync(gitPidLog) ? fs.readFileSync(gitPidLog, 'utf8').trim() : '';
      for (const line of gitPidsRaw.split(/\r?\n/)) {
        const pid = Number.parseInt(line.trim(), 10);
        if (Number.isSafeInteger(pid) && pid > 0) spawnedPids.push(pid);
      }
      if (fs.existsSync(extraPidFile)) {
        const pid = Number.parseInt(fs.readFileSync(extraPidFile, 'utf8').trim(), 10);
        if (Number.isSafeInteger(pid) && pid > 0) spawnedPids.push(pid);
      }

      assert.equal(exitResult.timedOut, false, `hud.mjs did not exit within 3000ms budget; stdout=${JSON.stringify(stdout)} stderr=${JSON.stringify(stderr)}`);
      assert.equal(exitResult.code, 0, `expected exit code 0 on timeout fallback, got ${exitResult.code}, stderr=${stderr}`);
      assert.ok(elapsed < 2500, `expected prompt exit under 700ms budget, took ${elapsed}ms`);
      assert.ok(spawnedPids.length > 0, 'expected slow git/extra probe child to have been spawned');
      for (const pid of spawnedPids) {
        const dead = await waitForPidDead(pid, 1500);
        assert.equal(dead, true, `hung probe child pid=${pid} survived after hud.mjs exited`);
      }
    } finally {
      try { child?.stdin?.end(); } catch {}
      try { child?.kill('SIGKILL'); } catch {}
      for (const pid of spawnedPids) {
        try { process.kill(pid, 'SIGKILL'); } catch {}
      }
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  test('main() caps readStdin by total budget under AGY_HUD_STATUSLINE_TIMEOUT_MS=500 with slow trickling invalid stdin', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-stdin-budget-'));
    let child = null;
    let trickle = null;
    try {
      const home = path.join(tmp, 'home');
      const configDir = path.join(home, '.gemini', 'antigravity-cli');
      const cwd = path.join(tmp, 'workspace');
      fs.mkdirSync(configDir, { recursive: true });
      fs.mkdirSync(cwd, { recursive: true });
      fs.writeFileSync(
        path.join(configDir, 'agy-hud-update-status.json'),
        JSON.stringify({ lastCheck: Date.now() }),
      );

      const env = cleanHudEnv(home, configDir, {
        AGY_HUD_STATUSLINE_TIMEOUT_MS: '500',
      });
      collector.stripLogic(collector.agyPaths(env, home).strippedDir, ROOT);

      const t0 = Date.now();
      child = spawn(process.execPath, [HUD_ENTRY], {
        cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      child.stdin.on('error', () => {});
      // Trickle invalid JSON faster than idleTimeoutMs so maxStdinWaitMs (40% of 500ms = 200ms) governs readStdin
      child.stdin.write('{ "partial": ');
      trickle = setInterval(() => {
        if (child && !child.stdin.destroyed && child.stdin.writable) {
          try { child.stdin.write(' '); } catch {}
        }
      }, 25);

      const res = await new Promise((resolve) => {
        let done = false;
        const guard = setTimeout(() => {
          if (done) return;
          done = true;
          try { child.kill('SIGKILL'); } catch {}
          resolve({ timedOut: true, code: null });
        }, 2500);
        child.once('close', (code) => {
          if (done) return;
          done = true;
          clearTimeout(guard);
          resolve({ timedOut: false, code });
        });
      });
      const elapsed = Date.now() - t0;
      assert.equal(res.timedOut, false, 'hud.mjs hung on trickling invalid stdin');
      assert.equal(res.code, 0);
      assert.ok(elapsed < 1000, `expected total duration under 1000ms for 500ms budget (readStdin capped at 200ms), took ${elapsed}ms`);
    } finally {
      clearInterval(trickle);
      try { child?.stdin?.end(); } catch {}
      try { child?.kill('SIGKILL'); } catch {}
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  test('runGit and runExtraCmd SIGKILL SIGTERM-ignoring children and grandchild process groups on timeout or dispose', { skip: !isPosix }, async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-sigkill-'));
    const origPath = process.env.PATH;
    const cleanupPids = [];
    try {
      const fakeBin = path.join(tmp, 'bin');
      const repoDir = path.join(tmp, 'repo');
      fs.mkdirSync(fakeBin, { recursive: true });
      fs.mkdirSync(repoDir, { recursive: true });

      const gitPidFile = path.join(tmp, 'git.pid');
      const fakeGit = path.join(fakeBin, 'git');
      fs.writeFileSync(
        fakeGit,
        [
          '#!/bin/sh',
          "trap '' TERM",
          `echo $$ > ${JSON.stringify(gitPidFile)}`,
          'exec sleep 30',
        ].join('\n'),
        { mode: 0o755 },
      );

      process.env.PATH = `${fakeBin}${path.delimiter}${origPath ?? ''}`;

      // 1a. runGit timeout -> SIGKILLs SIGTERM-ignoring git and rejects GitTimeoutError promptly
      const tGit0 = Date.now();
      const gitTimeoutOutcome = await Promise.race([
        collector.runGit(repoDir, ['status'], 400).then(
          () => ({ resolved: true }),
          (err) => ({ err }),
        ),
        wait(2000).then(() => ({ hung: true })),
      ]);
      const gitElapsed = Date.now() - tGit0;
      const gitPid1 = Number.parseInt((await waitForFileContent(gitPidFile, 400)) ?? '', 10);
      if (Number.isSafeInteger(gitPid1) && gitPid1 > 0) cleanupPids.push(gitPid1);

      assert.equal(gitTimeoutOutcome.hung, undefined, 'runGit hung against SIGTERM-ignoring git');
      assert.ok(gitTimeoutOutcome.err instanceof collector.GitTimeoutError, `expected GitTimeoutError, got ${gitTimeoutOutcome.err}`);
      assert.ok(gitElapsed < 1500, `expected runGit timeout quickly, took ${gitElapsed}ms`);
      assert.ok(gitPid1 > 0, 'expected fake git pid to be recorded');
      assert.equal(await waitForPidDead(gitPid1, 1500), true, `fake git pid=${gitPid1} must be SIGKILLed`);

      // 1b. createProbes + probes.dispose() aborts in-flight git probe immediately with SIGKILL
      fs.rmSync(gitPidFile, { force: true });
      const probes = collector.createProbes({
        cwd: repoDir,
        argv: ['node', 'hud.mjs'],
        env: process.env,
        paths: collector.agyPaths(process.env, tmp),
      });
      assert.equal(typeof probes.dispose, 'function', 'createProbes must expose ask.dispose()');
      const probePromise = probes(['git.branch']);
      const gitPid2Str = await waitForFileContent(gitPidFile, 1500);
      const gitPid2 = Number.parseInt(gitPid2Str ?? '', 10);
      if (Number.isSafeInteger(gitPid2) && gitPid2 > 0) cleanupPids.push(gitPid2);
      assert.ok(gitPid2 > 0, 'expected git.branch probe to start fake git');

      const tDispose0 = Date.now();
      probes.dispose();
      probes.dispose(); // idempotent
      const probeAns = await Promise.race([
        probePromise,
        wait(1000).then(() => Symbol.for('PROBE_HUNG')),
      ]);
      assert.notEqual(probeAns, Symbol.for('PROBE_HUNG'), 'probes.dispose() did not abort in-flight git probe');
      assert.equal(probeAns['git.branch']?.error, 'timeout');
      assert.ok(Date.now() - tDispose0 < 600, 'probes.dispose() should settle immediately');
      assert.equal(await waitForPidDead(gitPid2, 1500), true, `disposed git pid=${gitPid2} must be SIGKILLed`);

      // 2a. runExtraCmd timeout -> SIGKILLs whole process group including grandchild holding stdout open
      const grandPidFile1 = path.join(tmp, 'grand1.pid');
      const extraCmd1 = `trap '' TERM; (trap '' TERM; exec sleep 30) & echo $! > ${JSON.stringify(grandPidFile1)}; wait`;
      const tExtra0 = Date.now();
      const extraRes1 = await Promise.race([
        collector.runExtraCmd(extraCmd1, 400),
        wait(2000).then(() => Symbol.for('EXTRA_HUNG')),
      ]);
      const extraElapsed = Date.now() - tExtra0;
      const grandPid1 = Number.parseInt((await waitForFileContent(grandPidFile1, 400)) ?? '', 10);
      if (Number.isSafeInteger(grandPid1) && grandPid1 > 0) cleanupPids.push(grandPid1);

      assert.notEqual(extraRes1, Symbol.for('EXTRA_HUNG'), 'runExtraCmd hung when grandchild held stdout open');
      assert.equal(extraRes1, null);
      assert.ok(extraElapsed < 1500, `expected runExtraCmd timeout quickly, took ${extraElapsed}ms`);
      assert.ok(grandPid1 > 0, 'expected grandchild pid to be recorded');
      assert.equal(await waitForPidDead(grandPid1, 1500), true, `grandchild pid=${grandPid1} must be SIGKILLed with process group`);

      // 2b. runExtraCmd AbortSignal -> immediately SIGKILLs grandchild process group and resolves null
      const grandPidFile2 = path.join(tmp, 'grand2.pid');
      const extraCmd2 = `trap '' TERM; (trap '' TERM; exec sleep 30) & echo $! > ${JSON.stringify(grandPidFile2)}; wait`;
      const ac = new AbortController();
      const extraPromise2 = collector.runExtraCmd(extraCmd2, 5000, { signal: ac.signal });
      const grandPid2 = Number.parseInt((await waitForFileContent(grandPidFile2, 1500)) ?? '', 10);
      if (Number.isSafeInteger(grandPid2) && grandPid2 > 0) cleanupPids.push(grandPid2);
      assert.ok(grandPid2 > 0, 'expected second grandchild pid to be recorded');

      const tAbort0 = Date.now();
      ac.abort();
      const extraRes2 = await Promise.race([
        extraPromise2,
        wait(1000).then(() => Symbol.for('EXTRA_ABORT_HUNG')),
      ]);
      assert.notEqual(extraRes2, Symbol.for('EXTRA_ABORT_HUNG'), 'runExtraCmd did not abort on signal');
      assert.equal(extraRes2, null);
      assert.ok(Date.now() - tAbort0 < 500);
      assert.equal(await waitForPidDead(grandPid2, 1500), true, `aborted grandchild pid=${grandPid2} must be SIGKILLed`);

      // 3. runGitInWorker honors AbortSignal: disconnects IPC so worker cleans child tree without orphan leak
      fs.rmSync(gitPidFile, { force: true });
      const workerAc = new AbortController();
      const workerPromise = collector.runGitInWorker(fakeGit, repoDir, ['status'], 5000, { signal: workerAc.signal });
      const workerGitPid = Number.parseInt((await waitForFileContent(gitPidFile, 1500)) ?? '', 10);
      if (Number.isSafeInteger(workerGitPid) && workerGitPid > 0) cleanupPids.push(workerGitPid);
      assert.ok(workerGitPid > 0, 'expected git worker to launch fake git');
      const tWorkerAbort0 = Date.now();
      workerAc.abort();
      const workerOutcome = await Promise.race([
        workerPromise.then(
          () => ({ resolved: true }),
          (err) => ({ err }),
        ),
        wait(1000).then(() => ({ hung: true })),
      ]);
      assert.equal(workerOutcome.hung, undefined, 'runGitInWorker hung after AbortSignal');
      assert.ok(workerOutcome.err instanceof collector.GitTimeoutError, `expected GitTimeoutError, got ${workerOutcome.err}`);
      assert.ok(Date.now() - tWorkerAbort0 < 600);
      assert.equal(
        await waitForPidDead(workerGitPid, 1500),
        true,
        `worker child git pid=${workerGitPid} must be terminated without leaking as orphan`,
      );
    } finally {
      if (origPath === undefined) delete process.env.PATH;
      else process.env.PATH = origPath;
      for (const pid of cleanupPids) {
        try { process.kill(pid, 'SIGKILL'); } catch {}
      }
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  test('terminateWindowsProcessTree uses SIGKILL fallback and unrefs taskkill killer process', async () => {
    // 1. Fallback when taskkill is unavailable sends explicit SIGKILL
    const signals1 = [];
    await collector.terminateWindowsProcessTree(
      { pid: 12345, exitCode: null, signalCode: null, kill: (sig) => { signals1.push(sig); } },
      spawn,
      {},
    );
    assert.deepEqual(signals1, ['SIGKILL']);

    // 2. When taskkill spawns, killer.unref() is called and non-zero exit triggers SIGKILL fallback
    const signals2 = [];
    let killerUnrefCalled = false;
    const mockSpawn = () => {
      const listeners = new Map();
      queueMicrotask(() => listeners.get('exit')?.(1));
      return {
        unref() { killerUnrefCalled = true; },
        kill() {},
        once(event, cb) { listeners.set(event, cb); },
      };
    };
    await collector.terminateWindowsProcessTree(
      { pid: 23456, exitCode: null, signalCode: null, kill: (sig) => { signals2.push(sig); } },
      mockSpawn,
      { SystemRoot: 'C:\\Windows' },
    );
    assert.equal(killerUnrefCalled, true, 'taskkill helper process must be unref()ed');
    assert.deepEqual(signals2, ['SIGKILL']);
  });

  test('probesToStart skips git.status inside .jj repositories unless jjStatus is explicitly disabled', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-probes-jj-'));
    try {
      const jjRepo = path.join(tmp, 'jj-repo');
      const jjNested = path.join(jjRepo, 'packages', 'app');
      const colocatedRepo = path.join(tmp, 'colocated-repo');
      const gitRepo = path.join(tmp, 'git-repo');
      fs.mkdirSync(path.join(jjRepo, '.jj'), { recursive: true });
      fs.mkdirSync(jjNested, { recursive: true });
      fs.mkdirSync(path.join(colocatedRepo, '.jj'), { recursive: true });
      fs.mkdirSync(path.join(colocatedRepo, '.git'), { recursive: true });
      fs.mkdirSync(path.join(gitRepo, '.git'), { recursive: true });

      const defaultSetting = () => undefined;
      const jjDisabledSetting = (section, key) => (section === 'jjStatus' && key === 'enabled' ? false : undefined);
      assert.deepEqual(collector.probesToStart(defaultSetting, jjRepo), ['agy.quota']);
      assert.deepEqual(collector.probesToStart(defaultSetting, jjNested), ['agy.quota']);
      assert.deepEqual(collector.probesToStart(defaultSetting, colocatedRepo), ['agy.quota']);
      assert.deepEqual(
        collector.probesToStart(jjDisabledSetting, colocatedRepo),
        ['git.status', 'agy.quota'],
        'explicit jjStatus.enabled=false must keep git.status in colocated .jj+.git repo',
      );
      assert.deepEqual(collector.probesToStart(defaultSetting, gitRepo), ['git.status', 'agy.quota']);
      assert.deepEqual(collector.probesToStart(defaultSetting), ['git.status', 'agy.quota']);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('main() caps repoPromise wait after render completes and disposes hung git.repo cleanly', { skip: !isPosix }, async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-repo-grace-'));
    let child = null;
    const spawnedPids = [];
    try {
      const home = path.join(tmp, 'home');
      const configDir = path.join(home, '.gemini', 'antigravity-cli');
      const hudDir = path.join(configDir, 'agy-hud');
      const cwd = path.join(tmp, 'repo');
      const fakeBin = path.join(tmp, 'fake-bin');
      const gitPidFile = path.join(tmp, 'repo-git.pid');
      fs.mkdirSync(hudDir, { recursive: true });
      fs.mkdirSync(cwd, { recursive: true });
      fs.mkdirSync(fakeBin, { recursive: true });
      fs.writeFileSync(path.join(configDir, 'agy-hud-update-status.json'), JSON.stringify({ lastCheck: Date.now() }));
      fs.writeFileSync(
        path.join(hudDir, 'config.json'),
        JSON.stringify({ gitStatus: { enabled: false }, display: { showUsage: false } }),
      );
      fs.writeFileSync(
        path.join(fakeBin, 'git'),
        ['#!/bin/sh', "trap '' TERM", `echo $$ > ${JSON.stringify(gitPidFile)}`, 'exec sleep 30'].join('\n'),
        { mode: 0o755 },
      );

      const env = cleanHudEnv(home, configDir, {
        PATH: `${fakeBin}${path.delimiter}${process.env.PATH ?? ''}`,
      });
      collector.stripLogic(collector.agyPaths(env, home).strippedDir, ROOT);
      const t0 = Date.now();
      child = spawn(process.execPath, [HUD_ENTRY], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
      let stdout = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => { stdout += chunk; });
      child.stdin.end(JSON.stringify({
        model: { id: 'gemini-3-pro', display_name: 'Gemini 3 Pro' },
        cwd,
        context_window: { context_window_size: 200_000, used_percentage: 15 },
      }));

      const res = await new Promise((resolve) => {
        let done = false;
        const guard = setTimeout(() => {
          if (done) return;
          done = true;
          try { child.kill('SIGKILL'); } catch {}
          resolve({ timedOut: true, code: null });
        }, 2000);
        child.once('close', (code) => {
          if (done) return;
          done = true;
          clearTimeout(guard);
          resolve({ timedOut: false, code });
        });
      });
      const elapsed = Date.now() - t0;
      const pidStr = fs.existsSync(gitPidFile) ? fs.readFileSync(gitPidFile, 'utf8').trim() : '';
      const gitPid = Number.parseInt(pidStr, 10);
      if (Number.isSafeInteger(gitPid) && gitPid > 0) spawnedPids.push(gitPid);

      assert.equal(res.timedOut, false, 'hud.mjs hung waiting for slow git.repo');
      assert.equal(res.code, 0);
      assert.ok(elapsed < 1500, `expected prompt finish with 200ms repo grace cap, took ${elapsed}ms`);
      assert.match(hud.stripAnsiAndNbsp(stdout), /\[Gemini 3 Pro\]/);
      assert.ok(gitPid > 0, 'expected git.repo probe to have spawned');
      assert.equal(await waitForPidDead(gitPid, 1000), true, `hung git.repo pid=${gitPid} must be SIGKILLed by dispose()`);
    } finally {
      try { child?.kill('SIGKILL'); } catch {}
      for (const pid of spawnedPids) {
        try { process.kill(pid, 'SIGKILL'); } catch {}
      }
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });
});
