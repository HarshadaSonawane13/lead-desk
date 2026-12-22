# Incidents

## Bug 1: Late-night leads missing from the next morning's daily summary

### Bug description
Leads created late at night (and in the early hours) were missing from the daily summary email sent the next morning. The scheduler calls `POST /api/internal/digest` at 9:00 AM IST every day, and the summary is supposed to cover the whole previous calendar day in IST (00:00:00.000 to 23:59:59.999).

### Investigation
- Read `server/lib/digest.js`, the `/api/internal/digest` route in `server/app.js`, and the existing tests in `test/`.
- Checked how `created_at` is stored: the migrations default it to a UTC ISO-8601 string (`strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`). The digest query compares it as a string against `start.toISOString()` and `end.toISOString()`, which is valid.
- Noticed that `digestWindow()` builds its two boundaries differently:
  - `start = new Date(`${ymd}T00:00:00`)` has no offset, so it is read in the runtime's local timezone.
  - `end = new Date(`${ymd}T23:59:59.999+05:30`)` is explicitly IST.
- Ran the original `digestWindow()` for a 9:00 AM IST run (`2026-03-11T03:30:00Z`) with the process timezone set to UTC:
  - `start` = `2026-03-10T00:00:00.000Z` (05:30 IST) instead of `2026-03-09T18:30:00.000Z` (00:00 IST).
  - `end` = `2026-03-10T18:29:59.999Z`, which was already correct.
- Confirmed the calculation of `ymd` (which day to summarize) was correct and did not need changing.

### Confirmed root cause
The runtime timezone on AWS Lambda is UTC, even in the Mumbai region. The start of the digest window was computed from a timestamp with no offset, so it used the runtime's local timezone (UTC) while the end used IST. The window therefore started 5h30m late, and leads created between 00:00 and 05:30 IST on the target day fell outside it. The code comment ("the server runs in the Mumbai region, so local midnight is IST midnight") was wrong. The bug was hidden on developer machines whose own timezone is IST.

### Fix applied
In `server/lib/digest.js`, the start of the window now carries an explicit IST offset, like the end already did:

```js
// before
const start = new Date(`${ymd}T00:00:00`);
// after
const start = new Date(`${ymd}T00:00:00.000+05:30`);
```

The comment above it was updated to say the runtime timezone must not matter. The digest email format and the response structure (`{ date, count, leads }`) are unchanged.

### Regression tests
Added `test/digest.test.js`:
- `digestWindow` returns exactly `2026-03-09T18:30:00.000Z` to `2026-03-10T18:29:59.999Z` for a 9:00 AM IST run, with the runtime timezone set to each of UTC, Asia/Kolkata and America/New_York (3 tests).
- `runDigest`, run under UTC against leads at the window edges, includes leads at 00:00 IST, 02:30 IST and 23:59:59.999 IST, and excludes leads at 23:59:59.999 IST the day before and 00:00 IST the day after (1 test).

### Verification
- Before the fix, the regression tests failed: the UTC and America/New_York window tests and the `runDigest` test failed. The Asia/Kolkata test passed, which is why the bug was not visible on an IST machine.
- After the fix: 8 tests passed, 0 failed (the 4 new digest tests and the 4 existing tests in `test/leads.test.js`).

## Bug 2: "Leads today" counter sometimes resets to zero on the live site

### Bug description
The dashboard's "Leads today" number intermittently dropped to 0 (or to a lower number) on the live site, but always looked right when running locally.

### Investigation
- Read the dashboard (`web/src/Dashboard.jsx`): it only polls `GET /api/stats` every 10 seconds and displays `leadsToday`. No frontend logic is involved.
- Read `server/app.js`: the counter was a plain variable (`leadsToday`) inside `createApp()`, incremented in `POST /api/leads` and returned by `GET /api/stats`. The route never read the database. A second variable, `counterDay`, reset it using `clock().toDateString()`, which uses the runtime's local timezone.
- Read `server/db.js` / `server/index.js`: the database is shared and persistent; the counter was the only piece of state not stored in it.
- Wrote tests that run two app instances over one database (simulating two Lambda instances) and a "restarted" instance. All three failed with `leadsToday: 0` even though leads existed in the database.

### Confirmed root cause
The counter lived in process memory. On AWS Lambda that means:
- A cold start (new, or thawed after being frozen/shut down) begins at 0.
- Each concurrent instance has its own separate count, and only counts leads posted to that instance. Since requests can be routed to any instance, each 10-second poll can hit a different count, including 0.
- "Today" was based on the runtime's local day (UTC on Lambda) rather than the IST day, so it also rolled over at the wrong time (05:30 IST).

Locally there is a single long-lived process with a single counter, so it appeared to work.

### Fix applied
In `server/app.js`, the in-memory `leadsToday` / `counterDay` state and its update in `POST /api/leads` were removed. `GET /api/stats` now counts rows in the shared `leads` table whose `created_at` falls within the current IST calendar day (`00:00:00.000` to `23:59:59.999` at `+05:30`, computed from the injected `clock()`):

```js
const { count } = db
  .prepare('SELECT COUNT(*) AS count FROM leads WHERE created_at >= ? AND created_at <= ?')
  .get(start, end);
res.json({ leadsToday: count });
```

The response format (`{ leadsToday: <number> }`) is unchanged. No schema, migration or frontend changes were needed.

### Regression tests
Added `test/stats.test.js` (3 tests):
- Two instances sharing one database: leads posted to instance A are counted by instance B.
- A cold-started instance still reports leads created before it started (no reset to zero).
- With the runtime timezone set to UTC and the clock at 17:30 IST, only leads from the current IST day are counted (23:59:59.999 IST the previous day and 00:00 IST the next day are excluded).

### Verification
- Before the fix, all 3 new tests failed (each returned `leadsToday: 0`).
- After the fix: 11 tests passed, 0 failed (3 new stats tests, 4 digest tests from Bug 1, 4 existing lead tests). Run with `node --test test/leads.test.js test/digest.test.js test/stats.test.js`.

## Bug 3: Leads list is slow with a few hundred leads

### Bug description
The Leads page took several seconds to load once there were a few hundred leads on the live site, but was instant locally.

### Investigation
- Read `web/src/LeadList.jsx`: a single `GET /api/leads` fetch and a plain table render, with no client-side filtering or sorting. Not the cause.
- Read `server/lib/access.js`: `leadScope()` only builds the `WHERE` clause. Not the cause.
- Read `GET /api/leads` in `server/app.js`: after the main `SELECT`, it ran two more queries for every lead (the owner's name from `users`, and `COUNT(*)` from `notes`).
- Measured it with a test that counts executed statements for 300 leads: 502 queries for one request.

### Confirmed root cause
An N+1 query pattern in `GET /api/leads`: 2N+1 queries for N leads. Each query on the hosted SQLite takes about 10ms, so 300 leads meant roughly 600 queries, or about 6 seconds, growing linearly with the number of leads. Locally the queries take microseconds, so the problem was invisible.

### Fix applied
In `server/app.js`, the list is now a single query that joins the owner name and a grouped notes count:

```sql
SELECT leads.*, users.name AS owner_name, COALESCE(nc.count, 0) AS notes_count
FROM leads
LEFT JOIN users ON users.id = leads.owner_id
LEFT JOIN (SELECT lead_id, COUNT(*) AS count FROM notes GROUP BY lead_id) nc ON nc.lead_id = leads.id
WHERE <scope.where>
ORDER BY leads.created_at DESC
```

The `leadScope()` function is still used unchanged to build the `WHERE` clause, and the ordering and response shape (all lead columns, then `owner_name` and `notes_count`) are unchanged. No schema, migration or frontend change was needed.

### Regression tests
Added `test/leads-list.test.js` (300 seeded leads with owners and notes; statements are counted by wrapping the database):
- `GET /api/leads` uses at most 3 queries (user lookup plus the list query) regardless of lead count.
- The result keeps newest-first ordering, `owner_name` (null when unassigned), `notes_count` (0 when no notes), the field order, the admin view (all leads) and the member view (only own or unassigned leads in their team).
- Not covered: manager access is not tested. The manager scope is unchanged because the query still takes its `WHERE` clause from `leadScope()`, but no test verifies it. Separately, `leadScope()` currently returns every lead for managers although its comment says "every lead in their team". That discrepancy is outside the scope of Bug 3 and was left as it is.

### Verification
- Before the fix: the query-count test failed (502 queries); the behaviour test passed, as it describes existing behaviour.
- After the fix: both new tests pass. Full run of `node --test test/leads.test.js test/digest.test.js test/stats.test.js test/leads-list.test.js`: 13 tests passed, 0 failed.

## Bug 4: Sales manager can see Accounts team leads

### Bug description
A manager in the sales team could see leads belonging to the accounts team (and an accounts manager could see sales leads).

### Investigation
- Read `leadScope()` in `server/lib/access.js`. Its comment states the intended rules: admin sees every lead, manager sees every lead in their team, member sees leads in their team that are assigned to them or unassigned.
- The code handled `admin` and `manager` together and returned `{ where: '1 = 1' }` (no filter), so managers were not limited to their team. The member branch was correct.
- Checked every use of `leadScope()` and every route that touches leads in `server/app.js`. Only `GET /api/leads` used it. `GET /api/leads/:id` and `POST /api/leads/:id/notes` only required a signed-in user and looked leads up by id alone.
- Confirmed with tests (see below) that fail on the original code.

### Confirmed root cause
1. `leadScope()` gave managers the same unrestricted scope as admins, so the list showed leads from all teams.
2. The lead detail and add-note routes never applied `leadScope()`, so any signed-in user (managers and members included) could read any lead and its notes, or add a note to it, from any team, by id. Fixing only the list would have left leads reachable by id.

### Fix applied
- `server/lib/access.js`: admin keeps `1 = 1`; manager now gets `leads.team = ?` with their team; the member rule is unchanged.
- `server/app.js`: `GET /api/leads/:id` and `POST /api/leads/:id/notes` now look the lead up with `AND ${scope.where}` from `leadScope(req.user)`. A lead that is out of scope returns the same 404 as a missing lead, so its existence is not revealed, and no note is written.

Response formats, the list query from Bug 3, and all other routes are unchanged. No schema, migration or frontend change was needed.

### Regression tests
Added `test/access.test.js` (8 tests; 6 users across both teams and roles, 8 leads with different owners and some unassigned):
- `leadScope()` output for admin, manager and member.
- List: sales manager sees only sales leads; accounts manager sees only accounts leads; sales and accounts members see only their team's own/unassigned leads; admin sees both teams.
- Detail route: 200 for in-scope leads, 404 for other-team leads and for other members' leads, 404 for a missing lead; admin can open any lead.
- Notes route: 201 for in-scope leads (including admin on any team), 404 for out-of-scope leads, and the number of notes in the database does not change after the 404s.

### Verification
- Before the fix: 5 of the 8 tests failed (the `leadScope()` unit test, both manager list tests, the detail test and the notes test). The 3 tests describing unchanged behaviour (member lists, admin list) passed.
- After the fix: all 8 pass. Full run of `node --test test/leads.test.js test/digest.test.js test/stats.test.js test/leads-list.test.js test/access.test.js`: 21 tests passed, 0 failed (this includes the Bug 1, 2 and 3 tests).

## Bug 5: Lead notes appear empty after the latest database migration

### Bug description
After migration 003 was deployed, older notes on a lead showed up as empty paragraphs, although the lead list still counted them. Notes added after the migration looked fine.

### Investigation
- Traced the note path: `POST /api/leads/:id/notes` writes both `body` and `content` (`server/app.js`); `GET /api/leads/:id` reads `notes.content AS text`; `web/src/LeadDetail.jsx` renders `n.text`.
- Read migrations 002 and 003. Migration 003 adds a `content` column and is meant to copy `body` into it:
  ```sql
  ALTER TABLE notes ADD COLUMN content TEXT;
  UPDATE notes SET content = body WHERE content IS NOT NULL;
  ```
- Reproduced in a throwaway in-memory database: applied 001 and 002, inserted two notes, applied 003. Both rows had `body` filled and `content` NULL, so the API returned `text: null`.
- Checked `server/seed.js`: it inserted notes with `body` only, so a freshly seeded database had the same problem.

### Confirmed root cause
Migration 003's backfill has an inverted condition. `ADD COLUMN` leaves `content` NULL on every existing row, so `WHERE content IS NOT NULL` matches nothing and no text is copied. Notes created before 003 therefore keep their text only in `body`, while the API reads `content`. The API query, serialization and frontend are correct for the new schema. The migration still succeeded and was recorded as applied, so it never re-runs. Because 001-003 are already applied in production, they cannot be edited.

### Fix applied
- New migration `server/migrations/004_backfill_notes_content.sql`:
  ```sql
  UPDATE notes SET content = body WHERE content IS NULL;
  ```
  It only touches rows that still have no content, never overwrites existing content, keeps `body`, drops nothing, and is safe to run again. `migrate()` applies it on the next startup/deploy.
- `server/seed.js`: the note `INSERT` now also fills `content`, so newly seeded databases do not have empty notes.

Migrations 001, 002 and 003, the API routes and the frontend are unchanged. No schema change was needed.

### Regression tests
Added `test/notes-migration.test.js` (6 tests; older migration states are reproduced by staging migration files in temp directories):
- Migrations 001-003 are still present and 004 exists.
- Notes created at the 002 stage keep their text after running the remaining migrations.
- Production state (001-003 already applied, legacy notes with NULL `content`): running `migrate()` applies only 004, backfills the text, and `GET /api/leads/:id` returns it as `text`.
- 004 does not overwrite existing `content`, keeps `body`, and a second `migrate()` does nothing and leaves the data unchanged.
- A note added through the API after migration is returned correctly.
- Running the seed script (with `DB_PATH` pointing to a temp database) leaves no note with empty `content`.

### Verification
- Before the fix: 5 of the 6 tests failed. The test for notes added through the API passed, since that path already worked.
- After the fix: all 6 pass.
- Full run of `node --test test/leads.test.js test/digest.test.js test/stats.test.js test/leads-list.test.js test/access.test.js test/notes-migration.test.js`: 27 tests passed, 0 failed (this includes the Bug 1-4 tests).
