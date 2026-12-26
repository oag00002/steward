// Funds, contributors (envelopes) and offering batches.
import { HttpError, bad, notFound, blank, dateOrNull, intOrNull, parseCents, all, first, run, stmt, batch, isUnique, audit, thisYear, yearBounds, mailAddress } from '../lib.js';
import { RANK } from '../auth.js';

export const OTHER_ENVELOPE_START = 100000; // numbers for givers who don't use physical envelopes

async function usedNumbers(db) {
  return new Set((await all(db, 'SELECT envelope_no FROM contributors WHERE envelope_no IS NOT NULL')).map(r => r.envelope_no));
}
export async function nextAvailable(db) {
  const used = await usedNumbers(db);
  for (let n = 1; n < OTHER_ENVELOPE_START; n++) if (!used.has(n)) return n;
  return null;
}
async function nextHighest(db) {
  return (await first(db, `SELECT COALESCE(MAX(envelope_no),0)+1 AS n FROM contributors WHERE envelope_no < ${OTHER_ENVELOPE_START}`)).n;
}
export async function nextOther(db) {
  return (await first(db, `SELECT MAX(COALESCE(MAX(envelope_no),0)+1, ${OTHER_ENVELOPE_START}) AS n FROM contributors WHERE envelope_no >= ${OTHER_ENVELOPE_START}`)).n;
}

const pairName = (f1, l1, f2, l2) => !f1 ? '(nobody)' : !f2 ? `${f1} ${l1}` : l1 === l2 ? `${f1} & ${f2} ${l1}` : `${f1} ${l1} & ${f2} ${l2}`;

// Who may be on an envelope next year: one or two people, from the envelope's own household.
async function checkNextPeople(db, row, up1, up2) {
  if (!up1 && up2) { up1 = up2; up2 = null; }
  if (!up1) throw bad("An envelope needs someone on it. To end it, mark it as stopping instead.");
  if (up1 === up2) up2 = null;
  const ids = [up1, up2].filter(Boolean);
  const found = await all(db, `SELECT id, household_id FROM people WHERE id IN (${ids.map(() => '?').join(',')})`, ...ids);
  if (found.length !== ids.length) throw bad('That person is not in membership.');
  const home = (await first(db, 'SELECT household_id FROM people WHERE id = ?', row.person_id))?.household_id;
  if (found.some(p => p.household_id !== home)) throw bad("Next year's people must be from the same household as this envelope.");
  return { up1, up2 };
}

export function summarize(lines) {
  const byFund = {};
  let total = 0, checks = 0;
  const envelopes = new Set();
  for (const l of lines) {
    total += l.amount_cents;
    if (l.check_no) checks += l.amount_cents;
    if (l.contributor_id) envelopes.add(l.contributor_id);
    const k = l.fund_id;
    byFund[k] = byFund[k] || { fund_id: k, fund_code: l.fund_code, fund_name: l.fund_name, total_cents: 0, count: 0 };
    byFund[k].total_cents += l.amount_cents;
    byFund[k].count++;
  }
  return {
    total_cents: total, check_cents: checks, cash_cents: total - checks, line_count: lines.length, envelope_count: envelopes.size,
    by_fund: Object.values(byFund).sort((a, b) => a.fund_code - b.fund_code),
  };
}

const isFinance = c => RANK[c.user.role] >= RANK.finance;

async function loadBatch(c, id) {
  const b = await first(c.db, `SELECT b.*, cu.username AS created_by_name, pu.username AS posted_by_name
    FROM batches b LEFT JOIN users cu ON cu.id = b.created_by LEFT JOIN users pu ON pu.id = b.posted_by WHERE b.id = ?`, id);
  if (!b) throw notFound('Batch');
  if (b.status === 'posted' && !isFinance(c)) throw new HttpError(403, 'Posted batches are only visible to the financial secretary.');
  return b;
}

const batchLines = (db, id) => all(db, `
  SELECT o.id, o.contributor_id, o.fund_id, o.amount_cents, o.check_no, o.memo, o.client_id, o.created_at,
    cv.envelope_no, COALESCE(cv.display_name, 'Loose offering (no envelope)') AS display_name,
    f.code AS fund_code, f.name AS fund_name, u.username AS entered_by
  FROM offerings o JOIN funds f ON f.id = o.fund_id
  LEFT JOIN contributor_view cv ON cv.id = o.contributor_id
  LEFT JOIN users u ON u.id = o.entered_by
  WHERE o.batch_id = ? ORDER BY o.id`, id);

async function validateContributor(db, body, id = null) {
  const c = {
    person_id: intOrNull(body.person_id),
    joint_person_id: intOrNull(body.joint_person_id),
    custom_name: blank(body.custom_name),
    other_name: blank(body.other_name),
    other_address1: blank(body.other_address1), other_address2: blank(body.other_address2),
    other_city: blank(body.other_city), other_state: blank(body.other_state), other_zip: blank(body.other_zip),
    other_email: blank(body.other_email),
    statement_method: ['mail', 'email', 'none'].includes(body.statement_method) ? body.statement_method : 'mail',
    uses_envelopes: body.uses_envelopes !== false ? 1 : 0,
    skip_renumber: body.skip_renumber === true ? 1 : 0,
    active: body.active !== false ? 1 : 0,
    notes: blank(body.notes),
  };
  if (!c.person_id && !c.other_name) throw bad('Choose a person from membership, or enter a name for an other giver.');
  if (c.joint_person_id && !c.person_id) throw bad('A joint contributor needs a primary contributor.');
  if (c.person_id && c.joint_person_id) {
    if (c.person_id === c.joint_person_id) throw bad('The joint contributor must be a different person.');
    const rows = await all(db, 'SELECT id, household_id FROM people WHERE id IN (?,?)', c.person_id, c.joint_person_id);
    if (rows.length !== 2 || rows[0].household_id !== rows[1].household_id) throw bad('A joint contributor must live in the same household.');
  }
  for (const pid of [c.person_id, c.joint_person_id].filter(Boolean)) {
    const hit = await first(db, `SELECT envelope_no FROM contributors WHERE (person_id = ?1 OR joint_person_id = ?1) AND active = 1 AND id <> ?2
      AND NOT (upcoming_people = 1 AND ?1 NOT IN (COALESCE(upcoming_person_id, 0), COALESCE(upcoming_joint_person_id, 0)))`, pid, id || 0);
    if (hit) throw bad(`That person is already on envelope ${hit.envelope_no ?? '(no number)'}.`);
  }
  let env = body.envelope_no;
  if (env === 'next') env = await nextAvailable(db);
  else if (env === 'highest') env = await nextHighest(db);
  else env = intOrNull(env);
  if (env !== null && env < 0) throw bad('Envelope numbers must be positive.');
  if (env === 0) throw bad('Envelope 0 is reserved for loose offering.');
  if (!env && !c.uses_envelopes) env = await nextOther(db);
  c.envelope_no = env;
  c.upcoming_envelope_no = intOrNull(body.upcoming_envelope_no);
  return c;
}

async function resolveLine(db, body, batchDate) {
  const amount = parseCents(body.amount ?? (body.amount_cents != null ? body.amount_cents / 100 : null));
  if (!amount) throw bad('Enter an amount.');
  if (Math.abs(amount) > 100000000) throw bad('That amount looks too large.');
  let contributorId = null;
  if (body.anonymous) contributorId = null;
  else if (body.contributor_id) {
    contributorId = Number(body.contributor_id);
    if (!(await first(db, 'SELECT id FROM contributors WHERE id = ?', contributorId))) throw bad('That envelope no longer exists.');
  } else if (blank(body.envelope_no)) {
    const env = intOrNull(body.envelope_no);
    const sw = await first(db, `SELECT value FROM settings WHERE key = 'numbers_switched_on'`);
    const col = sw?.value && batchDate && batchDate < sw.value ? 'prior_envelope_no' : 'envelope_no';
    const hit = await first(db, `SELECT id FROM contributors WHERE ${col} = ?`, env);
    if (!hit) throw bad(`There is no envelope #${env}.`);
    contributorId = hit.id;
  } else throw bad('Enter an envelope number (or mark it as loose offering).');
  const fundId = Number(body.fund_id);
  if (!fundId || !(await first(db, 'SELECT id FROM funds WHERE id = ?', fundId))) throw bad('Choose a fund.');
  return { contributor_id: contributorId, fund_id: fundId, amount_cents: amount, check_no: blank(body.check_no), memo: blank(body.memo) };
}

export default function (r) {
  // ---------------- Funds ----------------
  r.get('/api/funds', 'counter', c => all(c.db, 'SELECT * FROM funds ORDER BY active DESC, code'));

  const saveFund = async (c, id) => {
    const body = await c.body();
    const code = intOrNull(body.code);
    const name = blank(body.name);
    if (!code || !name) throw bad('Fund number and name are required.');
    try {
      if (id) {
        const m = await run(c.db, 'UPDATE funds SET code=?, name=?, deductible=?, active=? WHERE id=?', code, name, body.deductible !== false, body.active !== false, id);
        if (!m.changes) throw notFound('Fund');
      } else {
        id = (await run(c.db, 'INSERT INTO funds (code, name, deductible, active) VALUES (?,?,?,?)', code, name, body.deductible !== false, body.active !== false)).last_row_id;
      }
    } catch (e) {
      if (isUnique(e)) throw bad(`Fund number ${code} is already used.`);
      throw e;
    }
    await audit(c, 'fund_save', `${code} ${name}`);
    return first(c.db, 'SELECT * FROM funds WHERE id = ?', id);
  };
  r.post('/api/funds', 'finance', c => saveFund(c, null));
  r.put('/api/funds/:id', 'finance', c => saveFund(c, c.params.id));

  // ---------------- Contributors / envelopes ----------------
  // Envelope -> name list for fast lookups while counting (cached on the phone).
  r.get('/api/contributors/directory', 'counter', c => all(c.db,
    'SELECT id, envelope_no, prior_envelope_no, display_name, prior_name, sort_name, active FROM contributor_view ORDER BY envelope_no IS NULL, envelope_no, sort_name'));

  r.get('/api/contributors', 'finance', async c => {
    const [from, to] = yearBounds(intOrNull(c.query.get('year')) || thisYear());
    return all(c.db, `
      SELECT cv.id, cv.envelope_no, cv.upcoming_envelope_no, cv.prior_envelope_no, cv.display_name, cv.sort_name,
        cv.household_id, cv.household_name, cv.is_other_giver, cv.statement_method, cv.uses_envelopes,
        cv.skip_renumber, cv.active, cv.person_id, cv.joint_person_id,
        COALESCE(t.total, 0) AS year_total_cents
      FROM contributor_view cv
      LEFT JOIN (SELECT o.contributor_id, SUM(o.amount_cents) AS total FROM offerings o JOIN batches b ON b.id = o.batch_id
        WHERE b.status = 'posted' AND b.batch_date BETWEEN ? AND ? GROUP BY o.contributor_id) t ON t.contributor_id = cv.id
      ORDER BY cv.active DESC, cv.envelope_no IS NULL, cv.envelope_no, cv.sort_name`, from, to);
  });

  r.get('/api/contributors/next-envelope', 'finance', async c => ({ next_available: await nextAvailable(c.db), next_highest: await nextHighest(c.db) }));

  r.get('/api/contributors/next-year', 'finance', async c => {
    const rows = await all(c.db, `
      SELECT cv.id, cv.envelope_no, cv.upcoming_envelope_no, cv.display_name, cv.sort_name, cv.upcoming_name, cv.upcoming_skip, cv.household_id,
        cv.person_id, cv.joint_person_id, cv.custom_name, cv.upcoming_people, cv.upcoming_person_id, cv.upcoming_joint_person_id,
        u1.first_name AS u1_first, u1.last_name AS u1_last, u2.first_name AS u2_first, u2.last_name AS u2_last,
        cv.skip_renumber, cv.uses_envelopes, cv.active, cv.is_other_giver, cv.statement_method,
        cv.use_alt, cv.home_address1, cv.home_address2, cv.home_city, cv.home_state, cv.home_zip,
        cv.alt_address1, cv.alt_address2, cv.alt_city, cv.alt_state, cv.alt_zip,
        p1.first_name AS p1_first, p1.last_name AS p1_last, p1.status AS p1_status, p1.death_date AS p1_death,
        p2.first_name AS p2_first, p2.last_name AS p2_last, p2.status AS p2_status, p2.death_date AS p2_death,
        (SELECT MAX(b.batch_date) FROM offerings o JOIN batches b ON b.id = o.batch_id WHERE o.contributor_id = cv.id) AS last_gift
      FROM contributor_view cv
      LEFT JOIN people p1 ON p1.id = cv.person_id
      LEFT JOIN people p2 ON p2.id = cv.joint_person_id
      LEFT JOIN people u1 ON u1.id = cv.upcoming_person_id
      LEFT JOIN people u2 ON u2.id = cv.upcoming_joint_person_id
      WHERE cv.active = 1 OR cv.upcoming_envelope_no IS NOT NULL
      ORDER BY cv.upcoming_envelope_no IS NULL, cv.upcoming_envelope_no, cv.sort_name COLLATE NOCASE`);
    for (const r of rows) {
      const a = mailAddress(r);
      r.address = [a.address1, a.address2].filter(Boolean);
      r.city_line = [a.city && `${a.city},`, a.state, a.zip].filter(Boolean).join(' ');
      Object.assign(r, { city: a.city, state: a.state, zip: a.zip });
      // The name next year's envelopes and statements will carry.
      r.next_name = r.upcoming_name || (r.upcoming_people ? pairName(r.u1_first, r.u1_last, r.u2_first, r.u2_last) : r.display_name);
      for (const k of ['use_alt', 'home_address1', 'home_address2', 'home_city', 'home_state', 'home_zip', 'alt_address1', 'alt_address2', 'alt_city', 'alt_state', 'alt_zip']) delete r[k];
    }
    const switched = await first(c.db, `SELECT value FROM settings WHERE key = 'numbers_switched_on'`);
    return { rows, numbers_switched_on: switched?.value || null };
  });

  r.get('/api/contributors/:id', 'finance', async c => {
    const row = await first(c.db, 'SELECT * FROM contributor_view WHERE id = ?', c.params.id);
    if (!row) throw notFound('Contributor');
    return row;
  });

  r.get('/api/contributors/:id/giving', 'finance', async c => {
    const [dFrom, dTo] = yearBounds(thisYear());
    const from = dateOrNull(c.query.get('from')) || dFrom;
    const to = dateOrNull(c.query.get('to')) || dTo;
    return all(c.db, `
      SELECT o.id, b.id AS batch_id, b.batch_date, b.status, f.code AS fund_code, f.name AS fund_name, o.amount_cents, o.check_no, o.memo
      FROM offerings o JOIN batches b ON b.id = o.batch_id JOIN funds f ON f.id = o.fund_id
      WHERE o.contributor_id = ? AND b.batch_date BETWEEN ? AND ?
      ORDER BY b.batch_date, f.code, o.id`, c.params.id, from, to);
  });

  const saveContributor = async (c, id) => {
    if (id && !(await first(c.db, 'SELECT id FROM contributors WHERE id = ?', id))) throw notFound('Contributor');
    const v = await validateContributor(c.db, await c.body(), id);
    const keys = Object.keys(v);
    try {
      if (id) await run(c.db, `UPDATE contributors SET ${keys.map(k => `${k} = ?`).join(', ')} WHERE id = ?`, ...keys.map(k => v[k]), id);
      else id = (await run(c.db, `INSERT INTO contributors (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`, ...keys.map(k => v[k]))).last_row_id;
    } catch (e) {
      if (isUnique(e)) throw bad(`Envelope ${v.envelope_no} is already assigned.`);
      throw e;
    }
    const full = await first(c.db, 'SELECT * FROM contributor_view WHERE id = ?', id);
    await audit(c, 'contributor_save', `#${full.envelope_no} ${full.display_name}`);
    return full;
  };
  r.post('/api/contributors', 'finance', c => saveContributor(c, null));
  r.put('/api/contributors/:id', 'finance', c => saveContributor(c, c.params.id));

  r.delete('/api/contributors/:id', 'finance', async c => {
    const g = await first(c.db, 'SELECT count(*) AS n FROM offerings WHERE contributor_id = ?', c.params.id);
    if (g.n) throw bad('This envelope has giving records. Mark it inactive instead of deleting it.');
    await run(c.db, 'DELETE FROM contributors WHERE id = ?', c.params.id);
    await audit(c, 'contributor_delete', c.params.id);
    return { ok: true };
  });

  // Year-end: fill in next year's envelope numbers.
  r.post('/api/contributors/renumber', 'finance', async c => {
    const body = await c.body();
    const start = intOrNull(body.start) || 1;
    const mode = body.mode === 'alphabetical' ? 'alphabetical' : 'keep_order';
    await run(c.db, 'UPDATE contributors SET upcoming_envelope_no = NULL WHERE upcoming_skip = 1');
    const rows = await all(c.db, `SELECT id, envelope_no, skip_renumber FROM contributor_view WHERE active = 1 AND uses_envelopes = 1 AND upcoming_skip = 0
      ORDER BY ${mode === 'alphabetical' ? 'sort_name COLLATE NOCASE, envelope_no' : 'envelope_no IS NULL, envelope_no, sort_name COLLATE NOCASE'}`);
    const reserved = new Set(rows.filter(x => x.skip_renumber && x.envelope_no).map(x => x.envelope_no));
    let n = start;
    const plan = [];
    for (const row of rows) {
      if (row.skip_renumber) { plan.push({ id: row.id, n: row.envelope_no }); continue; }
      while (reserved.has(n)) n++;
      plan.push({ id: row.id, n });
      n++;
    }
    await run(c.db, `UPDATE contributors SET upcoming_envelope_no =
      (SELECT json_extract(j.value, '$.n') FROM json_each(?1) j WHERE json_extract(j.value, '$.id') = contributors.id)
      WHERE id IN (SELECT json_extract(value, '$.id') FROM json_each(?1))`, JSON.stringify(plan));
    await audit(c, 'envelope_renumber', `${mode} from ${start}`);
    return { ok: true, count: plan.filter((p, i) => !rows[i].skip_renumber).length };
  });

  r.post('/api/contributors/clear-upcoming', 'finance', async c => {
    await run(c.db, 'UPDATE contributors SET upcoming_envelope_no = NULL, upcoming_name = NULL, upcoming_skip = 0, upcoming_people = 0, upcoming_person_id = NULL, upcoming_joint_person_id = NULL');
    await audit(c, 'envelope_clear_upcoming', '');
    return { ok: true };
  });

  // ---------- Next year's envelopes (planned without touching this year's records) ----------
  // Save one giver's plan for next year. Body: any of { upcoming_envelope_no, upcoming_name, upcoming_skip,
  // upcoming_people, upcoming_person_id, upcoming_joint_person_id }.
  r.put('/api/contributors/:id/next', 'finance', async c => {
    const body = await c.body();
    const row = await first(c.db, 'SELECT * FROM contributors WHERE id = ?', c.params.id);
    if (!row) throw notFound('Envelope');
    const num = 'upcoming_envelope_no' in body ? intOrNull(body.upcoming_envelope_no) : row.upcoming_envelope_no;
    if (num !== null && num <= 0) throw bad('Envelope numbers must be 1 or more.');
    const skip = 'upcoming_skip' in body ? (body.upcoming_skip ? 1 : 0) : row.upcoming_skip;
    const name = 'upcoming_name' in body ? blank(body.upcoming_name) : row.upcoming_name;
    if (num !== null && !skip) {
      const taken = await first(c.db, 'SELECT id FROM contributor_view WHERE upcoming_envelope_no = ? AND upcoming_skip = 0 AND id <> ?', num, row.id);
      if (taken) throw bad(`Next year's number ${num} is already planned for someone else.`);
    }
    let people = row.upcoming_people, up1 = row.upcoming_person_id, up2 = row.upcoming_joint_person_id;
    if ('upcoming_people' in body) {
      people = body.upcoming_people ? 1 : 0;
      up1 = people ? intOrNull(body.upcoming_person_id) : null;
      up2 = people ? intOrNull(body.upcoming_joint_person_id) : null;
      if (people) {
        if (!row.person_id) throw bad('Other givers have no membership people to change.');
        ({ up1, up2 } = await checkNextPeople(c.db, row, up1, up2));
        // Same people as now: nothing changes.
        if (up1 === row.person_id && (up2 || null) === (row.joint_person_id || null)) { people = 0; up1 = null; up2 = null; }
      }
    }
    await run(c.db, `UPDATE contributors SET upcoming_envelope_no = ?, upcoming_name = ?, upcoming_skip = ?,
      upcoming_people = ?, upcoming_person_id = ?, upcoming_joint_person_id = ? WHERE id = ?`, skip ? null : num, name, skip, people, up1, up2, row.id);
    return first(c.db, 'SELECT id, upcoming_envelope_no, upcoming_name, upcoming_skip, upcoming_people, upcoming_person_id, upcoming_joint_person_id FROM contributors WHERE id = ?', row.id);
  });

  // Give someone their own envelope starting next year (e.g. a couple separating, or a widow's adult child).
  // Their current envelope must already drop them next year, so last year's statements still show them together.
  r.post('/api/contributors/next/own-envelope', 'finance', async c => {
    const body = await c.body();
    const pid = intOrNull(body.person_id);
    const person = pid && await first(c.db, 'SELECT id, first_name, last_name FROM people WHERE id = ?', pid);
    if (!person) throw bad('Choose a person.');
    const num = intOrNull(body.upcoming_envelope_no);
    if (num !== null && num <= 0) throw bad('Envelope numbers must be 1 or more.');
    // Where will this person be after the switch?
    const after = await all(c.db, `SELECT id, envelope_no FROM contributors WHERE active = 1 AND upcoming_skip = 0 AND (
        (upcoming_people = 0 AND ?1 IN (COALESCE(person_id, 0), COALESCE(joint_person_id, 0)))
        OR (upcoming_people = 1 AND ?1 IN (COALESCE(upcoming_person_id, 0), COALESCE(upcoming_joint_person_id, 0))))`, pid);
    if (after.length) throw bad(`${person.first_name} ${person.last_name} will still be on envelope ${after[0].envelope_no ?? '(new)'} next year. Take them off it first.`);
    if (num !== null) {
      const taken = await first(c.db, 'SELECT id FROM contributors WHERE upcoming_envelope_no = ? AND upcoming_skip = 0', num);
      if (taken) throw bad(`Next year's number ${num} is already planned for someone else.`);
    }
    const m = await run(c.db, `INSERT INTO contributors (envelope_no, upcoming_envelope_no, person_id, statement_method, uses_envelopes, active)
      VALUES (NULL, ?, ?, 'mail', 1, 1)`, num, pid);
    await audit(c, 'envelope_plan_own', `${person.first_name} ${person.last_name} next year${num ? ` #${num}` : ''}`);
    return first(c.db, 'SELECT id, upcoming_envelope_no, person_id FROM contributors WHERE id = ?', m.last_row_id);
  });

  // Save many plans at once (the "apply suggestions" button). Body: { changes: [{ id, upcoming_name?, upcoming_skip? }] }
  r.post('/api/contributors/next/bulk', 'finance', async c => {
    const changes = ((await c.body()).changes || []).filter(x => Number.isInteger(x?.id)).slice(0, 5000);
    if (!changes.length) return { ok: true, count: 0 };
    // People changes are checked one by one, like a single save.
    for (const x of changes.filter(x => x.upcoming_people)) {
      const row = await first(c.db, 'SELECT * FROM contributors WHERE id = ?', x.id);
      if (!row || !row.person_id) throw bad('One of those envelopes has no membership people.');
      const ok = await checkNextPeople(c.db, row, intOrNull(x.upcoming_person_id), intOrNull(x.upcoming_joint_person_id));
      x.upcoming_person_id = ok.up1; x.upcoming_joint_person_id = ok.up2;
    }
    const json = JSON.stringify(changes.map(x => ({ id: x.id, name: 'upcoming_name' in x ? blank(x.upcoming_name) : undefined, skip: 'upcoming_skip' in x ? (x.upcoming_skip ? 1 : 0) : undefined,
      people: x.upcoming_people ? 1 : undefined, p1: x.upcoming_people ? x.upcoming_person_id : undefined, p2: x.upcoming_people ? (x.upcoming_joint_person_id ?? 0) : undefined })));
    await batch(c.db, [
      stmt(c.db, `UPDATE contributors SET upcoming_name = (SELECT json_extract(j.value, '$.name') FROM json_each(?1) j WHERE json_extract(j.value, '$.id') = contributors.id)
        WHERE id IN (SELECT json_extract(value, '$.id') FROM json_each(?1) WHERE json_type(value, '$.name') IS NOT NULL)`, json),
      stmt(c.db, `UPDATE contributors SET upcoming_skip = (SELECT json_extract(j.value, '$.skip') FROM json_each(?1) j WHERE json_extract(j.value, '$.id') = contributors.id)
        WHERE id IN (SELECT json_extract(value, '$.id') FROM json_each(?1) WHERE json_type(value, '$.skip') IS NOT NULL)`, json),
      stmt(c.db, `UPDATE contributors SET upcoming_people = 1,
        upcoming_person_id = (SELECT json_extract(j.value, '$.p1') FROM json_each(?1) j WHERE json_extract(j.value, '$.id') = contributors.id),
        upcoming_joint_person_id = NULLIF((SELECT json_extract(j.value, '$.p2') FROM json_each(?1) j WHERE json_extract(j.value, '$.id') = contributors.id), 0)
        WHERE id IN (SELECT json_extract(value, '$.id') FROM json_each(?1) WHERE json_type(value, '$.people') IS NOT NULL)`, json),
      stmt(c.db, 'UPDATE contributors SET upcoming_envelope_no = NULL WHERE upcoming_skip = 1'),
    ]);
    await audit(c, 'envelope_plan_bulk', `${changes.length} envelopes`);
    return { ok: true, count: changes.length };
  });

  // The switch: next year's plan becomes current. Everyone's name and number as of today are kept as
  // "last year's", and gifts dated before the effective date keep using them (late envelopes, statements).
  r.post('/api/contributors/apply-upcoming', 'finance', async c => {
    const body = await c.body();
    const effective = dateOrNull(body.effective_date);
    if (!effective) throw bad('Choose the first offering date that uses the new numbers.');
    const dupes = await all(c.db, `SELECT upcoming_envelope_no AS n FROM contributors WHERE upcoming_envelope_no IS NOT NULL AND upcoming_skip = 0
      GROUP BY upcoming_envelope_no HAVING count(*) > 1`);
    if (dupes.length) throw bad(`Next year's numbers have duplicates: ${dupes.map(d => d.n).join(', ')}`);
    const clash = await all(c.db, `SELECT envelope_no AS n FROM contributors WHERE upcoming_envelope_no IS NULL AND upcoming_skip = 0 AND active = 1 AND envelope_no IN
      (SELECT upcoming_envelope_no FROM contributors WHERE upcoming_envelope_no IS NOT NULL AND upcoming_skip = 0)`);
    if (clash.length) throw bad(`These numbers would be used twice (a giver without a next-year number still holds them): ${clash.map(d => d.n).join(', ')}`);
    const twice = await all(c.db, `WITH after AS (
        SELECT id, CASE WHEN upcoming_people = 1 THEN upcoming_person_id ELSE person_id END AS pid FROM contributors WHERE active = 1 AND upcoming_skip = 0
        UNION ALL
        SELECT id, CASE WHEN upcoming_people = 1 THEN upcoming_joint_person_id ELSE joint_person_id END FROM contributors WHERE active = 1 AND upcoming_skip = 0)
      SELECT p.first_name || ' ' || p.last_name AS name FROM after JOIN people p ON p.id = after.pid GROUP BY after.pid HAVING count(DISTINCT after.id) > 1`);
    if (twice.length) throw bad(`These people would be on two envelopes next year: ${twice.map(t => t.name).join(', ')}. Take them off one in the plan.`);
    const counts = await first(c.db, `SELECT sum(upcoming_envelope_no IS NOT NULL AND upcoming_skip = 0) AS renumbered, sum(upcoming_skip) AS dropped,
      sum((upcoming_name IS NOT NULL OR upcoming_people = 1) AND upcoming_skip = 0) AS renamed FROM contributors`);
    await batch(c.db, [
      // Remember everyone's name and number as they stand now.
      stmt(c.db, `UPDATE contributors SET prior_envelope_no = envelope_no,
        prior_name = (SELECT display_name FROM contributor_view v WHERE v.id = contributors.id)`),
      // Givers who get no envelopes next year: release their number and set them inactive (their history stays).
      stmt(c.db, `UPDATE contributors SET envelope_no = NULL, active = 0, upcoming_envelope_no = NULL, upcoming_name = NULL, upcoming_skip = 0
        WHERE upcoming_skip = 1`),
      // Inactive envelopes without a plan for next year give their number back (history stays).
      stmt(c.db, 'UPDATE contributors SET envelope_no = NULL WHERE active = 0 AND upcoming_envelope_no IS NULL'),
      // New numbers (two steps so swapping numbers never collides).
      stmt(c.db, 'UPDATE contributors SET envelope_no = NULL WHERE upcoming_envelope_no IS NOT NULL'),
      stmt(c.db, 'UPDATE contributors SET envelope_no = upcoming_envelope_no, upcoming_envelope_no = NULL WHERE upcoming_envelope_no IS NOT NULL'),
      // New people on an envelope (a survivor alone, a couple split apart). The old label name no longer fits, so it's cleared.
      stmt(c.db, `UPDATE contributors SET person_id = upcoming_person_id, joint_person_id = upcoming_joint_person_id, custom_name = NULL
        WHERE upcoming_people = 1 AND upcoming_skip = 0`),
      stmt(c.db, 'UPDATE contributors SET upcoming_people = 0, upcoming_person_id = NULL, upcoming_joint_person_id = NULL'),
      // New label names become the name on the envelope and next year's statements.
      stmt(c.db, 'UPDATE contributors SET custom_name = upcoming_name, upcoming_name = NULL WHERE upcoming_name IS NOT NULL'),
      stmt(c.db, `INSERT INTO settings (key, value) VALUES ('numbers_switched_on', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`, effective),
    ]);
    await audit(c, 'envelope_apply_upcoming', `effective ${effective}: ${counts.renumbered} renumbered, ${counts.dropped} dropped, ${counts.renamed} renamed`);
    return { ok: true, count: counts.renumbered || 0, dropped: counts.dropped || 0, renamed: counts.renamed || 0, effective_date: effective };
  });

  // ---------------- Batches ----------------
  r.get('/api/batches', 'counter', async c => {
    const status = isFinance(c) ? blank(c.query.get('status')) : 'open';
    const year = intOrNull(c.query.get('year'));
    const where = [];
    const params = [];
    if (status) { where.push('b.status = ?'); params.push(status); }
    if (year) { where.push('b.batch_date BETWEEN ? AND ?'); params.push(...yearBounds(year)); }
    return all(c.db, `
      SELECT b.id, b.batch_date, b.description, b.status, b.posted_at, b.deposit_date, b.counted_cash_cents, b.counted_checks_cents,
        COALESCE(SUM(o.amount_cents),0) AS total_cents, count(o.id) AS line_count
      FROM batches b LEFT JOIN offerings o ON o.batch_id = b.id
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      GROUP BY b.id ORDER BY b.status = 'open' DESC, b.batch_date DESC, b.id DESC LIMIT 500`, ...params);
  });

  r.post('/api/batches', 'counter', async c => {
    const body = await c.body();
    const date = dateOrNull(body.batch_date);
    if (!date) throw bad('Choose the date for this offering.');
    const m = await run(c.db, 'INSERT INTO batches (batch_date, description, created_by) VALUES (?,?,?)', date, blank(body.description), c.user.id);
    await audit(c, 'batch_create', `${m.last_row_id} ${date}`);
    return first(c.db, 'SELECT * FROM batches WHERE id = ?', m.last_row_id);
  });

  r.get('/api/batches/:id', 'counter', async c => {
    const b = await loadBatch(c, c.params.id);
    const lines = await batchLines(c.db, b.id);
    return { ...b, lines, summary: summarize(lines) };
  });

  r.put('/api/batches/:id', 'counter', async c => {
    const b = await loadBatch(c, c.params.id);
    if (b.status !== 'open') throw bad('This batch is posted. Reopen it first to make changes.');
    const body = await c.body();
    const date = 'batch_date' in body ? dateOrNull(body.batch_date) : b.batch_date;
    if (!date) throw bad('The batch needs a date.');
    const num = v => (v === null || v === '' || v === undefined ? null : Math.round(Number(v)));
    await run(c.db, 'UPDATE batches SET batch_date=?, description=?, counted_cash_cents=?, counted_checks_cents=? WHERE id=?',
      date, 'description' in body ? blank(body.description) : b.description,
      'counted_cash_cents' in body ? num(body.counted_cash_cents) : b.counted_cash_cents,
      'counted_checks_cents' in body ? num(body.counted_checks_cents) : b.counted_checks_cents, b.id);
    return first(c.db, 'SELECT * FROM batches WHERE id = ?', b.id);
  });

  r.delete('/api/batches/:id', 'finance', async c => {
    const b = await loadBatch(c, c.params.id);
    if (b.status !== 'open') throw bad('Posted batches cannot be deleted. Reopen it first.');
    await run(c.db, 'DELETE FROM batches WHERE id = ?', b.id);
    await audit(c, 'batch_delete', `${b.id} ${b.batch_date}`);
    return { ok: true };
  });

  r.post('/api/batches/:id/lines', 'counter', async c => {
    const b = await loadBatch(c, c.params.id);
    const body = await c.body();
    const clientId = blank(body.client_id);
    if (clientId) {
      const existing = await first(c.db, 'SELECT id FROM offerings WHERE client_id = ?', clientId);
      if (existing) return { id: existing.id, duplicate: true };
    }
    if (b.status !== 'open') throw bad('This batch has been posted, so lines cannot be added.');
    const l = await resolveLine(c.db, body, b.batch_date);
    try {
      const m = await run(c.db, `INSERT INTO offerings (batch_id, contributor_id, fund_id, amount_cents, check_no, memo, client_id, entered_by)
        VALUES (?,?,?,?,?,?,?,?)`, b.id, l.contributor_id, l.fund_id, l.amount_cents, l.check_no, l.memo, clientId, c.user.id);
      return new Response(JSON.stringify({ id: m.last_row_id }), { status: 201, headers: { 'Content-Type': 'application/json' } });
    } catch (e) {
      if (clientId && isUnique(e)) {
        const existing = await first(c.db, 'SELECT id FROM offerings WHERE client_id = ?', clientId);
        return { id: existing?.id, duplicate: true };
      }
      throw e;
    }
  });

  r.put('/api/batches/:id/lines/:lineId', 'counter', async c => {
    const b = await loadBatch(c, c.params.id);
    if (b.status !== 'open') throw bad('This batch is posted. Reopen it first to make changes.');
    const l = await resolveLine(c.db, await c.body(), b.batch_date);
    const m = await run(c.db, `UPDATE offerings SET contributor_id=?, fund_id=?, amount_cents=?, check_no=?, memo=? WHERE id=? AND batch_id=?`,
      l.contributor_id, l.fund_id, l.amount_cents, l.check_no, l.memo, c.params.lineId, b.id);
    if (!m.changes) throw notFound('Line');
    return { ok: true };
  });

  r.delete('/api/batches/:id/lines/:lineId', 'counter', async c => {
    const b = await loadBatch(c, c.params.id);
    if (b.status !== 'open') throw bad('This batch is posted. Reopen it first to make changes.');
    await run(c.db, 'DELETE FROM offerings WHERE id = ? AND batch_id = ?', c.params.lineId, b.id);
    return { ok: true };
  });

  r.post('/api/batches/:id/post', 'finance', async c => {
    const b = await loadBatch(c, c.params.id);
    if (b.status !== 'open') throw bad('This batch is already posted.');
    const lines = await batchLines(c.db, b.id);
    if (!lines.length) throw bad('This batch has no offerings to post.');
    const body = await c.body();
    const eventId = intOrNull(body.attendance_event_id);
    const statements = [
      stmt(c.db, `UPDATE batches SET status='posted', posted_by=?, posted_at=strftime('%Y-%m-%dT%H:%M:%SZ','now'), deposit_date=? WHERE id=? AND status='open'`,
        c.user.id, dateOrNull(body.deposit_date), b.id),
    ];
    // Optional: everyone who gave is marked present at an event on the batch date.
    if (eventId) {
      statements.push(
        stmt(c.db, 'INSERT INTO attendance_sessions (event_id, session_date) VALUES (?,?) ON CONFLICT (event_id, session_date) DO NOTHING', eventId, b.batch_date),
        stmt(c.db, `INSERT INTO attendance_records (session_id, person_id)
          SELECT (SELECT id FROM attendance_sessions WHERE event_id = ?1 AND session_date = ?2), pid FROM (
            SELECT ct.person_id AS pid FROM offerings o JOIN contributors ct ON ct.id = o.contributor_id WHERE o.batch_id = ?3
            UNION SELECT ct.joint_person_id FROM offerings o JOIN contributors ct ON ct.id = o.contributor_id WHERE o.batch_id = ?3
          ) WHERE pid IS NOT NULL ON CONFLICT DO NOTHING`, eventId, b.batch_date, b.id),
      );
    }
    const results = await batch(c.db, statements);
    const s = summarize(lines);
    await audit(c, 'batch_post', `${b.id} ${b.batch_date} $${(s.total_cents / 100).toFixed(2)}`);
    return { ok: true, attendance_marked: eventId ? results[2].meta.changes : 0 };
  });

  r.post('/api/batches/:id/reopen', 'finance', async c => {
    const b = await loadBatch(c, c.params.id);
    if (b.status !== 'posted') throw bad('This batch is not posted.');
    await run(c.db, `UPDATE batches SET status='open', posted_by=NULL, posted_at=NULL WHERE id=?`, b.id);
    await audit(c, 'batch_reopen', `${b.id} ${b.batch_date}`);
    return { ok: true };
  });
}
