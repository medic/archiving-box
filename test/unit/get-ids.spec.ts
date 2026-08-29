/// <reference types="mocha" />
import { expect } from 'chai';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { getIds, getIdsInBatches } from '../../src/get-ids';

const collect = async (gen: AsyncGenerator<string[]>): Promise<string[][]> => {
  const batches: string[][] = [];
  for await (const batch of gen) {
    batches.push(batch);
  }
  return batches;
};

describe('get-ids', () => {
  let dir: string;
  const write = async (name: string, content: string): Promise<string> => {
    const file = path.join(dir, name);
    await fs.writeFile(file, content);
    return file;
  };

  before(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'archiving-unit-'));
  });
  after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  describe('getIds', () => {
    it('reads one id per line, trimming whitespace and surrounding quotes', async () => {
      const file = await write('basic.csv', 'abc\n  def  \n"ghi"\n"  jkl "\n');
      expect(await getIds(file, false)).to.deep.equal(['abc', 'def', 'ghi', '  jkl ']);
    });

    it('skips blank lines and handles CRLF line endings', async () => {
      const file = await write('crlf.csv', 'a\r\n\r\nb\r\n   \r\nc');
      expect(await getIds(file, false)).to.deep.equal(['a', 'b', 'c']);
    });

    it('drops the first non-blank line when skipHeader is set', async () => {
      const file = await write('header.csv', '\n_id\nx\ny\n');
      expect(await getIds(file, true)).to.deep.equal(['x', 'y']);
      expect(await getIds(file, false)).to.deep.equal(['_id', 'x', 'y']);
    });

    it('returns an empty list for an empty or header-only file', async () => {
      expect(await getIds(await write('empty.csv', ''), false)).to.deep.equal([]);
      expect(await getIds(await write('header-only.csv', '_id\n'), true)).to.deep.equal([]);
    });

    it('rejects with ENOENT for a missing file', async () => {
      const err = await getIds(path.join(dir, 'nope.csv'), false).catch(e => e);
      expect(err).to.be.instanceOf(Error);
      expect(err.code).to.equal('ENOENT');
    });
  });

  describe('getIdsInBatches', () => {
    it('yields the same ids as getIds, in order', async () => {
      const file = await write('same.csv', '_id\r\n"a"\r\n\r\n b \r\nc\n');
      const batches = await collect(getIdsInBatches(file, true));
      expect(batches.flat()).to.deep.equal(await getIds(file, true));
    });

    it('splits into batches of 1000 with a shorter final batch', async () => {
      const ids = Array.from({ length: 2500 }, (_, i) => `id-${i}`);
      const file = await write('large.csv', ids.join('\n'));
      const batches = await collect(getIdsInBatches(file, false));
      expect(batches.map(b => b.length)).to.deep.equal([1000, 1000, 500]);
      expect(batches.flat()).to.deep.equal(ids);
    });

    it('does not count the header or blank lines towards a batch', async () => {
      const ids = Array.from({ length: 1000 }, (_, i) => `id-${i}`);
      const file = await write('exact.csv', ['_id', '', ...ids, ''].join('\n'));
      const batches = await collect(getIdsInBatches(file, true));
      expect(batches).to.have.lengthOf(1);
      expect(batches[0]).to.deep.equal(ids);
    });

    it('yields nothing for an empty file', async () => {
      expect(await collect(getIdsInBatches(await write('empty2.csv', '\n\n'), false))).to.deep.equal([]);
    });

    it('rejects with ENOENT before yielding anything for a missing file', async () => {
      const err = await collect(getIdsInBatches(path.join(dir, 'nope.csv'), false)).catch(e => e);
      expect(err.code).to.equal('ENOENT');
    });
  });
});
