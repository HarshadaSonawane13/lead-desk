import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate } from '../server/db.js';
import { createApp } from '../server/app.js';
import { createMailer } from '../server/lib/mailer.js';

// Simulates one Lambda instance: its own app (and in-memory state) over a shared database.
async function startInstance(db, clock) {
  const app = createApp({ db, mailer: createMailer(db, { delayMs: 1 }), clock });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    stats: async () => (await fetch(`${base}/api/stats`)).json(),
    postLead: (name) =>
      fetch(`${base}/api/leads`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name, email: `${name}@mail.example`, message: 'Hi' }),
      }),
    close: () => new Promise((r) => server.close(r)),
  };
}

function freshDb() {
  const db = openDb(':memory:');
  migrate(db);
  return db;
}

test('stats counts leads created on a different instance', async () => {
  const db = freshDb();
  const a = await startInstance(db);
  const b = await startInstance(db);
  try {
    await a.postLead('one');
    await a.postLead('two');
    assert.deepEqual(await a.stats(), { leadsToday: 2 });
    assert.deepEqual(await b.stats(), { leadsToday: 2 });
  } finally {
    await a.close();
    await b.close();
  }
});

test('stats does not reset to zero after a cold start', async () => {
  const db = freshDb();
  const first = await startInstance(db);
  try {
    await first.postLead('one');
  } finally {
    await first.close();
  }
  const restarted = await startInstance(db); // new process: in-memory state is gone
  try {
    assert.deepEqual(await restarted.stats(), { leadsToday: 1 });
  } finally {
    await restarted.close();
  }
});

test('stats counts "today" as the IST calendar day, regardless of runtime timezone', async () => {
  const db = freshDb();
  const insert = db.prepare('INSERT INTO leads (name, email, message, team, created_at) VALUES (?, ?, ?, ?, ?)');
  insert.run('yesterday late', 'a@mail.example', 'hi', 'sales', '2026-03-10T18:29:59.999Z'); // 23:59:59.999 IST, 10 Mar
  insert.run('today start', 'b@mail.example', 'hi', 'sales', '2026-03-10T18:30:00.000Z'); // 00:00 IST, 11 Mar
  insert.run('today later', 'c@mail.example', 'hi', 'sales', '2026-03-11T10:00:00.000Z'); // 15:30 IST, 11 Mar
  insert.run('tomorrow', 'd@mail.example', 'hi', 'sales', '2026-03-11T18:30:00.000Z'); // 00:00 IST, 12 Mar

  const previousTz = process.env.TZ;
  process.env.TZ = 'UTC';
  const inst = await startInstance(db, () => new Date('2026-03-11T12:00:00.000Z')); // 17:30 IST, 11 Mar
  try {
    assert.deepEqual(await inst.stats(), { leadsToday: 2 });
  } finally {
    await inst.close();
    if (previousTz === undefined) delete process.env.TZ;
    else process.env.TZ = previousTz;
  }
});
