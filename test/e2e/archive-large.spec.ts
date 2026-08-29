/// <reference types="mocha" />
import { expect } from 'chai';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { allDocs, api, getErroredKeys, getValidIds, runCli, seedMedicDocs } from './utils';

/** Enough ids for several CLI batches (1000 ids each) and many fetch chunks (100 docs each). */
const ARCHIVABLE_COUNT = 30000;
const NOT_ARCHIVABLE_COUNT = 500;
const MISSING_COUNT = 500;

const uniq = `e2e-large-${Date.now()}`;

const archivableTypes = ['person', 'clinic', 'data_record', 'health_center', 'task'];

const archivableDocs: Record<string, any>[] = Array.from({ length: ARCHIVABLE_COUNT }, (_, i) => {
  const type = archivableTypes[i % archivableTypes.length];
  const doc: Record<string, any> = {
    _id: `${uniq}-doc-${String(i).padStart(5, '0')}`,
    type,
    name: `Large e2e doc ${i}`,
    reported_date: 1700000000000 + i,
    fields: { index: i, note: 'x'.repeat(200) },
  };
  // sentinel's shortcode transition (`generate_patient_id_on_people`, enabled by default) writes a
  // new revision of every person without a patient_id and every place without a place_id, at only
  // a few docs per second — seeding them up front keeps sentinel from editing docs underneath
  // the archiver
  if (type === 'person') {
    doc.patient_id = String(10000 + i);
  } else if (type === 'clinic' || type === 'health_center') {
    doc.place_id = String(50000 + i);
  }
  if (i % 10 === 0) {
    doc._attachments = {
      'note.txt': { content_type: 'text/plain', data: Buffer.from(`attachment for doc ${i}`).toString('base64') },
    };
  }
  return doc;
});
const notArchivableDocs: Record<string, any>[] = Array.from({ length: NOT_ARCHIVABLE_COUNT }, (_, i) => ({
  _id: `${uniq}-keep-${String(i).padStart(3, '0')}`,
  type: 'feedback',
  info: `keep me ${i}`,
}));
const missingIds = Array.from({ length: MISSING_COUNT }, (_, i) => `${uniq}-missing-${String(i).padStart(3, '0')}`);

const archivableIds = archivableDocs.map(d => d._id);
const notArchivableIds = notArchivableDocs.map(d => d._id);

/**
 * All ids in CSV order: the non-archivable and missing ones spread evenly through the archivable
 * ones, so every CLI batch contains a few of each. Works for any combination of counts.
 */
const buildCsvIds = (): string[] => {
  const extras = [...notArchivableIds, ...missingIds];
  const every = Math.max(1, Math.floor(archivableIds.length / extras.length));
  const ids: string[] = [];
  let nextExtra = 0;
  archivableIds.forEach((id, i) => {
    ids.push(id);
    if (i % every === every - 1 && nextExtra < extras.length) {
      ids.push(extras[nextExtra++]);
    }
  });
  ids.push(...extras.slice(nextExtra)); // whatever did not fit into the interleaving
  return ids;
};
const csvIds = buildCsvIds();

/** medic revs as they were right before archiving. */
const originalRevs: Record<string, string> = {};
let csvPath: string;

describe(`archiving e2e — large run (${csvIds.length} ids)`, function () {
  this.timeout(10 * 60 * 1000);

  before(async function () {
    console.log(`      seeding ${archivableDocs.length + notArchivableDocs.length} docs...`);
    await seedMedicDocs([...archivableDocs, ...notArchivableDocs]);

    for (const row of await allDocs('medic', archivableIds)) {
      expect(row.error, `${row.key} should exist in medic`).to.be.undefined;
      originalRevs[row.id] = row.value.rev;
    }

    csvPath = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'archiving-e2e-large-')), 'ids.csv');
    await fs.writeFile(csvPath, ['_id', ...csvIds].join('\n') + '\n');
  });

  after(async function () {
    if (csvPath) {
      await fs.rm(path.dirname(csvPath), { recursive: true, force: true });
    }
  });

  let result: Awaited<ReturnType<typeof runCli>>;

  before(async function () {
    result = await runCli(csvPath, ['--skip-header']);
  });

  it('exits successfully and reports the totals', function () {
    expect(result.code, `stderr:\n${result.stderr}`).to.equal(0);
    expect(result.stdout).to.include(`ids read:  ${csvIds.length}`);
    expect(result.stdout).to.include(`archived:  ${ARCHIVABLE_COUNT}`);
    expect(result.stdout).to.include(`skipped:   ${NOT_ARCHIVABLE_COUNT + MISSING_COUNT}`);
    const expectedBatches = Math.ceil(csvIds.length / 1000);
    expect(result.stdout).to.include(`Batch ${expectedBatches} done`);
    expect(result.stdout).to.not.include(`Batch ${expectedBatches + 1}`);
  });

  it('copies every archivable doc to medic-archive with its original rev', async function () {
    const rows = await allDocs('medic-archive', archivableIds, true);
    const missing = getErroredKeys(rows);
    expect(missing, 'ids missing from medic-archive').to.be.empty;
    for (const row of rows) {
      expect(row.value.rev, row.id).to.equal(originalRevs[row.id]);
      expect(row.doc.archive_date, row.id).to.be.a('number');
    }
    const withAttachments = rows.filter(row => row.doc._attachments?.['note.txt']);
    expect(withAttachments).to.have.lengthOf(ARCHIVABLE_COUNT / 10);
  });

  it('purges every archived doc from medic and its info doc from medic-sentinel', async function () {
    const inMedic = await allDocs('medic', archivableIds);
    expect(getValidIds(inMedic), 'still in medic').to.be.empty;

    const infoDocs = await allDocs('medic-sentinel', archivableIds.map(id => `${id}-info`));
    expect(getValidIds(infoDocs), 'info docs still in medic-sentinel').to.be.empty;

    const changes = await api('GET', '/medic/_changes');
    const archivedSet = new Set(archivableIds);
    const leaked = changes.body.results.map((r: any) => r.id).filter((id: string) => archivedSet.has(id));
    expect(leaked, 'archived ids visible in medic/_changes').to.be.empty;
  });

  it('records exactly one archive entry per archived doc in medic-audit', async function () {
    const rows = await allDocs('medic-audit', archivableIds, true);
    const missing = getErroredKeys(rows);
    expect(missing, 'ids missing from medic-audit').to.be.empty;

    const wrongCount = rows.filter(row => row.doc.history.filter((e: any) => e.archived).length !== 1);
    expect(wrongCount.map(row => row.id), 'docs without exactly one archive entry').to.be.empty;
  });

  it('leaves the non-archivable docs in place', async function () {
    const inMedic = await allDocs('medic', notArchivableIds);
    expect(getErroredKeys(inMedic), 'non-archivable docs missing from medic').to.be.empty;

    const inArchive = await allDocs('medic-archive', notArchivableIds);
    expect(getValidIds(inArchive), 'non-archivable docs in medic-archive').to.be.empty;

    const infoDocs = await allDocs('medic-sentinel', notArchivableIds.map(id => `${id}-info`));
    expect(getErroredKeys(infoDocs), 'info docs of kept docs missing').to.be.empty;
  });
});
