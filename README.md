# archiving-box

Moves CHT documents out of the live `medic` database into `medic-archive`. For every doc id in a
CSV file it:

1. copies the doc (with attachments, same `_rev`, plus an `archive_date`) to `medic-archive`,
2. records an `{ archived: true, date }` entry in the doc's `medic-audit` history,
3. purges the doc from `medic` and its `<id>-info` doc from `medic-sentinel`, so neither leaves
   a trace in the changes feed.

Only docs of an archivable type (`contact`, `district_hospital`, `health_center`, `clinic`,
`person`, `data_record`, `task`, `target`) are touched; other ids are reported and skipped.
Re-running with the same CSV is safe — already archived ids are skipped and audit entries are not
duplicated.

## Usage

```sh
npm install
npx tsx src/index.ts <ids.csv> --url https://admin:password@cht.example.org [--skip-header]
```

- `ids.csv` — one doc id per line, first column only. `--skip-header` drops the first row.
- `--url` — the CHT instance, with admin credentials. Credentials are never logged.

Progress is printed per batch, followed by a summary. A non-zero exit code means the run stopped
early; re-run the same CSV to resume.

## Development

CI (`.github/workflows/test.yml`) runs two jobs in parallel on every push to `main` and every pull
request: type-check + unit tests, and the e2e suite. On failure the CHT container logs are attached to the run as an artifact.

The CHT images are pulled once and stored in the GitHub Actions cache, keyed on the compose files,
so later runs load them from cache instead of `public.ecr.aws` (which rate-limits anonymous pulls
per IP — and GitHub runners share IPs). The cache is refreshed only when the compose files change,
e.g. on a CHT version bump; GitHub evicts caches unused for 7 days, after which the next run pulls
again. For cold pulls to be reliable, add `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` repository
secrets: the workflow then logs in to ECR Public, which has a much higher pull quota. Without them
it falls back to anonymous, one-image-at-a-time pulls with backoff.

```sh
npm run typecheck  # tsc --noEmit
npm run build      # compiles to dist/
npm run test:unit  # unit tests (mocha + sinon, no docker)
npm run test:e2e   # end-to-end tests against a local CHT (see below)
npm test           # both
```

### Unit tests

`test/unit/` covers CSV parsing and batching, environment parsing, the `_purge` request
(`purgeFn`) against a stubbed `PouchDB.fetch`, and `archiveBatch` against fake databases injected
through `initDbs(createDb)` — including audit de-duplication, conflict leaves, and the 100-doc
`_purge` chunking that CouchDB enforces.

### End-to-end tests

`npm run test:e2e` starts a CHT 4.21.0 instance with docker compose (files in
`test/e2e/cht-docker/`), seeds docs through the CHT API, waits for sentinel to create their info
docs, runs the real CLI against `https://localhost:10443`, and asserts on the state of `medic`,
`medic-archive`, `medic-sentinel` and `medic-audit`. The instance is torn down (including its
volume) when the run finishes.

There are two specs:

- `test/e2e/archive.spec.ts` — a handful of docs covering every path: attachments, a conflicted
  doc, non-archivable and missing ids, a second idempotent run, bad input. Runs in ~1 minute.
- `test/e2e/archive-large.spec.ts` — a volume run (30,000 archivable docs plus 1,000 skipped ids,
  configurable at the top of the file). Archiving them takes about a minute.

Sentinel is stopped for the duration of the run: it would otherwise process every seeded doc at a
few dozen per second and re-save `-info` docs the archiver had already purged. Seeding writes the
`-info` docs straight into `medic-sentinel` and moves sentinel's `_local/transitions-seq` bookmark
past the new changes, so a later restart skips them. With `CHT_URL` (an instance the tests cannot
stop) seeding instead waits for sentinel to catch up, which takes tens of minutes for the large spec.
Seeded contacts also carry a `patient_id`/`place_id` so the default shortcode transition leaves them
alone.

Requirements: Docker with the compose plugin, and ports `10080`/`10443` free. CouchDB needs a high
open-files limit; on GitHub runners CI raises it with cht-core's `bump-system-ulimit` action before
starting the containers. If CouchDB fails locally with `emfile`/"too many open files", raise
`nofile` in Docker's `default-ulimits` (see that action for the values). The first run pulls
~1 GB of images from `public.ecr.aws`, which rate-limits anonymous pulls — the harness retries with
backoff, but if it keeps failing, `docker pull` the images listed in the compose files manually.

Environment variables:

| Variable   | Effect |
|------------|--------|
| `CHT_URL`  | Skip docker and test against an already running instance, e.g. `https://admin:pass@localhost:10443`. |
| `KEEP_CHT` | Leave the docker instance running after the tests, for inspection. |
