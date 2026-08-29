/// <reference types="mocha" />
import { expect } from 'chai';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { api, runCli, seedMedicDocs } from './utils';

const uniq = `e2e-${Date.now()}`;
const id = (suffix: string) => `${uniq}-${suffix}`;

const ATTACHMENT_TEXT = 'hello from the archiving e2e test';

/** Docs whose type is archivable — expected to move to medic-archive. */
const archivable: Record<string, any>[] = [
  // place_id / patient_id set up front so sentinel's shortcode transition leaves the docs alone
  { _id: id('clinic'), type: 'clinic', name: 'E2E Clinic', place_id: '54321', reported_date: 1700000000000 },
  { _id: id('person'), type: 'person', name: 'E2E Person', patient_id: '12345', parent: { _id: id('clinic') }, reported_date: 1700000000001 },
  {
    _id: id('report'),
    type: 'data_record',
    form: 'e2e',
    reported_date: 1700000000002,
    fields: { note: 'has an attachment' },
    _attachments: {
      'note.txt': { content_type: 'text/plain', data: Buffer.from(ATTACHMENT_TEXT).toString('base64') },
    },
  },
];
/** Same id, two conflicting revisions written with new_edits=false. */
const conflicted = {
  _id: id('conflicted'),
  revs: ['1-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', '1-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'],
};
/** Not an archivable type — must be left untouched. */
const notArchivable = { _id: id('feedback'), type: 'feedback', info: 'leave me alone', reported_date: 1700000000003 };
const missingId = id('does-not-exist');

const archivableIds = [...archivable.map(d => d._id), conflicted._id];
const allIds = [...archivableIds, notArchivable._id, missingId];

/** The docs as they were in medic immediately before archiving, keyed by id. */
const originals: Record<string, any> = {};
let csvPath: string;

const getDoc = (db: string, docId: string, query = '') => api('GET', `/${db}/${encodeURIComponent(docId)}${query}`);

/**
 * CHT 4.x keeps its own change log in medic-audit (entries like `{ rev, request_id, user, date,
 * service }`), so the tool's `{ date, archived: true }` entries live alongside them.
 */
const archiveEntries = (auditDoc: any): any[] => (auditDoc?.history ?? []).filter((entry: any) => entry.archived);

describe('archiving e2e', function () {
  before(async function () {
    // ---- seed medic (with info docs, sentinel skipped) ----
    await seedMedicDocs([...archivable, notArchivable]);
    await seedMedicDocs(
      conflicted.revs.map(rev => ({ _id: conflicted._id, _rev: rev, type: 'person', patient_id: '67890', name: `conflict ${rev}` })),
      { newEdits: false }
    );

    // ---- snapshot medic as the tool will see it ----
    for (const docId of archivableIds) {
      const res = await getDoc('medic', docId, '?attachments=true');
      expect(res.status).to.equal(200);
      originals[docId] = res.body;
    }

    // ---- CSV: header row, a quoted id, a blank line ----
    const lines = ['_id', ...allIds.map((i, idx) => (idx === 1 ? `"${i}"` : i))];
    lines.splice(3, 0, '');
    csvPath = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'archiving-e2e-')), 'ids.csv');
    await fs.writeFile(csvPath, lines.join('\r\n') + '\r\n');
  });

  after(async function () {
    if (csvPath) {
      await fs.rm(path.dirname(csvPath), { recursive: true, force: true });
    }
  });

  describe('first run', function () {
    let result: Awaited<ReturnType<typeof runCli>>;

    before(async function () {
      result = await runCli(csvPath, ['--skip-header']);
    });

    it('exits successfully and reports what happened', function () {
      expect(result.code, `stderr:\n${result.stderr}\nstdout:\n${result.stdout}`).to.equal(0);
      expect(result.stdout).to.include(`ids read:  ${allIds.length}`);
      expect(result.stdout).to.include(`archived:  ${archivableIds.length}`);
      expect(result.stdout).to.include('skipped:   2');
      // skipped ids are reported as a warning, which goes to stderr
      expect(result.stderr).to.include(notArchivable._id);
      expect(result.stderr).to.include(missingId);
      expect(result.stdout + result.stderr).to.not.include('pass@', 'credentials must not be logged');
    });

    it('copies archivable docs to medic-archive, preserving rev and attachments', async function () {
      for (const docId of archivableIds) {
        const res = await getDoc('medic-archive', docId, '?attachments=true');
        expect(res.status, `${docId} in medic-archive`).to.equal(200);

        const original = originals[docId];
        expect(res.body._rev).to.equal(original._rev);
        expect(res.body.archive_date).to.be.a('number');

        const { archive_date, ...rest } = res.body;
        expect(rest).to.deep.equal(original);
      }
      const archivedReport = await getDoc('medic-archive', id('report'), '?attachments=true');
      const attachment = archivedReport.body._attachments['note.txt'];
      expect(Buffer.from(attachment.data, 'base64').toString()).to.equal(ATTACHMENT_TEXT);
    });

    it('purges archived docs from medic, leaving no trace in the changes feed', async function () {
      for (const docId of archivableIds) {
        const res = await getDoc('medic', docId);
        expect(res.status, `${docId} should be gone from medic`).to.equal(404);
        const allRevs = await getDoc('medic', docId, '?open_revs=all');
        expect(allRevs.body, `${docId} should have no surviving leaf revisions`).to.satisfy(
          (body: any) => body === '' || body.length === 0 || allRevs.status === 404
        );
      }
      const changes = await api('GET', '/medic/_changes');
      expect(changes.status).to.equal(200);
      const changedIds = changes.body.results.map((r: any) => r.id);
      for (const docId of archivableIds) {
        expect(changedIds, `${docId} in medic/_changes`).to.not.include(docId);
      }
    });

    it('does not create stray docs in the purged databases', async function () {
      for (const db of ['medic', 'medic-sentinel']) {
        const res = await api('GET', `/${db}/_all_docs?include_docs=true`);
        const strays = res.body.rows.filter((row: any) =>
          Object.keys(row.doc).some(key => key.startsWith(uniq)));
        expect(strays.map((row: any) => row.id), `docs in ${db} keyed by our ids`).to.be.empty;
      }
    });

    it('purges the info docs from medic-sentinel', async function () {
      for (const docId of archivableIds) {
        const res = await getDoc('medic-sentinel', `${docId}-info`);
        expect(res.status, `${docId}-info should be gone from medic-sentinel`).to.equal(404);
      }
      // info doc of the doc that was not archived must survive
      const kept = await getDoc('medic-sentinel', `${notArchivable._id}-info`);
      expect(kept.status).to.equal(200);
    });

    it('records an archive entry in medic-audit', async function () {
      for (const docId of archivableIds) {
        const res = await getDoc('medic-audit', docId);
        expect(res.status, `${docId} in medic-audit`).to.equal(200);
        const entries = archiveEntries(res.body);
        expect(entries, `archive entries for ${docId}`).to.have.lengthOf(1);
        expect(new Date(entries[0].date).getTime()).to.be.closeTo(Date.now(), 10 * 60 * 1000);
      }
    });

    it('leaves non-archivable docs untouched', async function () {
      const inMedic = await getDoc('medic', notArchivable._id);
      expect(inMedic.status).to.equal(200);
      expect(inMedic.body.info).to.equal(notArchivable.info);

      expect((await getDoc('medic-archive', notArchivable._id)).status).to.equal(404);
      // CHT itself may have an audit doc for it, but it must carry no archive entry
      expect(archiveEntries((await getDoc('medic-audit', notArchivable._id)).body)).to.be.empty;
      expect((await getDoc('medic-audit', missingId)).status).to.equal(404);
    });
  });

  describe('second run with the same ids', function () {
    let result: Awaited<ReturnType<typeof runCli>>;

    before(async function () {
      result = await runCli(csvPath, ['--skip-header']);
    });

    it('is a no-op that still exits successfully', function () {
      expect(result.code, `stderr:\n${result.stderr}\nstdout:\n${result.stdout}`).to.equal(0);
      expect(result.stdout).to.include('archived:  0');
      expect(result.stdout).to.include(`skipped:   ${allIds.length}`);
    });

    it('does not duplicate audit history or touch the archive', async function () {
      for (const docId of archivableIds) {
        const audit = await getDoc('medic-audit', docId);
        expect(archiveEntries(audit.body), `archive entries for ${docId}`).to.have.lengthOf(1);
        const archived = await getDoc('medic-archive', docId);
        expect(archived.body._rev).to.equal(originals[docId]._rev);
      }
    });
  });

  describe('bad input', function () {
    it('fails with a usage error when the CSV path is missing', async function () {
      const result = await runCli('', []);
      expect(result.code).to.equal(1);
      expect(result.stderr).to.include('Missing CSV path');
    });

    it('fails when the CSV file does not exist', async function () {
      const result = await runCli('/nonexistent/ids.csv', []);
      expect(result.code).to.equal(1);
      expect(result.stderr).to.include('ENOENT');
    });
  });
});
