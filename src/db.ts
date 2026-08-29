import PouchDB from 'pouchdb-core';
import httpAdapter from 'pouchdb-adapter-http';
import mapReduce from 'pouchdb-mapreduce';
import * as environment from './environment';
import { Buffer } from 'node:buffer';

PouchDB.plugin(httpAdapter);
PouchDB.plugin(mapReduce);

const JSON_HEADER_VALUE = 'application/json';
const CONTENT_TYPE = 'content-type';

const fetchFn = (url:string|Request, opts:any) => {
  // Adding audit flag (haproxy) Service that made the request initially.
  opts.headers.set('X-Medic-Service', 'archiving');
  return PouchDB.fetch(url, opts);
};

export let medic: PouchDB.Database;
export let medicSentinel: PouchDB.Database;
export let medicArchive: PouchDB.Database;
export let audit: PouchDB.Database;

const createRemoteDb = (name:string): PouchDB.Database => {
  if (!environment.serverUrl) {
    throw new Error('initDbs called before setEnvironment');
  }
  return new PouchDB(environment.serverUrl.toString() + name, { fetch: fetchFn });
};

/**
 * Creates the database handles. Must be called after `setEnvironment`, and before any of the
 * exported databases are used — they are `undefined` until then.
 * @param {(name: string) => PouchDB.Database} [createDb] - builds the handle for a database name;
 *   defaults to a remote PouchDB on the configured instance. Tests pass fakes here.
 */
export const initDbs = (createDb: (name:string) => PouchDB.Database = createRemoteDb): void => {
  medic = createDb('medic');
  medicSentinel = createDb('medic-sentinel');
  medicArchive = createDb('medic-archive');
  audit = createDb('medic-audit');
};

export class HttpError extends Error {
  status: number;
  statusCode: number;
  body: unknown;
  headers: Headers;
  ok: boolean;

  constructor(response: Response, body: unknown) {
    super(`${response.status} - ${typeof body === 'string' ? body : JSON.stringify(body)}`);
    this.status = response.status;
    this.statusCode = response.status;
    this.body = body;
    this.headers = response.headers;
    this.ok = response.ok;
  }
}

export type PurgeDoc = { _id: string; _revs: string[] };
export type PurgeResult = { purge_seq: string | null; purged: Record<string, string[]> };

/**
 * Permanently removes docs from a database via CouchDB's `_purge` endpoint.
 * @param {PouchDB.Database} db - the database to purge from
 * @param {PurgeDoc[]} docs - every doc must carry `_revs`: the list of leaf revisions to purge
 * @returns {Promise<PurgeResult>} the CouchDB `_purge` response, mapping each doc id to the
 *   revisions actually purged
 * @throws {HttpError} when CouchDB does not answer with a 2xx
 */
export const purgeFn = async (db: PouchDB.Database, docs: PurgeDoc[]): Promise<PurgeResult> => {
  // fetch refuses urls with embedded credentials, so they travel as a basic auth header instead
  const url = new URL(db.name);
  const auth = Buffer.from(`${url.username}:${url.password}`).toString('base64');
  url.username = '';
  url.password = '';
  url.pathname = `${url.pathname.replace(/\/$/, '')}/_purge`;

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      authorization: `Basic ${auth}`,
      [CONTENT_TYPE]: JSON_HEADER_VALUE,
      'x-medic-service': 'archiving',
    },
    body: JSON.stringify(Object.fromEntries(docs.map(doc => [doc._id, doc._revs]))),
  });

  const text = await response.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    // not JSON — keep the raw text
  }

  if (!response.ok) {
    throw new HttpError(response, body);
  }
  return body as PurgeResult;
};
