import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate } from '../server/db.js';
import { createApp } from '../server/app.js';
import { createMailer } from '../server/lib/mailer.js';

const LEAD_COUNT = 300;

// Wraps the db so every executed statement is counted (each one costs ~10ms on the hosted SQLite).
function countingDb(db) {
  const counter = { queries: 0 };
  const wrapped = {
    exec: (...a) => db.exec(...a),
    prepare(sql) {
      const stmt = db.prepare(sql);
      return {
        get: (...a) => (counter.queries++, stmt.get(...a)),
        all: (...a) => (counter.queries++, stmt.all(...a)),
        run: (...a) => (counter.queries++, stmt.run(...a)),
      };
    },
  };
  return { wrapped, counter };
}

async function setup() {
  const db = openDb(':memory:');
  migrate(db);
  const user = db.prepare('INSERT INTO users (id, name, email, role, team) VALUES (?, ?, ?, ?, ?)');
  user.run(1, 'Admin', 'admin@t.example', 'admin', 'sales');
  user.run(2, 'Manager', 'manager@t.example', 'manager', 'sales');
  user.run(3, 'Member', 'member@t.example', 'member', 'sales');
  user.run(4, 'Other', 'other@t.example', 'member', 'accounts');

  const lead = db.prepare('INSERT INTO leads (id, name, email, message, team, owner_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
  const note = db.prepare('INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, ?, ?, ?)');
  for (let i = 1; i <= LEAD_COUNT; i++) {
    const team = i % 5 === 0 ? 'accounts' : 'sales';
    const owner = i % 3 === 0 ? 3 : i % 3 === 1 ? null : 1; // member / unassigned / admin
    const created = new Date(Date.UTC(2026, 0, 1) + i * 60000).toISOString();
    lead.run(i, `Lead ${i}`, `l${i}@mail.example`, 'hi', team, owner, created);
    for (let n = 0; n < i % 4; n++) note.run(i, 1, 'x', 'x');
  }

  const { wrapped, counter } = countingDb(db);
  const app = createApp({ db: wrapped, mailer: createMailer(db, { delayMs: 1 }) });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = async (userId) => {
    counter.queries = 0;
    const res = await fetch(`${base}/api/leads`, { headers: { 'x-user-id': String(userId) } });
    return { body: await res.json(), queries: counter.queries };
  };
  return { get, close: () => new Promise((r) => server.close(r)) };
}

test(`GET /api/leads uses a constant number of queries with ${LEAD_COUNT} leads`, async () => {
  const t = await setup();
  try {
    const { body, queries } = await t.get(1);
    assert.equal(body.length, LEAD_COUNT);
    // user lookup + one list query; previously 2 extra queries per lead (~600 x 10ms).
    assert.ok(queries <= 3, `expected at most 3 queries, got ${queries}`);
  } finally {
    await t.close();
  }
});

test('GET /api/leads keeps scoping, ordering, owner_name and notes_count', async () => {
  const t = await setup();
  try {
    const admin = (await t.get(1)).body;
    assert.equal(admin.length, LEAD_COUNT);
    const times = admin.map((l) => l.created_at);
    assert.deepEqual(times, [...times].sort().reverse()); // newest first

    const byId = new Map(admin.map((l) => [l.id, l]));
    assert.equal(byId.get(3).owner_name, 'Member');
    assert.equal(byId.get(2).owner_name, 'Admin');
    assert.equal(byId.get(1).owner_name, null); // unassigned
    assert.equal(byId.get(7).notes_count, 3); // 7 % 4
    assert.equal(byId.get(4).notes_count, 0); // 4 % 4
    assert.deepEqual(Object.keys(byId.get(3)).slice(-2), ['owner_name', 'notes_count']);

    const member = (await t.get(3)).body; // sales leads owned by them or unassigned
    assert.ok(member.length > 0);
    assert.ok(member.every((l) => l.team === 'sales' && (l.owner_id === 3 || l.owner_id === null)));
  } finally {
    await t.close();
  }
});
