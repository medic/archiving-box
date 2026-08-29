import { spawn } from 'node:child_process';
import { Agent, request as undiciRequest } from 'undici';


/** nginx serves a self-signed certificate; the test client accepts it (the CLI under test gets
 *  NODE_TLS_REJECT_UNAUTHORIZED=0 in its own environment, see `runCli`). */
const insecureAgent = new Agent({ connect: { rejectUnauthorized: false } });

/**
 * URL (with credentials) of the CHT instance under test. Populated by the root hooks.
 */
export const chtUrl = (): string => {
  const url = process.env.E2E_CHT_URL;
  if (!url) {
    throw new Error('E2E_CHT_URL is not set — are the e2e root hooks loaded?');
  }
  return url;
};

export type ApiResponse = { status: number; body: any };

/**
 * Sends an authenticated request to the CHT instance and parses the JSON body.
 * @param {string} method
 * @param {string} path - absolute path, e.g. `/medic/_all_docs`
 * @param {unknown} [body]
 * @returns {Promise<ApiResponse>}
 */
export const api = async (method: string, path: string, body?: unknown): Promise<ApiResponse> => {
  const base = new URL(chtUrl());
  const auth = Buffer.from(`${base.username}:${base.password}`).toString('base64');
  base.username = '';
  base.password = '';
  const url = new URL(path, base);

  const response = await undiciRequest(url, {
    method: method as any,
    dispatcher: insecureAgent,
    headers: {
      authorization: `Basic ${auth}`,
      accept: 'application/json',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.body.text();
  let parsed: any = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    // not JSON — leave as text
  }
  return { status: response.statusCode, body: parsed };
};

export const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Polls `check` until it returns a truthy value or `timeoutMs` elapses.
 * @template T
 * @param {() => Promise<T>} check
 * @param {{ timeoutMs?: number; intervalMs?: number; description?: string }} [options]
 * @returns {Promise<T>}
 */
export const waitFor = async <T>(
  check: () => Promise<T>,
  { timeoutMs = 60_000, intervalMs = 1_000, description = 'condition' } = {}
): Promise<T> => {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const result = await check();
      if (result) {
        return result;
      }
    } catch (err) {
      lastError = err;
    }
    await sleep(intervalMs);
  }
  const reason = lastError instanceof Error ? ` (last error: ${lastError.message})` : '';
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${description}${reason}`);
};

export type CliResult = { code: number; stdout: string; stderr: string };

/**
 * Forwards a child process stream to `out`, one line at a time, indented so it reads as part of
 * the mocha report. Returns the full captured text once the stream ends.
 */
const relay = (stream: NodeJS.ReadableStream, out: NodeJS.WritableStream, prefix: string): Promise<string> =>
  new Promise(resolve => {
    let captured = '';
    let pending = '';
    stream.setEncoding('utf8');
    stream.on('data', (chunk: string) => {
      captured += chunk;
      pending += chunk;
      const lines = pending.split('\n');
      pending = lines.pop() ?? '';
      for (const line of lines) {
        out.write(`${prefix}${line}\n`);
      }
    });
    stream.on('end', () => {
      if (pending) {
        out.write(`${prefix}${pending}\n`);
      }
      resolve(captured);
    });
  });

/**
 * Runs the archiving CLI (`src/index.ts`) against the instance under test, exactly as a user would.
 * Its output is streamed into the test report as it happens and also returned for assertions.
 * @param {string} csvPath
 * @param {string[]} [extraArgs] - e.g. `['--skip-header']`
 * @returns {Promise<CliResult>} never rejects on a non-zero exit; inspect `code` instead
 */
export const runCli = async (csvPath: string, extraArgs: string[] = []): Promise<CliResult> => {
  const tsxCli = require.resolve('tsx/cli');
  const args = [tsxCli, 'src/index.ts', csvPath, '--url', chtUrl(), ...extraArgs];
  const child = spawn(process.execPath, args, {
    cwd: process.cwd(),
    // tsx re-spawns node, so the warning switch has to travel through the environment
    env: { ...process.env, NODE_TLS_REJECT_UNAUTHORIZED: '0', NODE_NO_WARNINGS: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  console.log('      ┌─ archiving CLI');
  const [stdout, stderr, code] = await Promise.all([
    relay(child.stdout, process.stdout, '      │ '),
    relay(child.stderr, process.stderr, '      │ [stderr] '),
    new Promise<number>((resolve, reject) => {
      child.on('error', reject);
      child.on('close', exitCode => resolve(exitCode ?? -1));
    }),
  ]);
  console.log(`      └─ exit code ${code}`);
  return { code, stdout, stderr };
};

/**
 * Looks up many docs at once; returns one row per key, in key order.
 * @param {string} db
 * @param {string[]} keys
 * @param {boolean} [includeDocs]
 * @returns {Promise<any[]>} `_all_docs` rows — missing keys have `error: 'not_found'`
 */
export const allDocs = async (db: string, keys: string[], includeDocs = false): Promise<any[]> => {
  const rows: any[] = [];
  for (let i = 0; i < keys.length; i += 1000) {
    const res = await api('POST', `/${db}/_all_docs${includeDocs ? '?include_docs=true' : ''}`, { keys: keys.slice(i, i + 1000) });
    if (res.status !== 200) {
      throw new Error(`_all_docs on ${db} failed: ${res.status} ${JSON.stringify(res.body)}`);
    }
    rows.push(...res.body.rows);
  }
  return rows;
};

/**
 * Keys of `_all_docs` rows that came back with an error (i.e. the requested doc does not exist).
 * @param {any[]} rows
 * @returns {string[]}
 */
export const getErroredKeys = (rows: any[]): string[] => rows.filter(row => row.error).map(row => row.key);

/**
 * Ids of `_all_docs` rows that resolved to an existing doc.
 * @param {any[]} rows
 * @returns {string[]}
 */
export const getValidIds = (rows: any[]): string[] => rows.filter(row => !row.error).map(row => row.id);

const TRANSITIONS_SEQ = '_local/transitions-seq';

/**
 * Moves sentinel's changes-feed bookmark forward so that, when it next (re)starts, it skips the
 * seeded docs instead of processing them at a few dozen per second. Only effective while sentinel
 * is not running: a running sentinel rewrites the bookmark after every change it processes.
 * @param {string} [seq] - defaults to medic's current `update_seq`
 * @returns {Promise<void>}
 */
export const skipToSeq = async (seq?: string): Promise<void> => {
  if (!seq) {
    const info = await api('GET', '/medic');
    seq = info.body.update_seq as string;
  }
  const existing = await api('GET', `/medic-sentinel/${TRANSITIONS_SEQ}`);
  const doc = existing.status === 200 ? existing.body : { _id: TRANSITIONS_SEQ };
  doc.value = seq;
  const res = await api('PUT', `/medic-sentinel/${TRANSITIONS_SEQ}`, doc);
  if (res.status !== 201) {
    throw new Error(`Failed to advance ${TRANSITIONS_SEQ}: ${res.status} ${JSON.stringify(res.body)}`);
  }
};

/**
 * Fallback for instances whose sentinel we cannot stop (`CHT_URL` mode): wait until sentinel has
 * processed every change in medic, i.e. `medic/_changes?since=<its bookmark>` is empty and stays
 * empty. Slow for large seeds — sentinel manages a few dozen changes per second.
 * @param {{ timeoutMs?: number; intervalMs?: number }} [options]
 * @returns {Promise<void>}
 */
export const waitForSentinelToCatchUp = async ({ timeoutMs = 45 * 60_000, intervalMs = 5000 } = {}): Promise<void> => {
  let quietPolls = 0;
  let lastReported = -1;
  await waitFor(async () => {
    const marker = await api('GET', `/medic-sentinel/${TRANSITIONS_SEQ}`);
    if (marker.status !== 200) {
      return false;
    }
    const changes = await api('GET', `/medic/_changes?since=${encodeURIComponent(marker.body.value)}&limit=1`);
    const backlog = changes.body.results.length + (changes.body.pending ?? 0);
    if (backlog !== lastReported) {
      console.log(`      sentinel backlog: ${backlog} changes`);
      lastReported = backlog;
    }
    quietPolls = backlog === 0 ? quietPolls + 1 : 0;
    return quietPolls >= 3; // ~15s with nothing left, so in-flight changes have been written too
  }, { timeoutMs, intervalMs, description: 'sentinel to process all changes in medic' });
};

/**
 * The `-info` doc sentinel would have created for a doc.
 * @param {string} docId
 * @returns {Record<string, any>}
 */
const infoDoc = (docId: string): Record<string, any> => {
  const now = new Date().toISOString();
  return {
    _id: `${docId}-info`,
    type: 'info',
    doc_id: docId,
    initial_replication_date: now,
    latest_replication_date: now,
    transitions: {},
  };
};

/**
 * Seeds docs into medic the way the archiver expects to find them — each with an `-info` doc in
 * medic-sentinel — without sentinel processing them: the info docs are written directly and
 * sentinel's bookmark is moved past the new changes. When the hooks were able to stop sentinel
 * that is all it takes; otherwise we have to wait for sentinel to work through the changes.
 * @param {Record<string, any>[]} docs
 * @param {{ newEdits?: boolean }} [options] - `newEdits: false` writes the given `_rev`s as-is
 * @returns {Promise<void>}
 */
export const seedMedicDocs = async (docs: Record<string, any>[], options: { newEdits?: boolean } = {}): Promise<void> => {
  const ids = [...new Set(docs.map(doc => doc._id as string))];
  await bulkDocs('medic-sentinel', ids.map(infoDoc));
  await bulkDocs('medic', docs, options);
  await skipToSeq();
  if (process.env.E2E_SENTINEL_STOPPED !== '1') {
    console.log('      sentinel is running (CHT_URL mode) — waiting for it to process the seeded docs...');
    await waitForSentinelToCatchUp();
  }
};

/**
 * Writes docs in chunks through `_bulk_docs`, failing on any per-doc error.
 * @param {string} db
 * @param {Record<string, any>[]} docs
 * @param {{ newEdits?: boolean }} [options] - `newEdits: false` writes the given `_rev`s as-is
 * @returns {Promise<void>}
 */
export const bulkDocs = async (db: string, docs: Record<string, any>[], { newEdits = true } = {}): Promise<void> => {
  for (let i = 0; i < docs.length; i += 500) {
    const res = await api('POST', `/${db}/_bulk_docs`, { docs: docs.slice(i, i + 500), new_edits: newEdits });
    if (res.status !== 201) {
      throw new Error(`_bulk_docs on ${db} failed: ${res.status} ${JSON.stringify(res.body).slice(0, 500)}`);
    }
    const errors = res.body.filter((r: any) => r.error);
    if (errors.length) {
      throw new Error(`_bulk_docs on ${db}: ${errors.length} errors, first: ${JSON.stringify(errors[0])}`);
    }
  }
};
