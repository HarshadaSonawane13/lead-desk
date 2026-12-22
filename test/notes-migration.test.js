import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, copyFileSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, migrate } from '../server/db.js';
import { createApp } from '../server/app.js';
import { createMailer } from '../server/lib/mailer.js';

const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), '..', 'server', 'migrations');

// Copies only the named migration files into a temp dir, so we can reproduce an older production state.
function stage(names) {
  const dir = mkdtempSync(join(tmpdir(), 'leaddesk-mig-'));
  for (const n of names) copyFileSync(join(MIGRATIONS, n), join(dir, n));
  return dir;
}

function seedBase(db) {
  db.exec(
    "INSERT INTO users (id, name, email, role, team) VALUES (1, 'Admin', 'a@t.example', 'admin', 'sales');" +
      "INSERT INTO leads (id, name, email, message, team) VALUES (1, 'Lead', 'l@t.example', 'hi', 'sales');",
  );
}

async function withApi(db, fn) {
  const app = createApp({ db, mailer: createMailer(db, { delayMs: 1 }) });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const api = async (path, { method = 'GET', body } = {}) => {
    const res = await fetch(base + path, {
      method,
      headers: { 'content-type': 'application/json', 'x-user-id': '1' },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  try {
    return await fn(api);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

test('migration 004 exists and 001-003 are still present', () => {
  const files = readdirSync(MIGRATIONS);
  for (const f of ['001_init.sql', '002_notes.sql', '003_notes_content.sql', '004_backfill_notes_content.sql']) {
    assert.ok(files.includes(f), `${f} missing`);
  }
});

test('notes written before migration 003 keep their text (001-002, notes, then full migrate)', () => {
  const db = openDb(':memory:');
  const dir = stage(['001_init.sql', '002_notes.sql']);
  try {
    migrate(db, dir);
    seedBase(db);
    db.exec("INSERT INTO notes (lead_id, author_id, body) VALUES (1, 1, 'old note 1'), (1, 1, 'old note 2')");
    migrate(db); // applies 003 and 004
    const rows = db.prepare('SELECT body, content FROM notes ORDER BY id').all();
    assert.deepEqual(
      rows.map((r) => r.content),
      ['old note 1', 'old note 2'],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('production state: 001-003 already applied, legacy notes have NULL content, 004 backfills them', async () => {
  const db = openDb(':memory:');
  const dir = stage(['001_init.sql', '002_notes.sql', '003_notes_content.sql']);
  try {
    migrate(db, dir);
    seedBase(db);
    db.exec("INSERT INTO notes (lead_id, author_id, body) VALUES (1, 1, 'legacy note')"); // content stays NULL
    assert.equal(db.prepare('SELECT content FROM notes').get().content, null);

    const ran = migrate(db);
    // 004 is the first (and, at the time of Bug 5, only) migration applied; later migrations may follow.
    assert.equal(ran[0], '004_backfill_notes_content.sql');
    assert.ok(!ran.includes('003_notes_content.sql'));
    assert.equal(db.prepare('SELECT content FROM notes').get().content, 'legacy note');

    // ...and the API returns it as `text`, not null.
    await withApi(db, async (api) => {
      const res = await api('/api/leads/1');
      assert.equal(res.status, 200);
      assert.deepEqual(
        res.body.notes.map((n) => n.text),
        ['legacy note'],
      );
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('004 does not overwrite existing content, keeps body, and is safe to re-run', () => {
  const db = openDb(':memory:');
  const dir = stage(['001_init.sql', '002_notes.sql', '003_notes_content.sql']);
  try {
    migrate(db, dir);
    seedBase(db);
    db.exec("INSERT INTO notes (lead_id, author_id, body, content) VALUES (1, 1, 'body text', 'edited content')");
    db.exec("INSERT INTO notes (lead_id, author_id, body) VALUES (1, 1, 'legacy')");
    migrate(db);
    const snapshot = db.prepare('SELECT id, body, content FROM notes ORDER BY id').all();
    assert.deepEqual(
      snapshot.map((r) => [r.body, r.content]),
      [
        ['body text', 'edited content'],
        ['legacy', 'legacy'],
      ],
    );
    assert.deepEqual(migrate(db), []); // nothing left to run
    assert.deepEqual(db.prepare('SELECT id, body, content FROM notes ORDER BY id').all(), snapshot);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('notes added through the API after migration are returned correctly', async () => {
  const db = openDb(':memory:');
  migrate(db);
  seedBase(db);
  await withApi(db, async (api) => {
    const created = await api('/api/leads/1/notes', { method: 'POST', body: { text: 'fresh note' } });
    assert.equal(created.status, 201);
    const res = await api('/api/leads/1');
    assert.deepEqual(
      res.body.notes.map((n) => n.text),
      ['fresh note'],
    );
  });
});

test('seed script populates notes.content', async () => {
  const { execFileSync } = await import('node:child_process');
  const dir = mkdtempSync(join(tmpdir(), 'leaddesk-seed-'));
  const dbPath = join(dir, 'seed.db');
  try {
    execFileSync(process.execPath, [join(MIGRATIONS, '..', 'seed.js')], {
      env: { ...process.env, DB_PATH: dbPath },
      stdio: 'pipe',
    });
    const db = openDb(dbPath);
    const { total, missing } = db
      .prepare("SELECT COUNT(*) AS total, SUM(content IS NULL OR content = '') AS missing FROM notes")
      .get();
    assert.ok(total > 0);
    assert.equal(missing, 0);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
