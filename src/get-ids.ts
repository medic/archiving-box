import * as fs from 'node:fs';
import { createInterface } from 'node:readline';

const BATCH_SIZE = 1000;

/**
 * Extracts a doc id from one CSV line: trims whitespace and strips surrounding double quotes.
 * @param {string} line
 * @returns {string} the doc id, or an empty string for a blank line
 */
const parseCell = (line:string): string => line.trim().replace(/^"(.*)"$/, '$1');

export const getIds = async (filename:string, skipHeader:boolean): Promise<string[]> => {
  const contents = await fs.promises.readFile(filename, 'utf8');
  const contentLines = contents.split('\n');
  return contentLines.map(parseCell).filter(Boolean).slice(skipHeader?1:0);
};

/**
 * Streams doc ids out of a CSV file in fixed-size batches, so arbitrarily large files never
 * have to be held in memory.
 * @param {string} filename
 * @param {boolean} skipHeader - drop the first non-blank line
 * @returns {AsyncGenerator<string[]>}
 */
export const getIdsInBatches = async function* (filename:string, skipHeader:boolean): AsyncGenerator<string[]> {
  await fs.promises.access(filename); // fail early with a plain ENOENT instead of a stream error

  const lines = createInterface({
    input: fs.createReadStream(filename, { encoding: 'utf8' }),
    crlfDelay: Infinity,
  });

  let skip = skipHeader;
  let batch:string[] = [];
  for await (const line of lines) {
    const id = parseCell(line);
    if (!id) {
      continue;
    }
    if (skip) {
      skip = false;
      continue;
    }
    batch.push(id);
    if (batch.length === BATCH_SIZE) {
      yield batch;
      batch = [];
    }
  }
  if (batch.length) {
    yield batch;
  }
};
