/// <reference types="mocha" />
import { expect } from 'chai';
import * as sinon from 'sinon';
import PouchDB from 'pouchdb-core';
import * as db from '../../src/db';
import { archiveBatch } from '../../src/archive';

type FakeDb = {
  name: string;
  allDocs: sinon.SinonStub;
  bulkDocs: sinon.SinonStub;
  bulkGet: sinon.SinonStub;
};

const fakeDb = (name: string): FakeDb => ({
  name: `https://admin:pw@cht.example.org/${name}`,
  allDocs: sinon.stub().rejects(new Error(`${name}.allDocs not expected`)),
  bulkDocs: sinon.stub().rejects(new Error(`${name}.bulkDocs not expected`)),
  bulkGet: sinon.stub().rejects(new Error(`${name}.bulkGet not expected`)),
});

/** `_all_docs` rows for the given keys: a doc row when present, a not_found row otherwise. */
const allDocsRows = (keys: string[], docs: Record<string, any>) => ({
  total_rows: Object.keys(docs).length,
  offset: 0,
  rows: keys.map(key => docs[key]
    ? { id: key, key, value: { rev: docs[key]._rev }, doc: docs[key] }
    : { key, error: 'not_found' }),
});

/** `_bulk_get` results: one `ok` leaf per rev, or a not_found error. */
const bulkGetResults = (ids: string[], revs: Record<string, string[]>) => ({
  results: ids.map(id => ({
    id,
    docs: revs[id] ? revs[id].map(rev => ({ ok: { _id: id, _rev: rev } })) : [{ error: { error: 'not_found' } }],
  })),
});

const purgeResponse = (payload: Record<string, string[]>) =>
  new Response(JSON.stringify({ purge_seq: null, purged: payload }), {
    status: 201, headers: { 'content-type': 'application/json' },
  });

describe('archiveBatch', () => {
  let medic: FakeDb;
  let sentinel: FakeDb;
  let archive: FakeDb;
  let audit: FakeDb;
  let fetchStub: sinon.SinonStub;
  let clock: sinon.SinonFakeTimers;
  const NOW = 1_700_000_000_000;

  /** The `_purge` calls made so far, as `{ db, payload }`. */
  const purgeCalls = () => fetchStub.getCalls().map(call => ({
    db: new URL(call.args[0].toString()).pathname.split('/')[1],
    payload: JSON.parse(call.args[1].body) as Record<string, string[]>,
  }));

  beforeEach(() => {
    clock = sinon.useFakeTimers({ now: NOW, toFake: ['Date'] });
    sinon.stub(console, 'info');
    sinon.stub(console, 'warn');
    medic = fakeDb('medic');
    sentinel = fakeDb('medic-sentinel');
    archive = fakeDb('medic-archive');
    audit = fakeDb('medic-audit');
    const fakes: Record<string, FakeDb> = { medic, 'medic-sentinel': sentinel, 'medic-archive': archive, 'medic-audit': audit };
    db.initDbs(name => fakes[name] as unknown as PouchDB.Database);
    // purge: echo the requested payload back as purged
    fetchStub = sinon.stub(globalThis, 'fetch').callsFake(async (_url: any, opts: any) => purgeResponse(JSON.parse(opts.body)));
  });

  afterEach(() => {
    clock.restore();
    sinon.restore();
  });

  it('does nothing for an empty batch', async () => {
    expect(await archiveBatch([])).to.deep.equal({ archived: 0, skipped: 0 });
    expect(await archiveBatch(['', '  '])).to.deep.equal({ archived: 0, skipped: 0 });
    expect(medic.allDocs.called).to.be.false;
    expect(fetchStub.called).to.be.false;
  });

  it('skips missing and non-archivable docs without touching the other databases', async () => {
    medic.allDocs.resolves(allDocsRows(['missing', 'form'], { form: { _id: 'form', _rev: '1-f', type: 'form' } }));

    expect(await archiveBatch(['missing', 'form'])).to.deep.equal({ archived: 0, skipped: 2 });

    expect(archive.bulkDocs.called).to.be.false;
    expect(audit.allDocs.called).to.be.false;
    expect(sentinel.bulkGet.called).to.be.false;
    expect(fetchStub.called).to.be.false;
    expect((console.warn as sinon.SinonStub).firstCall.args.join(' ')).to.include('skipped 2 ids');
  });

  describe('a mixed batch', () => {
    const person = { _id: 'p1', _rev: '3-p', type: 'person', name: 'Ann', patient_id: '123' };
    const report = {
      _id: 'r1', _rev: '1-r', type: 'data_record', form: 'x',
      _attachments: { 'a.txt': { content_type: 'text/plain', data: 'aGk=' } },
    };
    const clinic = { _id: 'c1', _rev: '2-c', type: 'clinic', name: 'Clinic' };
    const feedback = { _id: 'f1', _rev: '1-f', type: 'feedback' };
    const batch = ['p1', 'r1', 'missing', 'c1', 'f1'];

    let result: Awaited<ReturnType<typeof archiveBatch>>;

    beforeEach(async () => {
      medic.allDocs.resolves(allDocsRows(batch, { p1: person, r1: report, c1: clinic, f1: feedback }));
      archive.bulkDocs.resolves([]);
      audit.allDocs.resolves(allDocsRows(['p1', 'r1', 'c1'], {
        // CHT's own audit entry — the archive entry must be appended, not replace it
        p1: { _id: 'p1', _rev: '1-a', history: [{ rev: '3-p', user: 'admin', service: 'api', date: 'x', request_id: 'y' }] },
        // already archived once — must not get a second archive entry
        c1: { _id: 'c1', _rev: '2-a', history: [{ date: 'earlier', archived: true }] },
      }));
      audit.bulkDocs.resolves([{ ok: true, id: 'p1', rev: '2-a' }, { ok: true, id: 'r1', rev: '1-a' }]);
      sentinel.bulkGet.resolves(bulkGetResults(['p1-info', 'r1-info', 'c1-info'], { 'p1-info': ['1-i'], 'r1-info': ['1-j'] }));
      medic.bulkGet.resolves(bulkGetResults(['p1', 'r1', 'c1'], { p1: ['3-p'], r1: ['1-r'], c1: ['2-c', '2-conflict'] }));

      result = await archiveBatch(batch);
    });

    it('reports archived and skipped counts', () => {
      expect(result).to.deep.equal({ archived: 3, skipped: 2 });
    });

    it('fetches the batch from medic with attachments inlined', () => {
      expect(medic.allDocs.calledOnce).to.be.true;
      expect(medic.allDocs.firstCall.args[0]).to.deep.equal({ attachments: true, keys: batch, include_docs: true });
    });

    it('copies archivable docs verbatim (plus archive_date) to medic-archive, keeping their revs', () => {
      expect(archive.bulkDocs.calledOnce).to.be.true;
      const [docs, options] = archive.bulkDocs.firstCall.args;
      expect(options).to.deep.equal({ new_edits: false });
      expect(docs).to.deep.equal([
        { ...person, archive_date: NOW },
        { ...report, archive_date: NOW },
        { ...clinic, archive_date: NOW },
      ]);
    });

    it('appends an archive entry to existing audit docs and creates missing ones, skipping already archived', () => {
      expect(audit.allDocs.firstCall.args[0]).to.deep.equal({ keys: ['p1', 'r1', 'c1'], include_docs: true });
      expect(audit.bulkDocs.calledOnce).to.be.true;
      const written = audit.bulkDocs.firstCall.args[0];
      expect(written.map((d: any) => d._id)).to.deep.equal(['p1', 'r1']);
      expect(written[0]._rev).to.equal('1-a');
      expect(written[0].history).to.have.lengthOf(2);
      expect(written[0].history[1]).to.deep.equal({ date: new Date(NOW), archived: true });
      expect(written[1]).to.deep.equal({ _id: 'r1', _rev: undefined, history: [{ date: new Date(NOW), archived: true }] });
    });

    it('purges the info docs from medic-sentinel and then the docs from medic, every leaf rev included', () => {
      expect(sentinel.bulkGet.firstCall.args[0]).to.deep.equal({ docs: [{ id: 'p1-info' }, { id: 'r1-info' }, { id: 'c1-info' }] });
      expect(medic.bulkGet.firstCall.args[0]).to.deep.equal({ docs: [{ id: 'p1' }, { id: 'r1' }, { id: 'c1' }] });
      expect(purgeCalls()).to.deep.equal([
        { db: 'medic-sentinel', payload: { 'p1-info': ['1-i'], 'r1-info': ['1-j'] } }, // c1-info did not exist
        { db: 'medic', payload: { p1: ['3-p'], r1: ['1-r'], c1: ['2-c', '2-conflict'] } },
      ]);
    });

    it('orders the work so a crash is recoverable: copy, then audit, then purge', () => {
      expect(archive.bulkDocs.calledBefore(audit.bulkDocs)).to.be.true;
      expect(audit.bulkDocs.calledBefore(sentinel.bulkGet)).to.be.true;
      expect(sentinel.bulkGet.calledBefore(medic.bulkGet)).to.be.true;
    });
  });

  it('fetches in chunks of 100 and purges in chunks of 100 per database', async () => {
    const ids = Array.from({ length: 250 }, (_, i) => `d${i}`);
    const docs = Object.fromEntries(ids.map(id => [id, { _id: id, _rev: '1-x', type: 'person', patient_id: id }]));
    medic.allDocs.callsFake(async ({ keys }: { keys: string[] }) => allDocsRows(keys, docs));
    archive.bulkDocs.resolves([]);
    audit.allDocs.callsFake(async ({ keys }: { keys: string[] }) => allDocsRows(keys, {}));
    audit.bulkDocs.resolves([]);
    sentinel.bulkGet.callsFake(async ({ docs: reqs }: { docs: { id: string }[] }) =>
      bulkGetResults(reqs.map(r => r.id), Object.fromEntries(reqs.map(r => [r.id, ['1-i']]))));
    medic.bulkGet.callsFake(async ({ docs: reqs }: { docs: { id: string }[] }) =>
      bulkGetResults(reqs.map(r => r.id), Object.fromEntries(reqs.map(r => [r.id, ['1-x']]))));

    expect(await archiveBatch(ids)).to.deep.equal({ archived: 250, skipped: 0 });

    expect(medic.allDocs.getCalls().map(c => c.args[0].keys.length)).to.deep.equal([100, 100, 50]);
    expect(archive.bulkDocs.getCalls().map(c => c.args[0].length)).to.deep.equal([100, 100, 50]);
    // one audit write and one bulkGet per db for the whole batch
    expect(audit.bulkDocs.calledOnce).to.be.true;
    expect(sentinel.bulkGet.calledOnce).to.be.true;
    expect(medic.bulkGet.calledOnce).to.be.true;

    const calls = purgeCalls();
    expect(calls.map(c => c.db)).to.deep.equal(['medic-sentinel', 'medic-sentinel', 'medic-sentinel', 'medic', 'medic', 'medic']);
    expect(calls.map(c => Object.keys(c.payload).length)).to.deep.equal([100, 100, 50, 100, 100, 50]);
    expect(calls.slice(3).flatMap(c => Object.keys(c.payload))).to.deep.equal(ids);
    expect(calls.slice(0, 3).flatMap(c => Object.keys(c.payload))).to.deep.equal(ids.map(id => `${id}-info`));
  });

  it('skips the purge entirely when none of the docs have leaf revisions', async () => {
    medic.allDocs.resolves(allDocsRows(['p1'], { p1: { _id: 'p1', _rev: '1-p', type: 'person' } }));
    archive.bulkDocs.resolves([]);
    audit.allDocs.resolves(allDocsRows(['p1'], {}));
    audit.bulkDocs.resolves([]);
    sentinel.bulkGet.resolves(bulkGetResults(['p1-info'], {}));
    medic.bulkGet.resolves(bulkGetResults(['p1'], {}));

    expect(await archiveBatch(['p1'])).to.deep.equal({ archived: 1, skipped: 0 });
    expect(fetchStub.called).to.be.false;
  });

  it('records nothing when every doc already has an archive entry', async () => {
    medic.allDocs.resolves(allDocsRows(['p1'], { p1: { _id: 'p1', _rev: '1-p', type: 'person' } }));
    archive.bulkDocs.resolves([]);
    audit.allDocs.resolves(allDocsRows(['p1'], { p1: { _id: 'p1', _rev: '1-a', history: [{ archived: true, date: 'x' }] } }));
    sentinel.bulkGet.resolves(bulkGetResults(['p1-info'], { 'p1-info': ['1-i'] }));
    medic.bulkGet.resolves(bulkGetResults(['p1'], { p1: ['1-p'] }));

    await archiveBatch(['p1']);
    expect(audit.bulkDocs.called).to.be.false;
    expect(purgeCalls()).to.have.lengthOf(2);
  });

  describe('failures', () => {
    const seedHappyPath = () => {
      medic.allDocs.resolves(allDocsRows(['p1'], { p1: { _id: 'p1', _rev: '1-p', type: 'person' } }));
      archive.bulkDocs.resolves([]);
      audit.allDocs.resolves(allDocsRows(['p1'], {}));
      audit.bulkDocs.resolves([]);
      sentinel.bulkGet.resolves(bulkGetResults(['p1-info'], { 'p1-info': ['1-i'] }));
      medic.bulkGet.resolves(bulkGetResults(['p1'], { p1: ['1-p'] }));
    };

    it('stops before purging if the audit write reports per-doc errors', async () => {
      seedHappyPath();
      audit.bulkDocs.resolves([{ id: 'p1', error: 'conflict', message: 'Document update conflict' }]);

      const err = await archiveBatch(['p1']).catch(e => e);
      expect(err.message).to.include('Failed to record archiving audit entries');
      expect(err.message).to.include('conflict');
      expect(sentinel.bulkGet.called).to.be.false;
      expect(fetchStub.called).to.be.false;
    });

    it('surfaces a CouchDB purge rejection and does not go on to purge medic', async () => {
      seedHappyPath();
      fetchStub.resolves(new Response(JSON.stringify({ error: 'bad_request', reason: 'nope' }), {
        status: 400, headers: { 'content-type': 'application/json' },
      }));

      const err = await archiveBatch(['p1']).catch(e => e);
      expect(err.status).to.equal(400);
      expect(err.body).to.deep.equal({ error: 'bad_request', reason: 'nope' });
      expect(medic.bulkGet.called, 'medic purge must not start after the sentinel purge failed').to.be.false;
    });

    it('propagates a failure to copy into the archive before anything is recorded or purged', async () => {
      seedHappyPath();
      archive.bulkDocs.rejects(new Error('archive down'));

      const err = await archiveBatch(['p1']).catch(e => e);
      expect(err.message).to.equal('archive down');
      expect(audit.allDocs.called).to.be.false;
      expect(fetchStub.called).to.be.false;
    });
  });
});
