/// <reference types="mocha" />
/**
 * Mocha root hooks: bring up a local CHT instance with docker compose before the e2e suite and
 * tear it down afterwards.
 *
 * Environment:
 *  - CHT_URL   skip docker entirely and run against this already-running instance
 *              (must include admin credentials, e.g. https://admin:pass@localhost:10443)
 *  - KEEP_CHT  when set, leave the docker instance running after the tests
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as path from 'node:path';
import { api, sleep, waitFor } from './utils';

const execFileAsync = promisify(execFile);

const COMPOSE_DIR = path.resolve(__dirname, 'cht-docker');
const COMPOSE_PROJECT = 'archiving-box-e2e';
const COMPOSE_ARGS = [
  'compose',
  '-p', COMPOSE_PROJECT,
  '--env-file', path.join(COMPOSE_DIR, 'e2e.env'),
  '-f', path.join(COMPOSE_DIR, 'cht-couchdb.yml'),
  '-f', path.join(COMPOSE_DIR, 'cht-core.yml'),
  '-f', path.join(COMPOSE_DIR, 'e2e-override.yml'),
];
// must match e2e.env
const DOCKER_CHT_URL = 'https://admin:pass@localhost:10443';

const STARTUP_TIMEOUT_MS = 10 * 60 * 1000;

const compose = async (...args: string[]): Promise<string> => {
  const { stdout, stderr } = await execFileAsync('docker', [...COMPOSE_ARGS, ...args], { maxBuffer: 50 * 1024 * 1024 });
  return stdout + stderr;
};

/**
 * `docker compose up` pulls any missing images, and public.ecr.aws rate-limits anonymous pulls
 * aggressively, so retry with backoff when that is the failure.
 */
const composeUp = async (attempts = 5): Promise<void> => {
  for (let attempt = 1; ; attempt++) {
    try {
      await compose('up', '-d', '--quiet-pull');
      return;
    } catch (err: any) {
      const message: string = err?.stderr || err?.message || String(err);
      const rateLimited = /toomanyrequests|Rate exceeded|TLS handshake timeout|EOF/i.test(message);
      if (!rateLimited || attempt >= attempts) {
        throw err;
      }
      const delayMs = attempt * 30_000;
      console.log(`    image pull rate-limited (attempt ${attempt}/${attempts}), retrying in ${delayMs / 1000}s...`);
      await sleep(delayMs);
    }
  }
};

const waitForCht = async (): Promise<void> => {
  console.log('    waiting for CHT API...');
  // while the API is installing it answers every route with HTTP 200 and an HTML progress page,
  // so a status check alone is not enough — the body has to be the expected JSON
  await waitFor(async () => {
    const res = await api('GET', '/api/info');
    return res.status === 200 && typeof res.body === 'object' && 'version' in res.body;
  }, {
    timeoutMs: STARTUP_TIMEOUT_MS,
    intervalMs: 3000,
    description: 'CHT API to respond on /api/info',
  });

  console.log('    waiting for CHT API to finish installing...');
  await waitFor(async () => {
    const [ddoc, sentinelDb] = await Promise.all([
      api('GET', '/medic/_design/medic-client'),
      api('GET', '/medic-sentinel'),
    ]);
    return ddoc.status === 200 && ddoc.body?._id === '_design/medic-client'
      && sentinelDb.status === 200 && sentinelDb.body?.db_name === 'medic-sentinel';
  }, {
    timeoutMs: STARTUP_TIMEOUT_MS,
    intervalMs: 3000,
    description: 'medic-client ddoc and medic-sentinel db to exist',
  });
};

let startedDocker = false;

export const mochaHooks = {
  async beforeAll(this: Mocha.Context) {
    this.timeout(STARTUP_TIMEOUT_MS + 60_000);

    if (process.env.CHT_URL) {
      process.env.E2E_CHT_URL = process.env.CHT_URL;
      console.log(`    using existing CHT instance at ${new URL(process.env.CHT_URL).host}`);
      return;
    }

    process.env.E2E_CHT_URL = DOCKER_CHT_URL;
    console.log('    starting CHT with docker compose...');
    await composeUp();
    startedDocker = true;

    try {
      await waitForCht();
    } catch (err) {
      console.error(await compose('logs', '--tail', '40', 'api', 'couchdb', 'nginx').catch(() => '(could not read logs)'));
      throw err;
    }
    console.log('    CHT is up');

    // Sentinel would process every seeded doc at a few dozen per second, re-saving `-info` docs
    // the archiver may already have purged. The tests seed the info docs themselves, so sentinel is
    // simply kept off for the duration of the run (see `seedMedicDocs`).
    await compose('stop', 'sentinel');
    process.env.E2E_SENTINEL_STOPPED = '1';
    console.log('    sentinel stopped for the duration of the tests');
  },

  async afterAll(this: Mocha.Context) {
    this.timeout(120_000);
    if (!startedDocker) {
      return;
    }
    if (process.env.KEEP_CHT) {
      console.log(`    KEEP_CHT set — leaving CHT running at ${DOCKER_CHT_URL}`);
      return;
    }
    console.log('    stopping CHT...');
    await compose('down', '-v', '--remove-orphans');
  },
};
