import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, copyFileSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, migrate } from '../server/db.js';
import { createApp } from '../server/app.js';

const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), '..', 'server', 'migrations');

// A mailer that records sends, takes a little time (like a network call), and can be told to fail.
function fakeMailer({ delayMs = 20 } = {}) {
  const m = {
    sent: [],
    failNext: 0,
    async send(msg) {
      await new Promise((r) => setTimeout(r, delayMs));
      if (m.failNext > 0) {
        m.failNext--;
        throw new Error('provider unavailable');
      }
      m.sent.push(msg);
    },
  };
  return m;
}

function freshDb() {
  const db = openDb(':memory:');
  migrate(db);
  return db;
}

// One "Lambda instance": its own app and mailer over a shared database.
async function startInstance(db, { clock, mailer = fakeMailer() } = {}) {
  const app = createApp({ db, mailer, clock });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    mailer,
    post: async (body) => {
      const res = await fetch(`${base}/api/leads`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: res.status, body: await res.json().catch(() => null) };
    },
    close: () => new Promise((r) => server.close(r)),
  };
}

const enquiry = (extra = {}) => ({ name: 'Asha', email: 'asha@mail.example', message: 'Hello', ...extra });
const leadCount = (db, sid) =>
  sid === undefined
    ? db.prepare('SELECT COUNT(*) AS n FROM leads').get().n
    : db.prepare('SELECT COUNT(*) AS n FROM leads WHERE submission_id = ?').get(sid).n;

test('sequential duplicate submission returns the existing lead and sends one email', async () => {
  const db = freshDb();
  const a = await startInstance(db);
  try {
    const first = await a.post(enquiry({ submission_id: 'sub-1' }));
    const second = await a.post(enquiry({ submission_id: 'sub-1' }));
    assert.equal(first.status, 201);
    assert.equal(second.status, 201);
    assert.deepEqual(Object.keys(second.body), ['id']);
    assert.equal(second.body.id, first.body.id);
    assert.equal(leadCount(db, 'sub-1'), 1);
    assert.equal(a.mailer.sent.length, 1);
    assert.ok(db.prepare('SELECT thank_you_sent_at AS t FROM leads WHERE id = ?').get(first.body.id).t);
  } finally {
    await a.close();
  }
});

test('concurrent duplicate submissions create one lead and send one email', async () => {
  const db = freshDb();
  const a = await startInstance(db);
  try {
    const results = await Promise.all([1, 2, 3, 4].map(() => a.post(enquiry({ submission_id: 'sub-c' }))));
    assert.ok(results.every((r) => r.status === 201));
    assert.equal(new Set(results.map((r) => r.body.id)).size, 1);
    assert.equal(leadCount(db, 'sub-c'), 1);
    assert.equal(a.mailer.sent.length, 1);
  } finally {
    await a.close();
  }
});

test('the same submission hitting two instances sharing one database sends one email', async () => {
  const db = freshDb();
  const a = await startInstance(db);
  const b = await startInstance(db);
  try {
    const results = await Promise.all([a.post(enquiry({ submission_id: 'sub-x' })), b.post(enquiry({ submission_id: 'sub-x' }))]);
    assert.ok(results.every((r) => r.status === 201));
    assert.equal(results[0].body.id, results[1].body.id);
    assert.equal(leadCount(db, 'sub-x'), 1);
    assert.equal(a.mailer.sent.length + b.mailer.sent.length, 1);
  } finally {
    await a.close();
    await b.close();
  }
});

test('email failure keeps the lead, releases the claim, and a retry sends exactly one email', async () => {
  const db = freshDb();
  const a = await startInstance(db);
  try {
    a.mailer.failNext = 1;
    const failed = await a.post(enquiry({ submission_id: 'sub-f' }));
    assert.equal(failed.status, 500);
    assert.ok(failed.body.error);
    assert.equal(leadCount(db, 'sub-f'), 1);
    const row = db.prepare('SELECT thank_you_claimed_at AS c, thank_you_sent_at AS s FROM leads WHERE submission_id = ?').get('sub-f');
    assert.equal(row.c, null);
    assert.equal(row.s, null);
    assert.equal(a.mailer.sent.length, 0);

    const retry = await a.post(enquiry({ submission_id: 'sub-f' }));
    assert.equal(retry.status, 201);
    assert.equal(leadCount(db, 'sub-f'), 1);
    assert.equal(a.mailer.sent.length, 1);

    const again = await a.post(enquiry({ submission_id: 'sub-f' }));
    assert.equal(again.body.id, retry.body.id);
    assert.equal(a.mailer.sent.length, 1);
  } finally {
    await a.close();
  }
});

test('a fresh claim by another request blocks a second send; an expired claim lets a retry send', async () => {
  const db = freshDb();
  const now = new Date('2026-03-11T10:00:00.000Z');
  const a = await startInstance(db, { clock: () => now });
  try {
    const first = await a.post(enquiry({ submission_id: 'sub-l' }));
    assert.equal(first.status, 201);
    assert.equal(a.mailer.sent.length, 1);

    // Simulate another instance that claimed 10 seconds ago and has not finished.
    db.prepare('UPDATE leads SET thank_you_sent_at = NULL, thank_you_claimed_at = ? WHERE id = ?').run(
      new Date(now.getTime() - 10_000).toISOString(),
      first.body.id,
    );
    const blocked = await a.post(enquiry({ submission_id: 'sub-l' }));
    assert.equal(blocked.status, 201);
    assert.equal(a.mailer.sent.length, 1); // no second email while the claim is fresh

    // The other instance died: its claim is now 10 minutes old.
    db.prepare('UPDATE leads SET thank_you_claimed_at = ? WHERE id = ?').run(
      new Date(now.getTime() - 10 * 60_000).toISOString(),
      first.body.id,
    );
    const retried = await a.post(enquiry({ submission_id: 'sub-l' }));
    assert.equal(retried.status, 201);
    assert.equal(retried.body.id, first.body.id);
    assert.equal(a.mailer.sent.length, 2);
    assert.ok(db.prepare('SELECT thank_you_sent_at AS t FROM leads WHERE id = ?').get(first.body.id).t);
    assert.equal(leadCount(db, 'sub-l'), 1);
  } finally {
    await a.close();
  }
});

test('a duplicate submission_id with different details does not change the lead or the email', async () => {
  const db = freshDb();
  const a = await startInstance(db);
  try {
    const original = enquiry({ name: 'Asha', email: 'asha@mail.example', phone: '111', message: 'Original', team: 'sales', submission_id: 'same-id' });
    const different = enquiry({ name: 'Ravi', email: 'ravi@mail.example', phone: '222', message: 'Different', team: 'accounts', submission_id: 'same-id' });

    const first = await a.post(original);
    const second = await a.post(different);
    assert.equal(second.status, 201);
    assert.equal(second.body.id, first.body.id);
    assert.equal(leadCount(db), 1);
    assert.equal(a.mailer.sent.length, 1);
    assert.equal(a.mailer.sent[0].to, 'asha@mail.example');
    assert.match(a.mailer.sent[0].body, /Hi Asha,.*Our sales team/);
    const lead = db.prepare('SELECT name, email, phone, message, team FROM leads').get();
    assert.deepEqual({ ...lead }, { name: 'Asha', email: 'asha@mail.example', phone: '111', message: 'Original', team: 'sales' });
  } finally {
    await a.close();
  }
});

test('a retry after an email failure emails the original details even if the retry body differs', async () => {
  const db = freshDb();
  const a = await startInstance(db);
  try {
    a.mailer.failNext = 1;
    const failed = await a.post(enquiry({ name: 'Asha', email: 'asha@mail.example', team: 'sales', submission_id: 'same-id' }));
    assert.equal(failed.status, 500);

    const retry = await a.post(enquiry({ name: 'Ravi', email: 'ravi@mail.example', message: 'Different', team: 'accounts', submission_id: 'same-id' }));
    assert.equal(retry.status, 201);
    assert.equal(leadCount(db), 1);
    assert.equal(a.mailer.sent.length, 1);
    assert.equal(a.mailer.sent[0].to, 'asha@mail.example');
    assert.match(a.mailer.sent[0].body, /Hi Asha,.*Our sales team/);
    assert.equal(db.prepare('SELECT email FROM leads').get().email, 'asha@mail.example');
  } finally {
    await a.close();
  }
});

test('separate submissions, and submissions without an id, are separate leads with their own emails', async () => {
  const db = freshDb();
  const a = await startInstance(db);
  try {
    const r1 = await a.post(enquiry({ submission_id: 'one' }));
    const r2 = await a.post(enquiry({ submission_id: 'two' }));
    const r3 = await a.post(enquiry());
    const r4 = await a.post(enquiry());
    const r5 = await a.post(enquiry({ submission_id: '' }));
    const r6 = await a.post(enquiry({ submission_id: '' }));
    const ids = [r1, r2, r3, r4, r5, r6].map((r) => r.body.id);
    assert.equal(new Set(ids).size, 6);
    assert.equal(leadCount(db), 6);
    assert.equal(a.mailer.sent.length, 6);
  } finally {
    await a.close();
  }
});

test('invalid enquiries are rejected with 400, no lead and no email', async () => {
  const db = freshDb();
  const a = await startInstance(db);
  try {
    const res = await a.post({ name: 'A', message: 'Hi', submission_id: 'bad' });
    assert.equal(res.status, 400);
    assert.equal(leadCount(db), 0);
    assert.equal(a.mailer.sent.length, 0);
  } finally {
    await a.close();
  }
});

// ---- migration 005 safety ----

function stage(upTo) {
  const dir = mkdtempSync(join(tmpdir(), 'leaddesk-005-'));
  for (const f of readdirSync(MIGRATIONS).filter((n) => n < upTo)) copyFileSync(join(MIGRATIONS, f), join(dir, f));
  return dir;
}

test('migration 005 backfills thank_you_sent_at only for leads that have a submission_id', () => {
  const db = openDb(':memory:');
  const dir = stage('005');
  try {
    migrate(db, dir);
    db.exec(
      "INSERT INTO leads (name, email, message, submission_id, created_at) VALUES ('a','a@x','m','s1','2026-01-01T00:00:00.000Z'), ('b','b@x','m',NULL,'2026-01-02T00:00:00.000Z')",
    );
    const ran = migrate(db);
    assert.deepEqual(ran, ['005_enquiry_idempotency.sql']);
    const rows = db.prepare('SELECT submission_id, thank_you_sent_at AS s, thank_you_claimed_at AS c FROM leads ORDER BY id').all();
    assert.equal(rows[0].s, '2026-01-01T00:00:00.000Z');
    assert.equal(rows[1].s, null);
    assert.ok(rows.every((r) => r.c === null));
    assert.deepEqual(migrate(db), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('migration 005 fails safely when duplicate submission ids already exist', () => {
  const db = openDb(':memory:');
  const dir = stage('005');
  try {
    migrate(db, dir);
    db.exec("INSERT INTO leads (name, email, message, submission_id) VALUES ('a','a@x','m','dup'), ('a','a@x','m','dup')");
    assert.throws(() => migrate(db), /005_enquiry_idempotency\.sql failed/);
    assert.equal(leadCount(db), 2); // nothing deleted or changed
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM schema_migrations WHERE name LIKE '005%'").get().n, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM pragma_table_info('leads') WHERE name LIKE 'thank_you%'").get().n, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('unique index rejects a duplicate non-null submission id but allows many NULLs', () => {
  const db = freshDb();
  const insert = db.prepare('INSERT INTO leads (name, email, message, submission_id) VALUES (?, ?, ?, ?)');
  insert.run('a', 'a@x', 'm', 's');
  assert.throws(() => insert.run('b', 'b@x', 'm', 's'), /UNIQUE/);
  insert.run('c', 'c@x', 'm', null);
  insert.run('d', 'd@x', 'm', null);
  assert.equal(leadCount(db), 3);
});
