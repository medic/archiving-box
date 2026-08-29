import { parseArgs } from 'node:util';
import { setEnvironment } from './environment';
import { getIdsInBatches } from './get-ids';
import { archiveBatch } from './archive';
import { initDbs } from './db';

const { values, positionals } = parseArgs({
  options: {
    'skip-header': { type: 'boolean', default: false },
    url: { type: 'string' },
  },
  allowPositionals: true,
});

/**
 * The instance URL with any embedded credentials removed, safe to print.
 * @param {string} url
 * @returns {string}
 */
const redactUrl = (url:string): string => {
  try {
    const parsed = new URL(url);
    parsed.username = '';
    parsed.password = '';
    return parsed.toString();
  } catch {
    return url;
  }
};

const formatDuration = (ms:number): string => {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) {
    return `${seconds}s`;
  }
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
};

async function main() {
  const [ csvPath ] = positionals;
  const instanceUrl = values.url;

  if (!instanceUrl) {
    throw new Error('Missing instance URL. Usage: archive <ids.csv> --url <instance url> [--skip-header]');
  }
  if (!csvPath) {
    throw new Error('Missing CSV path. Usage: archive <ids.csv> --url <instance url> [--skip-header]');
  }

  console.info(`Archiving docs listed in ${csvPath}`);
  console.info(`  instance:    ${redactUrl(instanceUrl)}`);
  console.info(`  skip header: ${values['skip-header'] ? 'yes' : 'no'}`);
  console.info('');

  setEnvironment(instanceUrl);
  initDbs();

  const started = Date.now();
  let batchNumber = 0;
  let totalIds = 0;
  let totalArchived = 0;
  let totalSkipped = 0;

  for await (const batch of getIdsInBatches(csvPath, values['skip-header'])) {
    batchNumber++;
    totalIds += batch.length;
    console.info(`Batch ${batchNumber}: ${batch.length} ids (${totalIds} read so far)`);

    const result = await archiveBatch(batch);
    totalArchived += result.archived;
    totalSkipped += result.skipped;

    console.info(`Batch ${batchNumber} done: ${result.archived} archived, ${result.skipped} skipped` +
      ` (running total: ${totalArchived} archived, ${totalSkipped} skipped)`);
    console.info('');
  }

  if (!batchNumber) {
    console.warn(`No ids found in ${csvPath}`);
    return;
  }

  console.info(`Finished in ${formatDuration(Date.now() - started)}`);
  console.info(`  ids read:  ${totalIds}`);
  console.info(`  archived:  ${totalArchived}`);
  console.info(`  skipped:   ${totalSkipped}`);
}

main().catch(err => {
  console.error('');
  console.error('Archiving failed:', err?.message || err);
  if (err?.code) {
    console.error('Error code:', err.code);
  }
  if (err?.cause) {
    console.error('Cause:', err.cause?.message || err.cause);
  }
  if (err?.body) {
    console.error('Response body:', typeof err.body === 'string' ? err.body : JSON.stringify(err.body));
  }
  process.exitCode = 1;
});

