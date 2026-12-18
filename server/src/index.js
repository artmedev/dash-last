import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import express from 'express';
import cookieParser from 'cookie-parser';
import { q, migrate } from './db.js';
import { currentPeriod, RECURRENCES, isDate } from './periods.js';
import { publicCatalog, findAutomation, renderPrompt } from './automations.js';
import {
  loginWithGoogle, loginDev, logout, requireUser, optionalUser, requireAgent, devAuthEnabled, sha256,
  sessionUserId, setSession, isSuperadmin,
} from './auth.js';

const app = express();
app.use(express.json({ limit: '256kb' }));
app.use(cookieParser());

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const todayOf = (req) => {
  const t = req.query.today || req.body?.today;
  return isDate(t) ? t : new Date().toISOString().slice(0, 10);
};
const AGENT_ONLINE_MS = 60_000;
// The agent kills `claude auth login` after 10 minutes; a flow older than this was lost (agent stopped)
const CLAUDE_LOGIN_MAX_MS = 11 * 60_000;
const CLAUDE_LOGIN_ERRORS = ['timeout', 'failed', 'cancelled', 'interrupted', 'cannot_start'];
const claudeLoginStale = (u) =>
  ['requested', 'running'].includes(u.claude_login_state) &&
  (!u.claude_login_at || Date.now() - new Date(u.claude_login_at) > CLAUDE_LOGIN_MAX_MS);

/** Error response: `code` is stable and translated by the client, `error` is English fallback text. */
const fail = (res, status, code, error, extra = {}) => res.status(status).json({ code, error, ...extra });

// ---------- auth ----------
app.get('/api/config', (req, res) =>
  res.json({ googleClientId: process.env.GOOGLE_CLIENT_ID || null, devAuth: devAuthEnabled() }),
);
app.post('/api/auth/google', wrap(loginWithGoogle));
app.post('/api/auth/dev', wrap(loginDev));
app.post('/api/auth/logout', logout);

// Traefik forwardAuth for the owner's private sites, Tools and Jobs: only superadmins pass (see isSuperadmin).
// A guest is sent to the Dash login page and comes back to the page they asked for.
const DASH_URL = () => process.env.DASH_URL || 'https://dash.artme.dev';
// Short device label for auth logs (no cookie values, no email)
const authUa = (req) => (/Mobile|Android/i.test(req.get('user-agent') || '') ? 'mobile' : 'desktop');
app.get('/api/auth/check', wrap(async (req, res) => {
  // Always https: Cloudflare reaches Traefik over http
  const asked = `https://${req.get('x-forwarded-host') || ''}${req.get('x-forwarded-uri') || '/'}`;
  const uid = sessionUserId(req);
  console.log(`auth/check ${uid ? 'session' : 'no-session'} cookie:${req.cookies?.dash_session ? 'yes' : 'no'} ${authUa(req)}`);
  if (!uid) return res.redirect(302, `${DASH_URL()}/?next=${encodeURIComponent(asked)}`);
  const { rows } = await q('SELECT email FROM users WHERE id = $1', [uid]);
  if (!rows[0] || !isSuperadmin(rows[0].email)) return res.status(403).send('Forbidden');
  res.status(204).end();
}));
// Re-issues the session cookie (for COOKIE_DOMAIN) before Dash sends the user back to `next`
app.post('/api/auth/refresh', requireUser, (req, res) => {
  console.log(`auth/refresh uid:${req.userId} ${authUa(req)}`);
  setSession(res, { id: req.userId });
  res.json({ ok: true });
});

const api = express.Router();
api.use(requireUser);

// Current user or null: a guest gets 200 instead of 401 to keep the browser console clean
app.get('/api/me', optionalUser, wrap(async (req, res) => {
  if (!req.userId) return res.json(null);
  const { rows } = await q(
    `SELECT id, email, name, picture, lang, agent_token_hash IS NOT NULL AS has_agent_token, agent_last_seen,
            claude_logged_in, claude_login_expires_at, claude_auth_checked_at,
            claude_login_state, claude_login_url, claude_login_error, claude_login_at
     FROM users WHERE id = $1`,
    [req.userId],
  );
  if (!rows[0]) return res.json(null);
  const u = rows[0];
  u.agent_online = !!u.agent_last_seen && Date.now() - new Date(u.agent_last_seen) < AGENT_ONLINE_MS;
  u.is_superadmin = isSuperadmin(u.email);
  // Sign-in flow started from Dash (the code typed by the user is never sent back)
  const stale = claudeLoginStale(u);
  u.claude_login = u.claude_login_state
    ? {
      state: stale ? 'failed' : u.claude_login_state,
      url: stale ? null : u.claude_login_url,
      error: stale ? 'timeout' : u.claude_login_error,
    }
    : null;
  for (const k of ['claude_login_state', 'claude_login_url', 'claude_login_error', 'claude_login_at']) delete u[k];
  res.json(u);
}));

const LANGS = ['en', 'ru'];

api.patch('/me', wrap(async (req, res) => {
  const { lang } = req.body || {};
  if (!LANGS.includes(lang)) return fail(res, 400, 'bad_lang', 'Unsupported language');
  await q(`UPDATE users SET lang = $1 WHERE id = $2`, [lang, req.userId]);
  res.json({ ok: true });
}));

api.post('/me/agent-token', wrap(async (req, res) => {
  const token = crypto.randomBytes(24).toString('base64url');
  await q(`UPDATE users SET agent_token_hash = $1 WHERE id = $2`, [sha256(token), req.userId]);
  res.json({ token });
}));

// ---------- Claude sign-in on the user's computer (performed by the agent) ----------
// Asks the agent to run `claude auth login`; one sign-in at a time
api.post('/me/claude-login', wrap(async (req, res) => {
  const { rows } = await q(`SELECT claude_login_state, claude_login_at FROM users WHERE id = $1`, [req.userId]);
  const u = rows[0];
  if (['requested', 'running'].includes(u?.claude_login_state) && !claudeLoginStale(u)) return res.json({ ok: true });
  await q(
    `UPDATE users SET claude_login_state = 'requested', claude_login_url = NULL, claude_login_code = NULL,
            claude_login_error = NULL, claude_login_at = now() WHERE id = $1`,
    [req.userId],
  );
  res.json({ ok: true });
}));

// The code Claude's sign-in page shows; the agent passes it to the CLI and it is cleared then
api.post('/me/claude-login/code', wrap(async (req, res) => {
  const code = String(req.body?.code ?? '').trim().slice(0, 1000);
  if (!code) return fail(res, 400, 'empty_code', 'Code is empty');
  const { rowCount } = await q(
    `UPDATE users SET claude_login_code = $2 WHERE id = $1 AND claude_login_state = 'running'`,
    [req.userId, code],
  );
  if (!rowCount) return fail(res, 409, 'claude_login_inactive', 'Sign-in is not in progress');
  res.json({ ok: true });
}));

api.post('/me/claude-login/cancel', wrap(async (req, res) => {
  await q(
    `UPDATE users SET claude_login_state = 'cancelled', claude_login_url = NULL, claude_login_code = NULL,
            claude_login_error = 'cancelled'
     WHERE id = $1 AND claude_login_state IN ('requested', 'running')`,
    [req.userId],
  );
  res.json({ ok: true });
}));

// ---------- store ----------
api.get('/automations', (req, res) => res.json(publicCatalog()));

// ---------- tasks ----------
async function loadTask(req, res) {
  const { rows } = await q(`SELECT * FROM tasks WHERE id = $1 AND user_id = $2`, [req.params.id, req.userId]);
  if (!rows[0]) fail(res, 404, 'not_found', 'Not found');
  return rows[0];
}

function validateTask(body, partial = false) {
  const out = {};
  if (!partial || body.title !== undefined) {
    if (!body.title || !String(body.title).trim()) return { code: 'title_required', error: 'Title is required' };
    out.title = String(body.title).trim().slice(0, 300);
  }
  if (!partial || body.start_date !== undefined) {
    if (!isDate(body.start_date)) return { code: 'date_required', error: 'Date is required' };
    out.start_date = body.start_date;
  }
  if (!partial || body.recurrence !== undefined) {
    if (!RECURRENCES.includes(body.recurrence)) return { code: 'bad_recurrence', error: 'Unknown recurrence' };
    out.recurrence = body.recurrence;
  }
  if (body.config !== undefined) {
    if (typeof body.config !== 'object' || Array.isArray(body.config))
      return { code: 'bad_config', error: 'config must be an object' };
    out.config = body.config;
  }
  return { value: out };
}

api.get('/tasks', wrap(async (req, res) => {
  const today = todayOf(req);
  const { rows: tasks } = await q(
    `SELECT t.*,
       (SELECT row_to_json(r) FROM (
          SELECT id, status, message, error_code, awaiting_user, created_at, updated_at FROM runs
          WHERE task_id = t.id ORDER BY id DESC LIMIT 1) r) AS last_run
     FROM tasks t WHERE user_id = $1 ORDER BY t.id`,
    [req.userId],
  );
  const { rows: comps } = await q(
    `SELECT c.task_id, c.period_key, c.completed_at FROM completions c
     JOIN tasks t ON t.id = c.task_id WHERE t.user_id = $1`,
    [req.userId],
  );
  const done = new Map(comps.map((c) => [`${c.task_id}|${c.period_key}`, c.completed_at]));
  const result = tasks.map((t) => {
    const period = currentPeriod(t.recurrence, t.start_date, today);
    const completedAt = done.get(`${t.id}|${period.key}`) || null;
    return { ...t, period, done: !!completedAt, completed_at: completedAt };
  });
  result.sort((a, b) => a.done - b.done || a.period.due.localeCompare(b.period.due));
  res.json(result);
}));

api.post('/tasks', wrap(async (req, res) => {
  const { code, error, value } = validateTask(req.body);
  if (code) return fail(res, 400, code, error);
  let slug = null;
  if (req.body.automation_slug) {
    const a = findAutomation(req.body.automation_slug);
    if (!a) return fail(res, 400, 'automation_not_found', 'Automation not found');
    for (const f of a.fields) {
      if (f.required && !String(value.config?.[f.key] ?? '').trim())
        return fail(res, 400, 'field_required', `Field "${f.key}" is required`, { field: f.key });
    }
    slug = a.slug;
  }
  const { rows } = await q(
    `INSERT INTO tasks (user_id, title, start_date, recurrence, automation_slug, config)
     VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
    [req.userId, value.title, value.start_date, value.recurrence, slug, value.config || {}],
  );
  res.status(201).json(rows[0]);
}));

api.patch('/tasks/:id', wrap(async (req, res) => {
  const task = await loadTask(req, res);
  if (!task) return;
  const { code, error, value } = validateTask(req.body, true);
  if (code) return fail(res, 400, code, error);
  const t = { ...task, ...value };
  const { rows } = await q(
    `UPDATE tasks SET title=$1, start_date=$2, recurrence=$3, config=$4 WHERE id=$5 RETURNING *`,
    [t.title, t.start_date, t.recurrence, t.config, t.id],
  );
  res.json(rows[0]);
}));

api.delete('/tasks/:id', wrap(async (req, res) => {
  const task = await loadTask(req, res);
  if (!task) return;
  await q(`DELETE FROM tasks WHERE id = $1`, [task.id]);
  res.json({ ok: true });
}));

api.post('/tasks/:id/complete', wrap(async (req, res) => {
  const task = await loadTask(req, res);
  if (!task) return;
  const period = currentPeriod(task.recurrence, task.start_date, todayOf(req));
  if (req.body?.done === false) {
    await q(`DELETE FROM completions WHERE task_id = $1 AND period_key = $2`, [task.id, period.key]);
  } else {
    await q(
      `INSERT INTO completions (task_id, period_key) VALUES ($1,$2) ON CONFLICT DO NOTHING`,
      [task.id, period.key],
    );
  }
  res.json({ ok: true });
}));

// ---------- todos (one-off tasks) ----------
function validateTodo(body, partial = false) {
  const out = {};
  if (!partial || body.title !== undefined) {
    if (!body.title || !String(body.title).trim()) return { code: 'title_required', error: 'Title is required' };
    out.title = String(body.title).trim().slice(0, 500);
  }
  if (body.note !== undefined) out.note = String(body.note ?? '').trim().slice(0, 5000);
  if (body.due_date !== undefined) {
    if (body.due_date !== null && body.due_date !== '' && !isDate(body.due_date))
      return { code: 'bad_date', error: 'Bad date' };
    out.due_date = body.due_date || null;
  }
  if (body.done !== undefined) out.done = !!body.done;
  if (body.goal_id !== undefined) {
    if (body.goal_id !== null && body.goal_id !== '' && !Number.isInteger(Number(body.goal_id)))
      return { code: 'goal_not_found', error: 'Goal not found' };
    out.goal_id = body.goal_id === null || body.goal_id === '' ? null : Number(body.goal_id);
  }
  return { value: out };
}

/** A goal_id from the client must point to one of the user's own goals. */
async function goalIsOwn(goalId, userId) {
  if (goalId == null) return true;
  const { rows } = await q(`SELECT 1 FROM goals WHERE id = $1 AND user_id = $2`, [goalId, userId]);
  return !!rows[0];
}

api.get('/todos', wrap(async (req, res) => {
  const { rows } = await q(
    `SELECT * FROM todos WHERE user_id = $1 ORDER BY (done_at IS NOT NULL), due_date NULLS LAST, id`,
    [req.userId],
  );
  res.json(rows);
}));

api.post('/todos', wrap(async (req, res) => {
  const { code, error, value } = validateTodo(req.body);
  if (code) return fail(res, 400, code, error);
  if (!(await goalIsOwn(value.goal_id, req.userId))) return fail(res, 400, 'goal_not_found', 'Goal not found');
  const { rows } = await q(
    `INSERT INTO todos (user_id, title, note, due_date, goal_id) VALUES ($1,$2,$3,$4,$5) RETURNING *`,
    [req.userId, value.title, value.note ?? '', value.due_date ?? null, value.goal_id ?? null],
  );
  res.status(201).json(rows[0]);
}));

api.patch('/todos/:id', wrap(async (req, res) => {
  const { code, error, value } = validateTodo(req.body, true);
  if (code) return fail(res, 400, code, error);
  if (!(await goalIsOwn(value.goal_id, req.userId))) return fail(res, 400, 'goal_not_found', 'Goal not found');
  const { rows } = await q(
    `UPDATE todos SET
       title = COALESCE($3, title),
       note = COALESCE($4, note),
       due_date = CASE WHEN $5::boolean THEN $6::date ELSE due_date END,
       done_at = CASE WHEN $7::boolean IS NULL THEN done_at WHEN $7::boolean THEN COALESCE(done_at, now()) ELSE NULL END,
       goal_id = CASE WHEN $8::boolean THEN $9::int ELSE goal_id END
     WHERE id = $1 AND user_id = $2 RETURNING *`,
    [req.params.id, req.userId, value.title ?? null, value.note ?? null,
      'due_date' in value, value.due_date ?? null, value.done ?? null,
      'goal_id' in value, value.goal_id ?? null],
  );
  if (!rows[0]) return fail(res, 404, 'not_found', 'Not found');
  res.json(rows[0]);
}));

api.delete('/todos/:id', wrap(async (req, res) => {
  const { rowCount } = await q(`DELETE FROM todos WHERE id = $1 AND user_id = $2`, [req.params.id, req.userId]);
  if (!rowCount) return fail(res, 404, 'not_found', 'Not found');
  res.json({ ok: true });
}));

// ---------- goals ----------
const goalTitle = (body) => String(body?.title ?? '').trim().slice(0, 300);

api.get('/goals', wrap(async (req, res) => {
  const { rows } = await q(
    `SELECT g.*,
       (SELECT count(*)::int FROM todos t WHERE t.goal_id = g.id) AS total,
       (SELECT count(*)::int FROM todos t WHERE t.goal_id = g.id AND t.done_at IS NOT NULL) AS done
     FROM goals g WHERE g.user_id = $1 ORDER BY g.id`,
    [req.userId],
  );
  res.json(rows);
}));

api.post('/goals', wrap(async (req, res) => {
  const title = goalTitle(req.body);
  if (!title) return fail(res, 400, 'title_required', 'Title is required');
  const { rows } = await q(`INSERT INTO goals (user_id, title) VALUES ($1,$2) RETURNING *`, [req.userId, title]);
  res.status(201).json({ ...rows[0], total: 0, done: 0 });
}));

api.patch('/goals/:id', wrap(async (req, res) => {
  const title = goalTitle(req.body);
  if (!title) return fail(res, 400, 'title_required', 'Title is required');
  const { rows } = await q(
    `UPDATE goals SET title = $3 WHERE id = $1 AND user_id = $2 RETURNING *`,
    [req.params.id, req.userId, title],
  );
  if (!rows[0]) return fail(res, 404, 'not_found', 'Not found');
  res.json(rows[0]);
}));

// The goal's tasks stay and return to the plain task list (ON DELETE SET NULL)
api.delete('/goals/:id', wrap(async (req, res) => {
  const { rowCount } = await q(`DELETE FROM goals WHERE id = $1 AND user_id = $2`, [req.params.id, req.userId]);
  if (!rowCount) return fail(res, 404, 'not_found', 'Not found');
  res.json({ ok: true });
}));

// ---------- runs ----------
api.post('/tasks/:id/runs', wrap(async (req, res) => {
  const task = await loadTask(req, res);
  if (!task) return;
  const a = findAutomation(task.automation_slug);
  if (!a) return fail(res, 400, 'not_automated', 'This task has no automation');
  const active = await q(
    `SELECT id FROM runs WHERE task_id = $1 AND status IN ('pending','claimed','running')`,
    [task.id],
  );
  if (active.rows[0]) return fail(res, 409, 'run_active', 'Automation is already running');
  const period = currentPeriod(task.recurrence, task.start_date, todayOf(req));
  const params = {
    ...task.config,
    task_title: task.title,
    period_key: period.key,
    due_date: period.due,
    ...(a.runParams ? a.runParams(period) : {}),
  };
  const { rows } = await q(
    `INSERT INTO runs (task_id, user_id, params) VALUES ($1,$2,$3) RETURNING *`,
    [task.id, req.userId, params],
  );
  res.status(201).json(rows[0]);
}));

const ACTIVE_RUN = `('pending','claimed','running')`;

// Run chat for the user: run state + messages after a given id (incremental polling)
api.get('/runs/:id', wrap(async (req, res) => {
  const { rows } = await q(
    `SELECT r.id, r.status, r.message, r.error_code, r.awaiting_user, r.created_at, r.params->>'task_title' AS task_title,
            u.agent_last_seen
     FROM runs r JOIN users u ON u.id = r.user_id
     WHERE r.id = $1 AND r.user_id = $2`,
    [req.params.id, req.userId],
  );
  const run = rows[0];
  if (!run) return fail(res, 404, 'not_found', 'Not found');
  run.agent_online = !!run.agent_last_seen && Date.now() - new Date(run.agent_last_seen) < AGENT_ONLINE_MS;
  delete run.agent_last_seen;
  const after = Number(req.query.after) || 0;
  const { rows: messages } = await q(
    `SELECT id, role, text, created_at FROM run_messages WHERE run_id = $1 AND id > $2 ORDER BY id`,
    [run.id, after],
  );
  res.json({ run, messages });
}));

api.post('/runs/:id/messages', wrap(async (req, res) => {
  const text = String(req.body?.text ?? '').trim().slice(0, 8000);
  if (!text) return fail(res, 400, 'empty_message', 'Message is empty');
  const { rows } = await q(
    `UPDATE runs SET awaiting_user = false, updated_at = now()
     WHERE id = $1 AND user_id = $2 AND status IN ${ACTIVE_RUN} RETURNING id`,
    [req.params.id, req.userId],
  );
  if (!rows[0]) return fail(res, 409, 'run_finished', 'The run has already finished');
  const { rows: msg } = await q(
    `INSERT INTO run_messages (run_id, role, text) VALUES ($1, 'user', $2) RETURNING id, role, text, created_at`,
    [rows[0].id, text],
  );
  res.status(201).json(msg[0]);
}));

api.post('/runs/:id/cancel', wrap(async (req, res) => {
  const { rows } = await q(
    `UPDATE runs SET status='cancelled', awaiting_user=false, updated_at=now()
     WHERE id=$1 AND user_id=$2 AND status IN ${ACTIVE_RUN} RETURNING id`,
    [req.params.id, req.userId],
  );
  if (!rows[0]) return fail(res, 404, 'not_found', 'Not found');
  res.json({ ok: true });
}));

// ---------- agent (runs on the user's own computer) ----------
const agent = express.Router();
agent.use(wrap(requireAgent));

agent.post('/claim', wrap(async (req, res) => {
  const { rows } = await q(
    `UPDATE runs SET status='claimed', updated_at=now()
     WHERE id = (SELECT id FROM runs WHERE user_id = $1 AND status='pending'
                 ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED)
     RETURNING runs.*, (SELECT automation_slug FROM tasks WHERE id = runs.task_id) AS slug,
               (SELECT lang FROM users WHERE id = runs.user_id) AS lang`,
    [req.userId],
  );
  // Cheap check piggybacked on the poll: the user asked to sign in to Claude
  const { rows: login } = await q(
    `SELECT claude_login_state = 'requested' AND claude_login_at > now() - interval '11 minutes' AS requested
     FROM users WHERE id = $1`,
    [req.userId],
  );
  const claudeLogin = !!login[0]?.requested;
  const run = rows[0];
  if (!run) return res.json({ run: null, claude_login: claudeLogin });
  const prompt = renderPrompt(run.slug, { ...run.params, run_id: run.id }, run.lang);
  res.json({ run, prompt, lang: run.lang, claude_login: claudeLogin });
}));

// Runs already claimed but still active: a restarted agent resumes them
agent.post('/resume', wrap(async (req, res) => {
  const { rows } = await q(
    `SELECT r.*, t.automation_slug AS slug, u.lang
     FROM runs r JOIN tasks t ON t.id = r.task_id JOIN users u ON u.id = r.user_id
     WHERE r.user_id = $1 AND r.status IN ('claimed','running') ORDER BY r.id`,
    [req.userId],
  );
  res.json({
    runs: rows.map((run) => ({
      run, lang: run.lang, prompt: renderPrompt(run.slug, { ...run.params, run_id: run.id }, run.lang),
    })),
  });
}));

agent.post('/runs/:id/session', wrap(async (req, res) => {
  const sessionId = String(req.body?.session_id || '').slice(0, 200);
  if (!sessionId) return fail(res, 400, 'bad_session', 'session_id required');
  await q(`UPDATE runs SET claude_session = $1 WHERE id = $2 AND user_id = $3`, [sessionId, req.params.id, req.userId]);
  res.json({ ok: true });
}));

const RUN_STATUSES = ['running', 'succeeded', 'failed'];
const RUN_ERROR_CODES = ['claude_signed_out'];
agent.post('/runs/:id/status', wrap(async (req, res) => {
  const { status, message, code } = req.body || {};
  if (!RUN_STATUSES.includes(status)) return fail(res, 400, 'bad_status', 'Bad status');
  const { rows } = await q(
    `UPDATE runs SET status=$1, message=COALESCE($2, message), updated_at=now(),
            awaiting_user = CASE WHEN $1 = 'running' THEN awaiting_user ELSE false END,
            error_code = COALESCE($5, error_code)
     WHERE id=$3 AND user_id=$4 AND status IN ('claimed','running') RETURNING *`,
    [status, message ? String(message).slice(0, 4000) : null, req.params.id, req.userId,
      RUN_ERROR_CODES.includes(code) ? code : null],
  );
  const run = rows[0];
  if (!run) return fail(res, 404, 'run_not_found', 'Run not found or already finished');
  if (status === 'succeeded') {
    await q(
      `INSERT INTO completions (task_id, period_key) VALUES ($1,$2) ON CONFLICT DO NOTHING`,
      [run.task_id, run.params.period_key],
    );
  }
  res.json({ ok: true });
}));

const AGENT_ROLES = ['assistant', 'activity', 'system'];

// Claude's output for the run chat; awaiting_user=true when Claude finished its turn
agent.post('/runs/:id/messages', wrap(async (req, res) => {
  const items = Array.isArray(req.body?.items) ? req.body.items : [];
  const { rows } = await q(`SELECT id FROM runs WHERE id = $1 AND user_id = $2`, [req.params.id, req.userId]);
  if (!rows[0]) return fail(res, 404, 'run_not_found', 'Run not found');
  for (const it of items) {
    if (!AGENT_ROLES.includes(it?.role) || !String(it.text ?? '').trim()) continue;
    await q(`INSERT INTO run_messages (run_id, role, text) VALUES ($1, $2, $3)`, [
      rows[0].id, it.role, String(it.text).slice(0, 20000),
    ]);
  }
  if (typeof req.body?.awaiting_user === 'boolean') {
    await q(
      `UPDATE runs SET awaiting_user = $1, updated_at = now() WHERE id = $2 AND status IN ${ACTIVE_RUN}`,
      [req.body.awaiting_user, rows[0].id],
    );
  }
  res.json({ ok: true });
}));

// User replies not yet passed to Claude (marked delivered on read) + current run status
agent.post('/runs/:id/inbox', wrap(async (req, res) => {
  const { rows } = await q(`SELECT id, status FROM runs WHERE id = $1 AND user_id = $2`, [req.params.id, req.userId]);
  if (!rows[0]) return fail(res, 404, 'run_not_found', 'Run not found');
  const { rows: messages } = await q(
    `UPDATE run_messages SET delivered = true
     WHERE id IN (SELECT id FROM run_messages WHERE run_id = $1 AND role = 'user' AND NOT delivered ORDER BY id)
     RETURNING id, text`,
    [rows[0].id],
  );
  messages.sort((a, b) => a.id - b.id);
  res.json({ status: rows[0].status, messages });
}));

// ---------- Claude sign-in state from the agent (only signed in / until when; never a token) ----------
async function saveClaudeAuth(userId, body) {
  if (typeof body?.loggedIn !== 'boolean') return;
  const exp = body.loggedIn && body.loginExpiresAt && !Number.isNaN(Date.parse(body.loginExpiresAt))
    ? new Date(body.loginExpiresAt).toISOString() : null;
  await q(
    `UPDATE users SET claude_logged_in = $2, claude_login_expires_at = $3, claude_auth_checked_at = now() WHERE id = $1`,
    [userId, body.loggedIn, exp],
  );
}

agent.post('/claude-auth', wrap(async (req, res) => {
  if (typeof req.body?.loggedIn !== 'boolean') return fail(res, 400, 'bad_auth', 'loggedIn required');
  await saveClaudeAuth(req.userId, req.body);
  res.json({ ok: true });
}));

// The agent takes a requested sign-in; 409 when there is none (or it was cancelled)
agent.post('/claude-login/start', wrap(async (req, res) => {
  const { rowCount } = await q(
    `UPDATE users SET claude_login_state = 'running', claude_login_at = now()
     WHERE id = $1 AND claude_login_state = 'requested'`,
    [req.userId],
  );
  if (!rowCount) return fail(res, 409, 'claude_login_inactive', 'No sign-in requested');
  res.json({ ok: true });
}));

// While the CLI runs: the agent sends the sign-in link once it has it and gets the user's code
// (handed over once, then cleared) and the state (anything but 'running' means stop)
agent.post('/claude-login/poll', wrap(async (req, res) => {
  const url = String(req.body?.url ?? '');
  const { rows } = await q(
    `WITH old AS (SELECT claude_login_code AS code FROM users WHERE id = $1 FOR UPDATE)
     UPDATE users SET claude_login_code = NULL,
            claude_login_url = CASE WHEN claude_login_state = 'running' AND $2 <> '' THEN $2 ELSE claude_login_url END
     FROM old WHERE id = $1 RETURNING claude_login_state AS state, old.code`,
    [req.userId, /^https:\/\/\S+$/.test(url) ? url.slice(0, 2000) : ''],
  );
  const r = rows[0] || {};
  res.json({ state: r.state || null, code: r.state === 'running' ? r.code || null : null });
}));

// The CLI exited: the result, and the sign-in state read again with `claude auth status`
agent.post('/claude-login/finish', wrap(async (req, res) => {
  const ok = req.body?.ok === true;
  const error = ok ? null : (CLAUDE_LOGIN_ERRORS.includes(req.body?.error) ? req.body.error : 'failed');
  await q(
    `UPDATE users SET claude_login_state = $2, claude_login_error = $3, claude_login_url = NULL, claude_login_code = NULL
     WHERE id = $1 AND claude_login_state = 'running'`,
    [req.userId, ok ? 'succeeded' : 'failed', error],
  );
  await saveClaudeAuth(req.userId, req.body?.auth);
  res.json({ ok: true });
}));

// The agent router is mounted before /api, otherwise cookie auth would intercept it
app.use('/api/agent', agent);
app.use('/api', api);

// ---------- built client (production) ----------
const dist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../client/dist');
if (fs.existsSync(dist)) {
  app.use(express.static(dist));
  app.get(/^(?!\/api).*/, (req, res) => res.sendFile(path.join(dist, 'index.html')));
}

app.use((err, req, res, next) => {
  console.error(err);
  fail(res, 500, 'internal', 'Internal error');
});

const port = Number(process.env.PORT || 3001);
await migrate();
app.listen(port, () => console.log(`dash server on http://localhost:${port}`));
