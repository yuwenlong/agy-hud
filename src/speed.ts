import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import type { StdinData, TranscriptData } from './types.ts';

const MIN_API_DELTA_MS = 500;
const SPEED_CACHE_KEPT = 32;
const STALE_TMP_AGE_MS = 60 * 1000;

interface SpeedState {
  apiDurationMs: number;
  usageKey: string;
  speed: number | null;
}

const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;

const validTranscriptSpeed = (transcript?: TranscriptData): number | null => {
  const v = transcript?.transcriptOutputSpeed;
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null;
};

function speedFile(dataDir: string, transcriptPath: string): string {
  const key = createHash('sha256').update(path.resolve(transcriptPath)).digest('hex');
  return path.join(dataDir, 'speed-cache', `${key}.json`);
}

function readState(file: string): SpeedState | null {
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!raw || typeof raw !== 'object') return null;
    const obj = raw as Record<string, unknown>;
    const speed = obj.speed ?? null;
    return isCount(obj.apiDurationMs) && typeof obj.usageKey === 'string' && (speed === null || isCount(speed))
      ? { apiDurationMs: obj.apiDurationMs, usageKey: obj.usageKey, speed }
      : null;
  } catch {
    return null;
  }
}

function sweepSpeedEntries(dir: string, entries: string[], now: number): string[] {
  const jsonFiles: string[] = [];
  for (const fileName of entries) {
    const full = path.join(dir, fileName);
    if (fileName.endsWith('.tmp')) {
      try {
        const st = fs.statSync(full);
        if (st.isFile() && now - st.mtimeMs > STALE_TMP_AGE_MS) {
          fs.rmSync(full, { force: true });
        }
      } catch {}
      continue;
    }
    if (fileName.endsWith('.json')) {
      jsonFiles.push(full);
    }
  }
  return jsonFiles;
}

export function pruneSpeedCache(dir: string, now = Date.now(), keepFile?: string): void {
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return;
  }
  const jsonFiles = sweepSpeedEntries(dir, entries, now);
  if (jsonFiles.length <= SPEED_CACHE_KEPT) return;
  const keepPath = keepFile ? path.resolve(keepFile) : null;
  const byAge = jsonFiles
    .flatMap((file) => {
      try {
        const st = fs.statSync(file);
        return st.isFile() ? [{ file: path.resolve(file), mtime: st.mtimeMs }] : [];
      } catch {
        return [];
      }
    })
    .sort((a, b) => a.mtime - b.mtime);
  if (byAge.length <= SPEED_CACHE_KEPT) return;
  const evictCount = byAge.length - SPEED_CACHE_KEPT;
  let evicted = 0;
  for (const { file } of byAge) {
    if (evicted >= evictCount) break;
    if (keepPath && file === keepPath) continue;
    try {
      fs.rmSync(file, { force: true });
      evicted += 1;
    } catch {}
  }
}

function writeState(file: string, state: SpeedState, now = Date.now()): void {
  const tmp = `${file}.${process.pid}.${now}.tmp`;
  try {
    const dir = path.dirname(file);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
    fs.renameSync(tmp, file);
    pruneSpeedCache(dir, now, file);
  } catch {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {}
  }
}

export function getOutputSpeed(stdin: StdinData, dataDir: string, transcript?: TranscriptData): number | null {
  const fallbackSpeed = validTranscriptSpeed(transcript);
  const nativeApiDurationMs = stdin.cost?.total_api_duration_ms ?? stdin.total_api_duration_ms;
  if (!isCount(nativeApiDurationMs)) {
    return fallbackSpeed;
  }

  const transcriptPath = (stdin.transcript_path || stdin.session_id || stdin.conversation_id)?.trim();
  const cu = stdin.context_window?.current_usage;
  const tu = transcript?.lastTurnUsage;
  const inTok = cu ? cu.input_tokens : tu?.inputTokens;
  const outTok = cu ? cu.output_tokens : tu?.outputTokens;
  const ccTok = cu ? cu.cache_creation_input_tokens : tu?.cacheCreationTokens;
  const crTok = cu ? cu.cache_read_input_tokens : tu?.cacheReadTokens;
  const output = (cu || tu) ? outTok : stdin.context_window?.total_output_tokens;

  if (!transcriptPath || (!cu && !tu) || !isCount(output)) {
    return fallbackSpeed;
  }

  const file = speedFile(dataDir, transcriptPath);
  const usageKey = [inTok ?? 0, output, ccTok ?? 0, crTok ?? 0].join(':');

  const previous = readState(file);
  if (!previous || nativeApiDurationMs < previous.apiDurationMs) {
    writeState(file, { apiDurationMs: nativeApiDurationMs, usageKey, speed: null });
    return fallbackSpeed;
  }

  if (nativeApiDurationMs === previous.apiDurationMs) {
    return previous.speed ?? fallbackSpeed;
  }

  const deltaMs = nativeApiDurationMs - previous.apiDurationMs;
  const isNewResponse = usageKey !== previous.usageKey && output > 0;
  const speed = isNewResponse && deltaMs >= MIN_API_DELTA_MS
    ? output / (deltaMs / 1000)
    : previous.speed;

  writeState(file, { apiDurationMs: nativeApiDurationMs, usageKey, speed });
  return speed ?? fallbackSpeed;
}
