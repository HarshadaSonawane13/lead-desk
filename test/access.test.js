import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, addUser } from './helpers.js';
import { leadScope } from '../server/lib/access.js';

// Users: 1 admin(sales), 2 sales manager, 3 accounts manager, 4 sales member, 5 accounts member, 6 other sales member
// Leads (id: team/owner): 1 sales/4, 2 sales/null, 3 sales/6, 4 sales/2, 5 accounts/5, 6 accounts/null, 7 accounts/3, 8 accounts/4
async function setup() {
  const t = await startTestServer();
  addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
  addUser(t.db, { id: 2, role: 'manager', team: 'sales' });
  addUser(t.db, { id: 3, role: 'manager', team: 'accounts' });
  addUser(t.db, { id: 4, role: 'member', team: 'sales' });
  addUser(t.db, { id: 5, role: 'member', team: 'accounts' });
  addUser(t.db, { id: 6, role: 'member', team: 'sales' });
  const insert = t.db.prepare('INSERT INTO leads (id, name, email, message, team, owner_id) VALUES (?, ?, ?, ?, ?, ?)');
  const leads = [
    [1, 'sales', 4],
    [2, 'sales', null],
    [3, 'sales', 6],
    [4, 'sales', 2],
    [5, 'accounts', 5],
    [6, 'accounts', null],
    [7, 'accounts', 3],
    [8, 'accounts', 4], // odd data: accounts lead owned by a sales member
  ];
  for (const [id, team, owner] of leads) insert.run(id, `Lead ${id}`, `l${id}@mail.example`, 'hi', team, owner);
  return t;
}

const ids = (res) => res.body.map((l) => l.id).sort((a, b) => a - b);

test('leadScope: admin unrestricted, manager limited to own team, member to own/unassigned in team', () => {
  assert.deepEqual(leadScope({ id: 1, role: 'admin', team: 'sales' }), { where: '1 = 1', params: [] });
  const manager = leadScope({ id: 2, role: 'manager', team: 'sales' });
  assert.match(manager.where, /leads\.team = \?/);
  assert.deepEqual(manager.params, ['sales']);
  assert.doesNotMatch(manager.where, /owner_id/);
  assert.deepEqual(leadScope({ id: 4, role: 'member', team: 'sales' }).params, ['sales', 4]);
});

test('list: sales manager sees only sales leads', async () => {
  const t = await setup();
  try {
    assert.deepEqual(ids(await t.request('/api/leads', { userId: 2 })), [1, 2, 3, 4]);
  } finally {
    await t.close();
  }
});

test('list: accounts manager sees only accounts leads', async () => {
  const t = await setup();
  try {
    assert.deepEqual(ids(await t.request('/api/leads', { userId: 3 })), [5, 6, 7, 8]);
  } finally {
    await t.close();
  }
});

test('list: sales member sees only own and unassigned sales leads', async () => {
  const t = await setup();
  try {
    assert.deepEqual(ids(await t.request('/api/leads', { userId: 4 })), [1, 2]);
    assert.deepEqual(ids(await t.request('/api/leads', { userId: 6 })), [2, 3]);
  } finally {
    await t.close();
  }
});

test('list: accounts member sees only own and unassigned accounts leads', async () => {
  const t = await setup();
  try {
    assert.deepEqual(ids(await t.request('/api/leads', { userId: 5 })), [5, 6]);
  } finally {
    await t.close();
  }
});

test('list: admin sees both teams', async () => {
  const t = await setup();
  try {
    assert.deepEqual(ids(await t.request('/api/leads', { userId: 1 })), [1, 2, 3, 4, 5, 6, 7, 8]);
  } finally {
    await t.close();
  }
});

test('detail: in-scope leads are returned, out-of-scope leads are 404', async () => {
  const t = await setup();
  try {
    // sales manager
    assert.equal((await t.request('/api/leads/1', { userId: 2 })).status, 200);
    assert.equal((await t.request('/api/leads/3', { userId: 2 })).status, 200); // owned by another member, same team
    assert.equal((await t.request('/api/leads/5', { userId: 2 })).status, 404);
    // accounts manager
    assert.equal((await t.request('/api/leads/5', { userId: 3 })).status, 200);
    assert.equal((await t.request('/api/leads/1', { userId: 3 })).status, 404);
    // sales member
    assert.equal((await t.request('/api/leads/1', { userId: 4 })).status, 200);
    assert.equal((await t.request('/api/leads/2', { userId: 4 })).status, 200); // unassigned
    assert.equal((await t.request('/api/leads/3', { userId: 4 })).status, 404); // other member's lead
    assert.equal((await t.request('/api/leads/5', { userId: 4 })).status, 404); // other team
    // accounts member
    assert.equal((await t.request('/api/leads/6', { userId: 5 })).status, 200);
    assert.equal((await t.request('/api/leads/2', { userId: 5 })).status, 404);
    // admin
    assert.equal((await t.request('/api/leads/1', { userId: 1 })).status, 200);
    assert.equal((await t.request('/api/leads/5', { userId: 1 })).status, 200);
    // missing lead
    assert.equal((await t.request('/api/leads/999', { userId: 1 })).status, 404);
  } finally {
    await t.close();
  }
});

test('notes: can be added to in-scope leads only; out-of-scope is 404 and nothing is written', async () => {
  const t = await setup();
  const notesCount = () => t.db.prepare('SELECT COUNT(*) AS n FROM notes').get().n;
  const post = (id, userId) => t.request(`/api/leads/${id}/notes`, { method: 'POST', userId, body: { text: 'hello' } });
  try {
    assert.equal((await post(1, 2)).status, 201); // sales manager, sales lead
    assert.equal((await post(5, 3)).status, 201); // accounts manager, accounts lead
    assert.equal((await post(2, 4)).status, 201); // sales member, unassigned lead
    assert.equal((await post(5, 1)).status, 201); // admin, any team
    const before = notesCount();
    assert.equal(before, 4);

    assert.equal((await post(5, 2)).status, 404); // sales manager -> accounts lead
    assert.equal((await post(1, 3)).status, 404); // accounts manager -> sales lead
    assert.equal((await post(3, 4)).status, 404); // sales member -> other member's lead
    assert.equal((await post(5, 4)).status, 404); // sales member -> accounts lead
    assert.equal((await post(1, 5)).status, 404); // accounts member -> sales lead
    assert.equal(notesCount(), before);
  } finally {
    await t.close();
  }
});
