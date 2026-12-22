import { test } from 'node:test';
import assert from 'node:assert/strict';
import { digestWindow, runDigest } from '../server/lib/digest.js';
import { startTestServer } from './helpers.js';

// 9:00 AM IST on 11 March 2026 -> the digest must cover 10 March 2026 IST.
const NOW = new Date('2026-03-11T03:30:00.000Z');

// Runs fn with the process timezone set to tz (Lambda's runtime TZ is not guaranteed to be IST).
async function withTimezone(tz, fn) {
  const previous = process.env.TZ;
  process.env.TZ = tz;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
}

for (const tz of ['UTC', 'Asia/Kolkata', 'America/New_York']) {
  test(`digestWindow covers the full previous IST day when runtime TZ is ${tz}`, async () => {
    await withTimezone(tz, () => {
      const { ymd, start, end } = digestWindow(NOW);
      assert.equal(ymd, '2026-03-10');
      assert.equal(start.toISOString(), '2026-03-09T18:30:00.000Z'); // 00:00:00 IST
      assert.equal(end.toISOString(), '2026-03-10T18:29:59.999Z'); // 23:59:59.999 IST
    });
  });
}

test('digest includes leads created just after IST midnight and just before the next IST midnight (runtime TZ UTC)', async () => {
  const t = await startTestServer();
  const insert = t.db.prepare('INSERT INTO leads (name, email, message, team, created_at) VALUES (?, ?, ?, ?, ?)');
  insert.run('Before window', 'a@mail.example', 'hi', 'sales', '2026-03-09T18:29:59.999Z'); // 23:59:59.999 IST on 9 Mar
  insert.run('Just after midnight', 'b@mail.example', 'hi', 'sales', '2026-03-09T18:30:00.000Z'); // 00:00 IST on 10 Mar
  insert.run('Early morning', 'c@mail.example', 'hi', 'sales', '2026-03-09T21:00:00.000Z'); // 02:30 IST on 10 Mar
  insert.run('Late night', 'd@mail.example', 'hi', 'sales', '2026-03-10T18:29:59.999Z'); // 23:59:59.999 IST on 10 Mar
  insert.run('After window', 'e@mail.example', 'hi', 'sales', '2026-03-10T18:30:00.000Z'); // 00:00 IST on 11 Mar

  const sent = [];
  try {
    const result = await withTimezone('UTC', () => runDigest(t.db, { send: async (m) => sent.push(m) }, NOW));

    assert.equal(result.date, '2026-03-10');
    assert.deepEqual(
      result.leads.map((l) => l.name),
      ['Just after midnight', 'Early morning', 'Late night'],
    );
    assert.equal(result.count, 3);
    assert.equal(sent.length, 1);
  } finally {
    await t.close();
  }
});
