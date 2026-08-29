import { medic as medicDb, audit as auditDb, medicArchive as archiveDb, medicSentinel as sentinelDb, purgeFn} from './db';

const FETCH_BATCH_SIZE = 100;
// CouchDB rejects a _purge request naming more docs than `[purge] max_document_id_number`
// (default 100) or more revisions than `[purge] max_revisions_number` (default 1000).
const PURGE_BATCH_SIZE = 100;

export type ArchiveBatchResult = { archived: number; skipped: number };

/**
 * Human-readable database name for log lines. `db.name` is the full URL, which may carry
 * credentials, so only the last path segment is used.
 * @param {PouchDB.Database} db
 * @returns {string}
 */
const dbLabel = (db: PouchDB.Database<{}>): string => {
  try {
    return new URL(db.name).pathname.split('/').filter(Boolean).pop() || db.name;
  } catch {
    return db.name;
  }
};

/**
 * Whether the doc is of an archivable type. Anything else (design docs, forms, settings, ...)
 * is silently skipped.
 * @param {Record} doc
 * @returns {boolean}
 */
const canArchive = (doc?:Record<string, any>|null): boolean => {
  const archivableDocTypes = [
    'contact',
    'district_hospital',
    'health_center',
    'clinic',
    'person',
    'data_record',
    'task',
    'target',
  ];
  return archivableDocTypes.includes(doc?.type);
};

type AuditDoc = {
  history: { date: Date; archived: boolean }[];
};

const getAuditDoc = (auditRecord:Record<string, any>, rev?:string): AuditDoc & { _id: string; _rev?: string } => ({
  _id: auditRecord.id,
  _rev: rev,
  history: [],
});

/**
 * Records the archiving of documents with the given IDs at the specified date.
 *
 * @param {string[]} ids - Array of document IDs to be archived.
 * @param {number} date - The date at which the documents are being archived, in epoch milliseconds.
 * @returns {Promise<void>} - A promise that resolves when the archiving process has been completed.
 */
const recordAuditArchiving = async (ids:string[], date:number): Promise<void> => {
  const existingAuditDocs = await auditDb.allDocs<AuditDoc>({ keys: ids, include_docs: true });

  const newAuditDocs:Record<string, any>[] = [];
  ids.forEach((id, idx) => {
    const row = existingAuditDocs.rows[idx];
    const auditDoc = ('doc' in row && row.doc) || getAuditDoc({ id });

    if (auditDoc.history.some((entry:Record<string, any>) => entry.archived)) {
      return;
    }

    auditDoc.history.push({ date: new Date(date), archived: true });
    newAuditDocs.push(auditDoc);
  });
  if (!newAuditDocs.length) {
    console.info(`  audit: all ${ids.length} docs already have an archive entry, nothing to record`);
    return;
  }
  const results = await auditDb.bulkDocs(newAuditDocs);
  const errors = results.filter(result => 'error' in result && result.error);
  if (errors.length) {
    throw new Error(`Failed to record archiving audit entries: ${JSON.stringify(errors)}`);
  }
  console.info(`  audit: recorded archive entries for ${newAuditDocs.length} docs`);
};

/**
 * Archives one batch of doc ids: copies archivable docs (with attachments) to the archive db,
 * records an audit entry, then purges the docs and their info docs. Execution is ordered so that a crash at
 * any point is recoverable by re-running the batch. Ids that are missing or not archivable are
 * skipped and logged.
 * @param {string[]} batch - doc ids to archive
 * @returns {Promise<ArchiveBatchResult>} counts of archived and skipped ids
 */
export const archiveBatch = async (batch:string[]): Promise<ArchiveBatchResult> => {
  const ids = batch.map(i => i.toString().trim()).filter(Boolean);
  if (!ids.length) {
    console.info('  batch is empty, nothing to do');
    return { archived: 0, skipped: 0 };
  }
  const date = Date.now();
  const total = ids.length;

  const archivedIds:string[] = [];
  const skippedIds:string[] = [];
  // fetch and write chunk by chunk — attachments are inlined, so both payloads need bounding
  while (ids.length) {
    const chunk = ids.splice(0, FETCH_BATCH_SIZE);
    const done = total - ids.length;
    console.info(`  fetching docs ${done - chunk.length + 1}-${done} of ${total} from ${dbLabel(medicDb)}...`);
    const medicDocs = await medicDb.allDocs({ attachments: true, keys: chunk, include_docs: true });
    const docsToArchive = medicDocs.rows
      .map(row => ('doc' in row ? row.doc : undefined))
      .filter((doc): doc is NonNullable<typeof doc> => canArchive(doc))
      .map(doc => ({ ...doc, archive_date: date }));
    const archivable = new Set(docsToArchive.map(doc => doc._id));
    skippedIds.push(...chunk.filter(id => !archivable.has(id)));
    if (!docsToArchive.length) {
      console.info(`  none of these ${chunk.length} ids are archivable, skipping copy`);
      continue;
    }
    await archiveDb.bulkDocs(docsToArchive, { new_edits: false });
    archivedIds.push(...archivable);
    console.info(`  copied ${docsToArchive.length} docs to ${dbLabel(archiveDb)}`);
  }

  if (skippedIds.length) {
    console.warn(`  skipped ${skippedIds.length} ids (missing or not an archivable type): %o`, skippedIds);
  }
  if (!archivedIds.length) {
    console.info('  nothing archived in this batch');
    return { archived: 0, skipped: skippedIds.length };
  }

  await recordAuditArchiving(archivedIds, date);
  await purgeDocs(sentinelDb, archivedIds.map(id => `${id}-info`));
  await purgeDocs(medicDb, archivedIds);

  return { archived: archivedIds.length, skipped: skippedIds.length };
};

/**
 * Purges every leaf revision — the winner, live conflicts and deleted conflict leaves (which
 * _bulk_get returns when called without revs) — so purged docs leave no trace in the changes feed.
 * @param {PouchDB.Database} database
 * @param {string[]} ids
 * @returns {Promise<void>}
 */
const purgeDocs = async (database: PouchDB.Database<{}>, ids: any[]): Promise<void> => {
  if (!ids.length) {
    return;
  }
  const result = await database.bulkGet({ docs: ids.map(id => ({ id })) });
  const toPurge = result
    .results
    .map(({ id, docs }: {id: string, docs: Record<string, any>}) => ({
      _id: id,
      _revs: docs.map((leaf:Record<string, any>) => leaf.ok?._rev).filter(Boolean),
    }))
    .filter((doc: Record<string, any>) => doc._revs.length);
  if (!toPurge.length) {
    console.info(`  purge: no docs found in ${dbLabel(database)}, nothing to purge`);
    return;
  }

  const revCount = toPurge.reduce((sum: number, doc: Record<string, any>) => sum + doc._revs.length, 0);
  const requests = Math.ceil(toPurge.length / PURGE_BATCH_SIZE);
  console.info(`  purge: removing ${toPurge.length} docs (${revCount} revisions) from ${dbLabel(database)}` +
    (requests > 1 ? ` in ${requests} requests...` : '...'));

  let purgedCount = 0;
  for (let i = 0; i < toPurge.length; i += PURGE_BATCH_SIZE) {
    const purged = await purgeFn(database, toPurge.slice(i, i + PURGE_BATCH_SIZE));
    purgedCount += Object.keys(purged.purged).length;
  }
  console.info(`  purge: ${purgedCount} docs purged from ${dbLabel(database)}`);
};
