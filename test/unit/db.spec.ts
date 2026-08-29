/// <reference types="mocha" />
import { expect } from 'chai';
import * as sinon from 'sinon';
import PouchDB from 'pouchdb-core';
import * as environment from '../../src/environment';
import * as db from '../../src/db';

const jsonResponse = (body: unknown, status = 201): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });

describe('db', () => {
  let fetchStub: sinon.SinonStub;

  afterEach(() => {
    sinon.restore();
  });

  describe('purgeFn', () => {
    beforeEach(() => {
      fetchStub = sinon.stub(globalThis, 'fetch');
    });

    const fakeDb = (name: string) => ({ name } as unknown as PouchDB.Database);
    const docs = [
      { _id: 'a', _revs: ['1-aaa'] },
      { _id: 'b', _revs: ['2-bbb', '2-ccc'] },
    ];

    it('POSTs the purge payload to <db>/_purge with credentials moved into a basic auth header', async () => {
      fetchStub.resolves(jsonResponse({ purge_seq: null, purged: { a: ['1-aaa'], b: ['2-bbb', '2-ccc'] } }));

      const result = await db.purgeFn(fakeDb('https://admin:s3cret@cht.example.org:10443/medic'), docs);

      expect(fetchStub.calledOnce).to.be.true;
      const [url, opts] = fetchStub.firstCall.args;
      expect(url.toString()).to.equal('https://cht.example.org:10443/medic/_purge');
      expect(opts.method).to.equal('POST');
      expect(JSON.parse(opts.body)).to.deep.equal({ a: ['1-aaa'], b: ['2-bbb', '2-ccc'] });
      expect(opts.headers).to.deep.equal({
        authorization: `Basic ${Buffer.from('admin:s3cret').toString('base64')}`,
        'content-type': 'application/json',
        'x-medic-service': 'archiving',
      });
      expect(result).to.deep.equal({ purge_seq: null, purged: { a: ['1-aaa'], b: ['2-bbb', '2-ccc'] } });
    });

    it('does not double up the slash when the db url has a trailing slash', async () => {
      fetchStub.resolves(jsonResponse({ purge_seq: null, purged: {} }));
      await db.purgeFn(fakeDb('http://user:pw@localhost:5984/medic-sentinel/'), []);
      expect(fetchStub.firstCall.args[0].toString()).to.equal('http://localhost:5984/medic-sentinel/_purge');
    });

    it('returns a non-JSON body as text', async () => {
      fetchStub.resolves(new Response('plain', { status: 200, headers: { 'content-type': 'text/plain' } }));
      expect(await db.purgeFn(fakeDb('http://u:p@h/medic'), [])).to.equal('plain');
    });

    it('throws an error carrying status and body when CouchDB rejects the purge', async () => {
      const body = { error: 'bad_request', reason: 'Exceeded maximum number of documents.' };
      fetchStub.resolves(jsonResponse(body, 400));

      const err = await db.purgeFn(fakeDb('http://u:p@h/medic'), docs).catch(e => e);
      expect(err).to.be.instanceOf(db.HttpError);
      expect(err.message).to.equal(`400 - ${JSON.stringify(body)}`);
      expect(err.status).to.equal(400);
      expect(err.statusCode).to.equal(400);
      expect(err.body).to.deep.equal(body);
      expect(err.ok).to.be.false;
    });

    it('propagates network failures', async () => {
      fetchStub.rejects(new Error('ECONNREFUSED'));
      const err = await db.purgeFn(fakeDb('http://u:p@h/medic'), docs).catch(e => e);
      expect(err.message).to.equal('ECONNREFUSED');
    });
  });

  describe('initDbs', () => {
    it('uses the given factory for each of the four databases', () => {
      const created: string[] = [];
      db.initDbs(name => {
        created.push(name);
        return { name } as unknown as PouchDB.Database;
      });
      expect(created).to.deep.equal(['medic', 'medic-sentinel', 'medic-archive', 'medic-audit']);
      expect(db.medic.name).to.equal('medic');
      expect(db.medicSentinel.name).to.equal('medic-sentinel');
      expect(db.medicArchive.name).to.equal('medic-archive');
      expect(db.audit.name).to.equal('medic-audit');
    });

    it('throws when called before setEnvironment', () => {
      // other tests may already have configured the shared environment module, so exercise a
      // freshly loaded copy of the module graph instead
      const envPath = require.resolve('../../src/environment');
      const dbPath = require.resolve('../../src/db');
      const cached = { env: require.cache[envPath], db: require.cache[dbPath] };
      delete require.cache[envPath];
      delete require.cache[dbPath];
      try {
        const freshDb: typeof db = require('../../src/db');
        expect(() => freshDb.initDbs()).to.throw('initDbs called before setEnvironment');
      } finally {
        require.cache[envPath] = cached.env;
        require.cache[dbPath] = cached.db;
      }
    });

    it('builds remote databases on the configured server by default', () => {
      // PouchDB probes the remote db when a handle is created; answer with something harmless
      sinon.stub(PouchDB, 'fetch').resolves(jsonResponse({ db_name: 'x' }, 200));
      environment.setEnvironment('https://admin:pw@cht.example.org/');

      db.initDbs();

      expect(db.medic.name).to.equal('https://admin:pw@cht.example.org/medic');
      expect(db.medicSentinel.name).to.equal('https://admin:pw@cht.example.org/medic-sentinel');
      expect(db.medicArchive.name).to.equal('https://admin:pw@cht.example.org/medic-archive');
      expect(db.audit.name).to.equal('https://admin:pw@cht.example.org/medic-audit');
    });
  });
});
