import PouchDB from 'pouchdb-core';
import httpAdapter from 'pouchdb-adapter-http';
import mapReduce from 'pouchdb-mapreduce';
import * as environment from './environment';
import { Buffer } from 'node:buffer';
import * as undici from 'undici';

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

/**
 * Creates the database handles. Must be called after `setEnvironment`, and before any of the
 * exported databases are used — they are `undefined` until then.
 */
export const initDbs = (): void => {
  if (!environment.serverUrl) {
    throw new Error('initDbs called before setEnvironment');
  }
  const getDb = (name:string) => new PouchDB(environment.serverUrl.toString() + name, { fetch: fetchFn });

  medic = getDb('medic');
  medicSentinel = getDb('medic-sentinel');
  medicArchive = getDb('medic-archive');
  audit = getDb('medic-audit');
};

const getResponseBody = async (response:Response) => {
  const contentType = response.headers.get(CONTENT_TYPE);
  const receiveJson = contentType?.startsWith(JSON_HEADER_VALUE);
  const content = receiveJson ? await response.json() : await response.text();

  try {
    return JSON.parse(content);
  } catch {
    return content;
  }
};

class HttpError extends Error {
  status: number | undefined;
  statusCode:number;
  body:string;
  headers:Record<string, string>;
  ok:boolean;

  constructor(err:string, response:Record<string, any>) {
    super(err);
    this.status = response.status;
    this.statusCode = response.status;
    this.body = response.body;
    this.headers = response.headers;
    this.ok = response.ok;
  }
}

/**
 * Permanently removes docs from a database via CouchDB's `_purge` endpoint.
 * @param {PouchDB.Database} db - the database to purge from
 * @param {Array<{ _id: string, _revs: string[] }>} docs - every doc must carry `_revs`:
 *   the list of leaf revisions to purge
 * @returns {Promise<{ purge_seq: string|null, purged: Object.<string, string[]> }>} the CouchDB
 *   `_purge` response, mapping each doc id to the revisions actually purged
 */
export const purgeFn = async (db: PouchDB.Database, docs:Record<string, any>): Promise<{ purge_seq: string | null; purged: { [s: string]: string[]; }; }> => {
  const purgePayload = Object.fromEntries(docs.map((doc:Record<string, any>) => [ doc._id, doc._revs ]));

  const requestOptions:Record<string, any> = {
    method: 'POST',
    body: purgePayload,
    headers: new Headers(),
  };
  const purgeUrl = new URL(db.name);
  purgeUrl.pathname = `${purgeUrl.pathname.replace(/\/$/, '')}/_purge`;
  setRequestAuth(purgeUrl.toString(), requestOptions);
  setRequestOptions(requestOptions);

  const response = await fetchFn(requestOptions.uri, requestOptions);
  const responseObj = {
    ...response,
    body: await getResponseBody(response),
    status: response.status,
    ok: response.ok,
    headers: response.headers,
    streamed: true,
  };

  if (response.ok || (response.status > 300 && response.status < 399)) {
    return responseObj.body;
  }

  throw new HttpError(`${response.status} - ${JSON.stringify(responseObj.body)}`, responseObj);
};

const setRequestAuth = (uri:string, options:Record<string, any>) => {
  const url = new URL(uri);
  const auth = { username: url.username, password: url.password };
  url.username = '';
  url.password = '';
  options.uri = url.toString();

  const basicAuth = Buffer.from(`${auth.username}:${auth.password}`, 'utf8').toString('base64');
  options.headers.set('authorization', `Basic ${basicAuth}`);
};

const setRequestOptions = (options:Record<string, any>) => {
  options.headers = options.headers || new Headers();
  options.headers.set(CONTENT_TYPE, JSON_HEADER_VALUE);
  options.body && (options.body = JSON.stringify(options.body));

  options.dispatcher = new undici.Agent({
    headersTimeout: 0,
    connectTimeout: 0,
    bodyTimeout: 0
  });
};