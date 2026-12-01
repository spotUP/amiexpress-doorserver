/**
 * Forward-only schema migrations.
 *
 * schema.sql creates tables that do not exist yet; it cannot change a table
 * that does. The live catalog is a seeded volume, so every column added
 * after the first deploy needs a migration, and the deploy is unattended -
 * it has to run itself, exactly once, before the server serves anything.
 *
 * Each migration is a numbered, idempotent step recorded in
 * schema_migrations. A step that has already run is skipped; a step that
 * throws stops startup rather than serving a half-migrated catalog.
 */
import type Database from 'better-sqlite3';
import { applySchema } from './db';

export interface Migration {
  version: number;
  name: string;
  up: (db: Database.Database) => void;
  /** A table rebuild: foreign keys go off around the transaction (SQLite cannot change them inside one); the rebuild must keep every id. */
  foreignKeysOff?: boolean;
}

/** Does `table` already have a column called `column`? */
export function hasColumn(db: Database.Database, table: string, column: string): boolean {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  return rows.some((r) => r.name === column);
}

export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: 'door_catalog.requires_bbs',
    up: (db) => {
      // Which BBS version a door needs ("/X 3.38+") is the fact a sysop
      // checks before installing it, and it is not the door's own version.
      if (!hasColumn(db, 'door_catalog', 'requires_bbs')) {
        db.exec('ALTER TABLE door_catalog ADD COLUMN requires_bbs TEXT');
      }
      db.exec('CREATE INDEX IF NOT EXISTS idx_door_catalog_requires ON door_catalog(requires_bbs)');
    },
  },
  {
    version: 2,
    name: 'admin tables: overrides, users, submissions, audit',
    up: (db) => {
      // Per-field human corrections. A row exists only for a field someone
      // touched, so a corpus re-scan can rewrite door_catalog freely and an
      // edit is reverted by DELETEing one row - never by guessing what the
      // scanner would have said. See src/effective.ts.
      db.exec(`
        CREATE TABLE IF NOT EXISTS door_catalog_overrides (
          catalog_id TEXT NOT NULL,
          field      TEXT NOT NULL,
          value      TEXT,
          -- ON DELETE SET NULL: an edit outlives the person who made it.
          -- Deleting an admin must not delete the corrections they made, nor
          -- fail because those corrections exist.
          edited_by  INTEGER REFERENCES admin_users(id) ON DELETE SET NULL,
          edited_at  INTEGER NOT NULL DEFAULT (strftime('%s','now')),
          PRIMARY KEY (catalog_id, field)
        )`);
      db.exec('CREATE INDEX IF NOT EXISTS idx_overrides_edited_at ON door_catalog_overrides(edited_at)');

      // Admins. Passwords are argon2id hashes; the bootstrap account is
      // created from DOORSERVER_ADMIN_KEYS on first start (phase 2).
      db.exec(`
        CREATE TABLE IF NOT EXISTS admin_users (
          id            INTEGER PRIMARY KEY AUTOINCREMENT,
          username      TEXT NOT NULL UNIQUE,
          password_hash TEXT NOT NULL,
          role          TEXT NOT NULL DEFAULT 'admin',
          created_at    INTEGER NOT NULL DEFAULT (strftime('%s','now')),
          last_login_at INTEGER
        )`);

      // Anonymous submissions wait here. The file itself sits in
      // /data/quarantine and is never served until a human approves it.
      db.exec(`
        CREATE TABLE IF NOT EXISTS door_submissions (
          id              TEXT PRIMARY KEY,
          archive_name    TEXT NOT NULL,
          quarantine_path TEXT NOT NULL,
          size            INTEGER NOT NULL,
          md5             TEXT NOT NULL,
          sha256          TEXT NOT NULL,
          submitter_note  TEXT,
          submitter_ip    TEXT NOT NULL,
          status          TEXT NOT NULL DEFAULT 'pending',
          reject_reason   TEXT,
          parsed_name     TEXT,
          parsed_diz      TEXT,
          parsed_files    TEXT,
          created_at      INTEGER NOT NULL DEFAULT (strftime('%s','now')),
          decided_by      INTEGER REFERENCES admin_users(id) ON DELETE SET NULL,
          decided_at      INTEGER
        )`);
      db.exec('CREATE INDEX IF NOT EXISTS idx_submissions_status ON door_submissions(status)');

      // Who changed what. Every admin write appends one row.
      db.exec(`
        CREATE TABLE IF NOT EXISTS admin_audit (
          id       INTEGER PRIMARY KEY AUTOINCREMENT,
          -- The audit trail is the point: it must survive the account it
          -- describes being removed.
          admin_id INTEGER REFERENCES admin_users(id) ON DELETE SET NULL,
          action   TEXT NOT NULL,
          target   TEXT NOT NULL,
          detail   TEXT,
          at       INTEGER NOT NULL DEFAULT (strftime('%s','now'))
        )`);
      db.exec('CREATE INDEX IF NOT EXISTS idx_audit_at ON admin_audit(at)');
    },
  },
  {
    version: 3,
    name: 'door_hidden',
    up: (db) => {
      // Taking a door out of the repository is not a DELETE. door_catalog is
      // machine-written: the next corpus scan would simply put the row back,
      // and the archive would still be on disk. So a removal is recorded
      // beside the catalog, exactly like an edit - which also makes it
      // reversible and auditable.
      db.exec(`
        CREATE TABLE IF NOT EXISTS door_hidden (
          catalog_id TEXT PRIMARY KEY,
          reason     TEXT,
          hidden_by  INTEGER REFERENCES admin_users(id) ON DELETE SET NULL,
          hidden_at  INTEGER NOT NULL DEFAULT (strftime('%s','now'))
        )`);
      db.exec('CREATE INDEX IF NOT EXISTS idx_hidden_at ON door_hidden(hidden_at)');
    },
  },
  {
    version: 4,
    name: 'release_groups',
    up: (db) => {
      // Abbreviation-to-full-name mapping for release groups.  The catalog
      // stores the short tag (e.g. "SAD"); this table lets admins add the
      // human-readable name ("Sceptic Anti Design") that the UI can show
      // alongside it.
      db.exec(`
        CREATE TABLE IF NOT EXISTS release_groups (
          abbreviation TEXT PRIMARY KEY,
          full_name    TEXT NOT NULL,
          updated_at   INTEGER NOT NULL DEFAULT (strftime('%s','now'))
        )`);
    },
  },
  {
    version: 5,
    name: 'door_tags',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS door_tags (
          catalog_id TEXT NOT NULL,
          tag        TEXT NOT NULL,
          added_by   INTEGER REFERENCES admin_users(id) ON DELETE SET NULL,
          added_at   INTEGER NOT NULL DEFAULT (strftime('%s','now')),
          PRIMARY KEY (catalog_id, tag)
        )`);
      db.exec('CREATE INDEX IF NOT EXISTS idx_door_tags_tag ON door_tags(tag)');
    },
  },
  {
    version: 6,
    name: 'door_catalog.ads_stripped',
    up: (db) => {
      if (!hasColumn(db, 'door_catalog', 'ads_stripped')) {
        db.exec('ALTER TABLE door_catalog ADD COLUMN ads_stripped INTEGER DEFAULT 0');
      }
    },
  },
  {
    version: 7,
    name: 'learned_junk_patterns',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS learned_junk_patterns (
          id          INTEGER PRIMARY KEY AUTOINCREMENT,
          pattern     TEXT NOT NULL,
          archive_name TEXT,
          file_path   TEXT,
          learned_by  TEXT DEFAULT 'admin',
          created_at  INTEGER DEFAULT (strftime('%s','now'))
        )`);
      db.exec('CREATE INDEX IF NOT EXISTS idx_ljp_pattern ON learned_junk_patterns(pattern)');
    },
  },
  {
    version: 8,
    name: 'door_votes',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS door_votes (
          catalog_id  TEXT NOT NULL,
          voter_id    TEXT NOT NULL,
          vote        INTEGER NOT NULL DEFAULT 1,
          created_at  INTEGER DEFAULT (strftime('%s','now')),
          PRIMARY KEY (catalog_id, voter_id)
        )`);
      db.exec('CREATE INDEX IF NOT EXISTS idx_dv_catalog ON door_votes(catalog_id)');
    },
  },
  {
    version: 9,
    name: 'door_catalog.demozoo_enrichment',
    up: (db) => {
      if (!hasColumn(db, 'door_catalog', 'release_date')) {
        db.exec("ALTER TABLE door_catalog ADD COLUMN release_date TEXT");
      }
      if (!hasColumn(db, 'door_catalog', 'platform')) {
        db.exec('ALTER TABLE door_catalog ADD COLUMN platform TEXT');
      }
      if (!hasColumn(db, 'door_catalog', 'download_url')) {
        db.exec('ALTER TABLE door_catalog ADD COLUMN download_url TEXT');
      }
      if (!hasColumn(db, 'door_catalog', 'credits')) {
        db.exec('ALTER TABLE door_catalog ADD COLUMN credits TEXT');
      }
      if (!hasColumn(db, 'door_catalog', 'external_links')) {
        db.exec('ALTER TABLE door_catalog ADD COLUMN external_links TEXT');
      }
      if (!hasColumn(db, 'door_catalog', 'screenshots')) {
        db.exec('ALTER TABLE door_catalog ADD COLUMN screenshots TEXT');
      }
    },
  },
  {
    version: 10,
    name: 'demozoo_imported',
    up: (db) => {
      // Production ids we have already processed. A re-run reads
      // this at startup and skips every id in it - no fetch, no
      // insert, no audit row. Makes the import safely resumable
      // across crashes, network blips, or a Ctrl-C.
      db.exec(`
        CREATE TABLE IF NOT EXISTS demozoo_imported (
          id          INTEGER PRIMARY KEY,
          imported_at INTEGER NOT NULL DEFAULT (strftime('%s','now'))
        )`);
    },
  },
  {
    version: 11,
    name: 'door_not_junk',
    up: (db) => {
      // An explicit "this is NOT junk" override. When the auto-stripper
      // misclassifies a real door file as an ad, the admin marks it here
      // and it is always treated as kept on every future strip-preview,
      // regardless of filename pattern, MD5, or content scan.
      db.exec(`
        CREATE TABLE IF NOT EXISTS door_not_junk (
          id          INTEGER PRIMARY KEY AUTOINCREMENT,
          archive_name TEXT NOT NULL,
          file_path   TEXT NOT NULL,
          reason      TEXT,
          marked_by   TEXT DEFAULT 'admin',
          marked_at   INTEGER DEFAULT (strftime('%s','now')),
          UNIQUE (archive_name, file_path)
        )`);
      db.exec('CREATE INDEX IF NOT EXISTS idx_dnj_archive ON door_not_junk(archive_name)');
    },
  },
  {
    version: 12,
    name: 'door_catalog.demozoo_url',
    up: (db) => {
      if (!hasColumn(db, 'door_catalog', 'demozoo_url')) {
        db.exec('ALTER TABLE door_catalog ADD COLUMN demozoo_url TEXT');
      }
    },
  },
  {
    version: 13,
    name: 'door_catalog.api_release_group',
    // demozoo.org's production detail has an `author_nicks` array that
    // lists every group/individual who contributed, with the canonical
    // scene-style short tag (e.g. "5D" for 5th Dynasty) and full name.
    // The CSV-imported `release_group` is whatever the file's filename
    // tag looked like, which is often wrong (a scene.org mirror that
    // renamed the file, or a member of a group releasing under their own
    // subdir). We store the API's authoritative group here and use it
    // to reconcile the live `release_group` field.
    up: (db) => {
      if (!hasColumn(db, 'door_catalog', 'api_release_group')) {
        db.exec('ALTER TABLE door_catalog ADD COLUMN api_release_group TEXT');
        db.exec('ALTER TABLE door_catalog ADD COLUMN api_release_group_full TEXT');
      }
    },
  },
  {
    version: 14,
    name: 'door_catalog.classified_fp',
    up: (db) => {
      // Fingerprint of everything that fed the last ad/junk classification
      // for this archive: its own size and mtime, the seed rule files, the
      // learned patterns and the per-archive keep-list. classify.ts
      // re-classifies whenever it stops matching, which is what stops the
      // door and the admin UI disagreeing about what is an ad.
      //
      // NULL on every existing row deliberately: nothing has been verified
      // against the current rules, so the first read of each archive
      // re-classifies it once and then settles.
      if (!hasColumn(db, 'door_catalog', 'classified_fp')) {
        db.exec('ALTER TABLE door_catalog ADD COLUMN classified_fp TEXT');
      }
    },
  },
  {
    version: 15,
    name: 'batch_jobs',
    // Tracks a bulk background operation (reextract, strip preview/apply)
    // so its progress survives a page refresh and can ride the existing
    // live-revision SSE connection as a new event type.
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS batch_jobs (
          id           TEXT PRIMARY KEY,
          kind         TEXT NOT NULL CHECK (kind IN ('reextract', 'strip-preview', 'strip-apply')),
          status       TEXT NOT NULL CHECK (status IN ('running', 'done', 'failed')),
          total        INTEGER NOT NULL,
          completed    INTEGER NOT NULL DEFAULT 0,
          failed_count INTEGER NOT NULL DEFAULT 0,
          result_json  TEXT,
          created_by   INTEGER,
          created_at   INTEGER NOT NULL,
          updated_at   INTEGER NOT NULL
        )
      `);
      db.exec(`
        CREATE TABLE IF NOT EXISTS batch_job_items (
          job_id       TEXT NOT NULL,
          archive_name TEXT NOT NULL,
          status       TEXT NOT NULL CHECK (status IN ('pending', 'ok', 'error')),
          error        TEXT,
          PRIMARY KEY (job_id, archive_name)
        )
      `);
      db.exec('CREATE INDEX IF NOT EXISTS idx_bji_job ON batch_job_items(job_id)');
    },
  },
  {
    version: 16,
    name: 'integration_config_secrets_cache',
    // External scene APIs for the operator chats (Pouet, Demozoo-live,
    // AsciiArena, IA, ...), managed from the admin panel. Config and the
    // cache are readable; secrets are write-only (no read path returns
    // them - see src/integrations/store.ts).
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS integration_config (
          source        TEXT PRIMARY KEY,
          enabled       INTEGER NOT NULL DEFAULT 1,
          settings_json TEXT NOT NULL DEFAULT '{}',
          updated_at    INTEGER NOT NULL DEFAULT (strftime('%s','now'))
        )
      `);
      db.exec(`
        CREATE TABLE IF NOT EXISTS integration_secrets (
          source     TEXT NOT NULL,
          key_name   TEXT NOT NULL,
          secret     TEXT NOT NULL,
          updated_at INTEGER NOT NULL DEFAULT (strftime('%s','now')),
          PRIMARY KEY (source, key_name)
        )
      `);
      db.exec(`
        CREATE TABLE IF NOT EXISTS integration_cache (
          cache_key   TEXT PRIMARY KEY,
          body        TEXT NOT NULL,
          fetched_at  INTEGER NOT NULL DEFAULT (strftime('%s','now')),
          ttl_seconds INTEGER NOT NULL DEFAULT 3600
        )
      `);
      db.exec('CREATE INDEX IF NOT EXISTS idx_integration_cache_age ON integration_cache(fetched_at)');
    },
  },
];

function appliedVersions(db: Database.Database): Set<number> {
  db.exec(
    `CREATE TABLE IF NOT EXISTS schema_migrations (
       version    INTEGER PRIMARY KEY,
       name       TEXT NOT NULL,
       applied_at INTEGER NOT NULL DEFAULT (strftime('%s','now'))
     )`
  );
  const rows = db.prepare('SELECT version FROM schema_migrations').all() as { version: number }[];
  return new Set(rows.map((r) => r.version));
}

/**
 * Run every migration this database has not seen, in order. Returns the
 * names of the migrations that actually ran, so startup can report them.
 */
export function runMigrations(db: Database.Database, migrations: Migration[] = MIGRATIONS): string[] {
  const done = appliedVersions(db);
  const ran: string[] = [];
  for (const m of [...migrations].sort((a, b) => a.version - b.version)) {
    if (done.has(m.version)) continue;
    const apply = db.transaction(() => {
      m.up(db);
      db.prepare('INSERT INTO schema_migrations (version, name) VALUES (?, ?)').run(m.version, m.name);
    });
    const fkWasOn = m.foreignKeysOff === true && db.pragma('foreign_keys', { simple: true }) === 1;
    if (fkWasOn) db.pragma('foreign_keys = OFF');
    try { apply(); } finally { if (fkWasOn) db.pragma('foreign_keys = ON'); }
    ran.push(`${m.version}:${m.name}`);
  }
  return ran;
}

/**
 * Bring a catalog database to the current schema, whatever state it is in:
 * schema.sql first (it creates the tables the migrations ALTER), then every
 * migration not yet applied. This is what server boot runs.
 *
 * The catalog volume this server first ran on was seeded by hand, so boot
 * never had to create the tables, and a fresh volume (the board-local chat
 * sidecar, CHAT_ONLY=1) failed every start with "no such table:
 * door_catalog". Every statement in schema.sql is IF NOT EXISTS and every
 * ALTER here is guarded by hasColumn, so a seeded catalog is left as it is.
 */
export function prepareCatalogDb(db: Database.Database): string[] {
  applySchema(db);
  return runMigrations(db);
}
