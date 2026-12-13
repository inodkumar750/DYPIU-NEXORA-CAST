import crypto from 'crypto';
import { Router } from 'express';
import { pool } from '../db.js';
import {
  formatLoginTimestamp,
  hashPassword,
  MIN_PASSWORD_LENGTH,
  parseAllowedMenus,
  signSessionToken,
  verifyPassword,
} from '../utils/auth.js';
import { authRequired, invalidateUserCache, requireMenu } from '../middleware/auth.js';
import { asyncHandler, HttpError, newId } from '../utils/http.js';
import { createLimiter, rateLimitMiddleware } from '../utils/rateLimit.js';
import { getSettings, serializeUser } from '../services/serializers.js';
import { logActivity } from '../services/audit.js';

const router = Router();

// 8 failed attempts per IP+email per 15 minutes, 40 per IP.
const perAccount = createLimiter({ windowMs: 15 * 60 * 1000, max: 8 });
const perIp = createLimiter({ windowMs: 15 * 60 * 1000, max: 40 });

router.post(
  '/login',
  asyncHandler(async (req, res) => {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    if (!email || !password) throw new HttpError(400, 'Email and password are required.');
    if (email.length > 150 || password.length > 200) throw new HttpError(400, 'Invalid credentials.');

    const accountKey = `${req.ip}|${email}`;
    const wait = Math.max(perAccount.peek(accountKey), perIp.peek(req.ip));
    if (wait > 0) {
      res.set('Retry-After', String(wait));
      throw new HttpError(429, `Too many failed attempts. Try again in ${Math.ceil(wait / 60)} minute(s).`);
    }

    const [rows] = await pool.query(
      'SELECT id, name, email, password_hash, department, role, allowed_menus, status, last_login, avatar_url FROM users WHERE LOWER(email) = ? LIMIT 1',
      [email]
    );
    const userRow = rows[0];
    // Always run the hash comparison (even for unknown e-mails) so timing does not reveal valid accounts.
    const ok = await verifyPassword(password, userRow?.password_hash);
    if (!userRow || !ok) {
      perAccount.hit(accountKey);
      perIp.hit(req.ip);
      /* A teacher on a fresh install types the address from their ID card and presses Sign in before
         anybody has made an account for it, and "Invalid email or password" sends them to the IT desk
         for something they can fix themselves. When self-registration is open, say what is missing and
         point at the form — but only while the door is actually open, otherwise the honest answer is
         "ask your IT desk". The rate limit above still counts this attempt, so this does not turn
         login into a free address checker; and /register already answers 409 for an address that
         exists, so nothing new is discoverable here. */
      if (!userRow) {
        const cfg = await setupConfig();
        if (cfg.openRegistration) {
          return res.status(401).json({
            success: false,
            error: `No account uses that e-mail address yet. Create your account first — after it is made you can sign in with it.`,
            code: 'no_account',
            domain: effectiveDomain(cfg),
          });
        }
      }
      throw new HttpError(401, 'Invalid email or password.');
    }
    if (userRow.status === 'Suspended') {
      throw new HttpError(403, 'This account is suspended. Contact your Super Administrator.');
    }

    perAccount.clear(accountKey);
    const loginTime = formatLoginTimestamp();
    const nextStatus = userRow.status === 'Invited' ? 'Active' : userRow.status;
    await pool.query('UPDATE users SET last_login = ?, status = ? WHERE id = ?', [loginTime, nextStatus, userRow.id]);
    userRow.last_login = loginTime;
    userRow.status = nextStatus;

    const user = serializeUser(userRow);
    const token = signSessionToken({ userId: user.id, email: user.email });
    logActivity('auth', 'User signed in', user.email, user.name);
    res.json({ success: true, token, user });
  })
);

/* ── Faculty set up their own account ─────────────────────────────────────────────────────
   A timetable sheet usually carries names only, so the accounts the import makes have a login
   name nobody owns and a temporary password nobody can deliver (there is no mail server). The
   admin therefore opens the claim screen from User Management, and the faculty member claims THEIR
   OWN account on the login screen: their own e-mail address, their own password, no account created
   and nobody else's account reachable. Off until the admin turns it on in User Management.

   The admin may put a short setup code on it, which the teacher is told once in the staff room.
   Leaving the code empty leaves it off: then any address on the allowed domain can claim a waiting
   name without asking anyone. That is the college's choice for its ten teachers, and the code can be
   put back whenever they want it.

   What a claim can and cannot do: only a row with role 'Faculty' and status 'Invited' can be
   claimed, exactly once (claiming sets it to 'Active'), and never a suspended one. It cannot
   create an account, cannot change a role or a menu, and cannot move an address that already
   belongs to somebody. Both public steps are limited per IP on their own, so guessing codes
   neither spams the server nor locks a real account out of signing in. */

/**
 * Written into password_hash when an account is made ready to claim, so the temporary password that
 * could never be delivered stops working. It is a real scrypt hash of 32 random bytes that are never
 * stored and never printed, so nothing can sign in with it — and it deliberately LOOKS like a normal
 * hash, because the server checks on every start (services/bootstrap.js) that every account has a
 * usable hash and hands a fresh temporary password to any account whose hash looks broken. A plain
 * marker word would be "repaired" away at the next start, quietly putting a working password back on
 * every account the admin had just made claimable — which is exactly what happened in testing.
 */
let setupOnlyHash = '';
async function setupOnlyHashValue() {
  if (!setupOnlyHash) setupOnlyHash = await hashPassword(crypto.randomBytes(32).toString('base64url'));
  return setupOnlyHash;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

const codeHash = (code) => crypto.createHash('sha256').update(String(code)).digest('hex');

function sameHash(a, b) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/**
 * May this code open the claim list?
 *
 * When the admin saved a code, it is checked as before. When the admin cleared it, account setup is
 * open without one: a teacher only needs their own college address (checked against the allowed
 * domain in /setup/claim) and their own password. That is the college's choice for its ten
 * teachers; a code can be put back at any time from User Management, and it then takes effect at
 * once. Either way a claim can only ever take a never-signed-in Faculty account.
 */
function codeAccepted(cfg, code) {
  if (!cfg.codeHash) return true;
  return code.length > 0 && sameHash(codeHash(code), cfg.codeHash);
}

/**
 * The college's own e-mail domain, used whenever the admin has not typed one: an address outside it
 * cannot open a Faculty account. Overridable per deployment with COLLEGE_EMAIL_DOMAIN.
 */
const COLLEGE_EMAIL_DOMAIN = String(process.env.COLLEGE_EMAIL_DOMAIN || 'dypiu.ac.in')
  .trim()
  .toLowerCase()
  .replace(/^@+/, '');

/** The admin's settings, with the code only ever present as a hash. */
async function setupConfig() {
  const cfg = (await getSettings())?.accountSetup;
  if (!cfg || typeof cfg !== 'object') return { enabled: false, codeHash: '', domain: '', openRegistration: true };
  return {
    enabled: Boolean(cfg.enabled),
    codeHash: typeof cfg.codeHash === 'string' ? cfg.codeHash : '',
    domain: typeof cfg.domain === 'string' ? cfg.domain.trim().toLowerCase().replace(/^@+/, '') : '',
    /* Creating an account is open unless the admin has explicitly switched it off. It defaults to open
       on purpose: a campus with no account setup configured yet still gets a working "Create account"
       on its login screen, which is what a teacher on a fresh desktop install needs. The domain check,
       the password rule and the portal-only role below are what guard it — see /register. */
    openRegistration: cfg.openRegistration === undefined ? true : Boolean(cfg.openRegistration),
  };
}

/** What an address has to be on: the admin's domain if they typed one, otherwise the college's own. */
function effectiveDomain(cfg) {
  return cfg.domain || COLLEGE_EMAIL_DOMAIN;
}

/** Merged into the settings blob here, so saving the settings page can never wipe it by accident. */
async function saveSetupConfig(patch) {
  const existing = (await getSettings()) || {};
  const accountSetup = { ...(existing.accountSetup || {}), ...patch, updatedAt: new Date().toISOString() };
  await pool.query(
    'INSERT INTO university_settings (id, settings_json) VALUES (1, ?) ON DUPLICATE KEY UPDATE settings_json=VALUES(settings_json)',
    [JSON.stringify({ ...existing, accountSetup })]
  );
  return accountSetup;
}

/** "patel@campus" matches campus and faculty.campus, and nothing else. */
function inDomain(email, domain) {
  const part = String(email).split('@')[1] || '';
  return part === domain || part.endsWith(`.${domain}`);
}

/** Faculty accounts waiting for their owner: never signed in, portal-only, not suspended. */
const WAITING_WHERE = `role = 'Faculty' AND status <> 'Suspended'
  AND (last_login = 'Pending first login' OR last_login IS NULL OR last_login = '')`;

/**
 * What the login screen asks before it offers anything: is account setup open, and does it want a
 * code? The screen shows the "Set up your account" link only when it is open, so a teacher never
 * clicks into a form the server is going to refuse. Nothing else is revealed here — no names, no
 * counts, no addresses.
 */
router.get(
  '/setup/status',
  rateLimitMiddleware({ windowMs: 15 * 60 * 1000, max: 60 }),
  asyncHandler(async (req, res) => {
    const cfg = await setupConfig();
    res.json({
      success: true,
      data: {
        enabled: cfg.enabled,
        requiresCode: Boolean(cfg.codeHash),
        domain: cfg.domain,
        // The login screen draws "Create account" on this, and only on this, so it never offers a
        // form the server is going to refuse. `registrationDomain` is the address a new account has
        // to be on, even when the admin never typed one.
        registration: cfg.openRegistration,
        registrationDomain: effectiveDomain(cfg),
      },
    });
  })
);

router.post(
  '/setup/lookup',
  rateLimitMiddleware({ windowMs: 15 * 60 * 1000, max: 10 }),
  asyncHandler(async (req, res) => {
    const code = String(req.body?.code || '').trim();
    if (code.length > 60) throw new HttpError(400, 'That setup code is too long. Check it with your IT desk.');

    const cfg = await setupConfig();
    if (!cfg.enabled) throw new HttpError(403, 'Account setup is not open right now. Ask your IT desk to turn it on.');
    if (!codeAccepted(cfg, code)) {
      throw new HttpError(401, 'That setup code is not known. Check it with your IT desk.');
    }

    // Only portal-only accounts that are still waiting; an admin or a claimed account never appears.
    const [rows] = await pool.query(
      `SELECT id, name, department, email FROM users WHERE status = 'Invited' AND ${WAITING_WHERE} ORDER BY name LIMIT 40`
    );
    res.json({
      success: true,
      domain: cfg.domain,
      accounts: rows.map((r) => ({
        ref: r.id,
        name: r.name,
        department: r.department || '',
        // The address the sheet built for this name, shown as a hint — it is usually not a real one.
        suggestedEmail: r.email,
      })),
    });
  })
);

router.post(
  '/setup/claim',
  rateLimitMiddleware({ windowMs: 15 * 60 * 1000, max: 8 }),
  asyncHandler(async (req, res) => {
    const code = String(req.body?.code || '').trim();
    const ref = String(req.body?.ref || '').trim();
    const name = String(req.body?.name || '').trim().slice(0, 120);
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');

    const cfg = await setupConfig();
    if (!cfg.enabled) throw new HttpError(403, 'Account setup is not open right now. Ask your IT desk to turn it on.');
    if (code.length > 60 || !codeAccepted(cfg, code)) {
      throw new HttpError(401, 'That setup code is not known. Check it with your IT desk.');
    }
    if (!ref || ref.length > 64) throw new HttpError(400, 'Choose your name from the list.');
    if (!EMAIL_RE.test(email) || email.length > 150) throw new HttpError(400, 'Type a working e-mail address.');
    if (!cfg.domain || !inDomain(email, cfg.domain)) {
      throw new HttpError(400, `Use your college e-mail address — it has to end in @${cfg.domain || 'your-college.edu'}.`);
    }
    if (password.length < MIN_PASSWORD_LENGTH || password.length > 200) {
      throw new HttpError(400, `Choose a password of at least ${MIN_PASSWORD_LENGTH} characters.`);
    }

    const [rows] = await pool.query(
      'SELECT id, name, email, department, role, allowed_menus, status, last_login, avatar_url FROM users WHERE id = ? LIMIT 1',
      [ref]
    );
    const row = rows[0];
    if (!row) throw new HttpError(404, 'Pick your name from the list again.');
    if (row.status === 'Suspended') throw new HttpError(403, 'This account is suspended. Ask your IT desk.');
    if (row.role !== 'Faculty' || row.status !== 'Invited') {
      throw new HttpError(409, 'That account already has a password. Sign in with it, or ask your IT desk to set a new one.');
    }

    const [taken] = await pool.query('SELECT id FROM users WHERE LOWER(email) = ? AND id <> ? LIMIT 1', [email, row.id]);
    if (taken.length > 0) throw new HttpError(409, 'That e-mail address already belongs to another account.');

    const cleanName = name || row.name;

    /* last_login is written because this step signs the teacher in (it hands out the token below),
       and because it is the marker that says "this account has an owner now": the admin's
       "never signed in" count reads it. Left as 'Pending first login', a second press of
       "Make accounts ready" would take the account back and throw away the password its owner
       just chose. */
    const signedInAt = formatLoginTimestamp();
    try {
      await pool.query(
        'UPDATE users SET email = ?, name = ?, password_hash = ?, status = ?, last_login = ? WHERE id = ?',
        [email, cleanName, await hashPassword(password), 'Active', signedInAt, row.id]
      );
    } catch (err) {
      // Two teachers claiming the same address at the same moment: the unique index on email is the
      // real guard, so say what it says instead of a stack trace.
      if (err?.code === 'ER_DUP_ENTRY') throw new HttpError(409, 'That e-mail address already belongs to another account.');
      throw err;
    }
    invalidateUserCache(row.id);

    const user = serializeUser({ ...row, email, name: cleanName, status: 'Active', last_login: signedInAt });
    const token = signSessionToken({ userId: user.id, email: user.email });
    logActivity('auth', 'Faculty account set up by its owner', user.email, user.name);
    res.json({ success: true, token, user });
  })
);

/* ── A brand-new person opens their own account ─────────────────────────────────────────────
   The claim above needs a name the admin's import already made. This is the other case — a teacher
   who has never been in the system at all, opening the desktop app for the first time: they type
   their name, their own college address and a password, and they are signed in.

   What it can and cannot do, and what that is worth. There is no mail server in this product, so
   nothing here can prove that the person typing name@dypiu.ac.in owns that address: the college
   asked for exactly that trade (any college address, no code, no approval wait), and it is written
   into SPEC.md §5h rather than hidden. What limits the damage: the role is fixed to Faculty and the
   menus to that role's own default (the portal, and requireMenu keeps every console route away from
   it), the status is Active so the account is visible in User Management the moment it exists and
   can be suspended there, the address has to be on the college's own domain, the password has to
   reach MIN_PASSWORD_LENGTH, the endpoint is limited per IP, every creation is written to the audit
   log, and one checkbox in User Management closes the whole thing. Role, status and menus are never
   read from the request body. */

router.post(
  '/register',
  rateLimitMiddleware({ windowMs: 15 * 60 * 1000, max: 12 }),
  asyncHandler(async (req, res) => {
    const name = String(req.body?.name || '').trim().replace(/\s+/g, ' ').slice(0, 120);
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    const confirm = String(req.body?.confirmPassword || '');

    const cfg = await setupConfig();
    if (!cfg.openRegistration) {
      throw new HttpError(403, 'New accounts are not being created on this campus. Ask your IT desk to open it.');
    }
    if (name.length < 2) throw new HttpError(400, 'Type your full name, as the university records it.');
    if (!EMAIL_RE.test(email) || email.length > 150) {
      throw new HttpError(400, 'Type your college e-mail address, like name@dypiu.ac.in.');
    }
    const domain = effectiveDomain(cfg);
    if (!inDomain(email, domain)) {
      throw new HttpError(400, `Use your college e-mail address — it has to end in @${domain}.`);
    }
    if (password.length < MIN_PASSWORD_LENGTH || password.length > 200) {
      throw new HttpError(400, `Choose a password of at least ${MIN_PASSWORD_LENGTH} characters.`);
    }
    if (confirm !== password) throw new HttpError(400, 'The two passwords do not match — type the same one twice.');

    /* A name the timetable import made, with this address on it and no owner yet: claiming it (the
       screen above) is the right route, because it keeps the department and timetable rows that
       already point at that account. Creating a second account beside it would leave the teacher's
       lectures attached to the one they did not sign in to. */
    const [waiting] = await pool.query(
      `SELECT id FROM users WHERE LOWER(email) = ? AND role = 'Faculty' AND status = 'Invited' LIMIT 1`,
      [email]
    );
    if (waiting.length > 0) {
      throw new HttpError(
        409,
        'An account on this address is already waiting for you. Use "Set up your account" below, so you do not end up with two.'
      );
    }
    const [taken] = await pool.query('SELECT id FROM users WHERE LOWER(email) = ? LIMIT 1', [email]);
    if (taken.length > 0) {
      throw new HttpError(409, 'That e-mail address already has an account. Sign in with it, or ask your IT desk for a new password.');
    }

    const id = newId('usr');
    // Same shape as a new account from User Management (routes/users.js), with the role fixed here:
    // department stays empty (the schema default) rather than inventing one nobody confirmed.
    const row = {
      id,
      name,
      email,
      department: '',
      role: 'Faculty',
      allowed_menus: JSON.stringify(parseAllowedMenus(null, 'Faculty')),
      status: 'Active',
      // Written because this step signs the person in, and because it is the marker that says "this
      // account has an owner" — see the note in /setup/claim.
      last_login: formatLoginTimestamp(),
      avatar_url: null,
    };
    try {
      await pool.query(
        `INSERT INTO users (id, name, email, password_hash, department, role, allowed_menus, status, last_login)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          row.id,
          row.name,
          row.email,
          await hashPassword(password),
          row.department,
          row.role,
          row.allowed_menus,
          row.status,
          row.last_login,
        ]
      );
    } catch (err) {
      // Two people submitting the same new address in the same second: the unique index on email is
      // the real guard, so answer with what it says instead of a stack trace.
      if (err?.code === 'ER_DUP_ENTRY') {
        throw new HttpError(409, 'That e-mail address already has an account. Sign in with it, or ask your IT desk for a new password.');
      }
      throw err;
    }

    const user = serializeUser(row);
    const token = signSessionToken({ userId: user.id, email: user.email });
    logActivity('auth', 'New faculty account created by its owner', user.email, user.name);
    res.json({ success: true, token, user, message: 'Your account is ready.' });
  })
);

/* ── The same thing from the admin side (User Management) ──────────────────────────────── */

router.get(
  '/setup/admin',
  authRequired,
  requireMenu('users'),
  asyncHandler(async (req, res) => {
    const cfg = await setupConfig();
    const [[waiting]] = await pool.query(`SELECT COUNT(*) AS count FROM users WHERE ${WAITING_WHERE}`);
    const [[ready]] = await pool.query(
      `SELECT COUNT(*) AS count FROM users WHERE status = 'Invited' AND ${WAITING_WHERE}`
    );
    res.json({
      success: true,
      data: {
        enabled: cfg.enabled,
        domain: cfg.domain,
        // Whether the login screen offers "Create account" (SPEC.md §5h), and which address a new
        // account has to be on — the typed domain, or the college's own when nobody typed one.
        openRegistration: cfg.openRegistration,
        registrationDomain: effectiveDomain(cfg),
        // True when a code is already saved: the panel says so instead of showing the code (it is
        // stored as a hash, so it cannot be read back — the admin keeps their own copy).
        configured: Boolean(cfg.codeHash),
        waiting: waiting.count || 0,
        ready: ready.count || 0,
      },
    });
  })
);

router.put(
  '/setup/admin',
  authRequired,
  requireMenu('users'),
  asyncHandler(async (req, res) => {
    const enabled = Boolean(req.body?.enabled);
    const code = String(req.body?.code || '').trim();
    const domain = String(req.body?.domain || '').trim().toLowerCase().replace(/^@+/, '');
    const existing = await setupConfig();
    /* The two switches are independent: "let a waiting name claim its account" (this one) and "let a
       brand-new person create an account" (openRegistration, see /register). A save that does not
       mention openRegistration leaves it as it is, so the panel's other actions cannot flip it by
       accident. Turning the claim screen off must not run the code/domain checks — those only mean
       something to the claim screen. */
    const openRegistration =
      req.body?.openRegistration === undefined ? existing.openRegistration : Boolean(req.body.openRegistration);
    if (!enabled) {
      await saveSetupConfig({ enabled: false, openRegistration });
      return res.json({ success: true, data: { enabled: false, openRegistration } });
    }
    // A code already saved cannot be read back (it is a hash), so an admin who only wants to change
    // the domain or flip the switch off and on again must not be forced to invent a new one: an
    // empty box keeps it. Removing it takes the explicit flag, and setup then needs no code at all —
    // any address on the allowed domain can finish setup by itself (see codeAccepted).
    const clearCode = Boolean(req.body?.clearCode);
    if (code.length > 0 && (code.length < 6 || code.length > 60)) {
      throw new HttpError(400, 'The setup code has to be between 6 and 60 characters.');
    }
    // An admin may paste a whole address by mistake; only what comes after the @ is a domain.
    const typedDomain = domain.includes('@') ? domain.split('@').pop() : domain;
    const cleanDomain = typedDomain || existing.domain;
    if (!/^[a-z0-9][a-z0-9.-]+\.[a-z]{2,}$/i.test(cleanDomain) || cleanDomain.length > 120) {
      throw new HttpError(400, 'Enter the e-mail domain as it comes after the @, like your-college.edu.');
    }
    await saveSetupConfig({
      enabled: true,
      codeHash: clearCode ? '' : code.length > 0 ? codeHash(code) : existing.codeHash,
      domain: cleanDomain,
      openRegistration,
    });
    logActivity('settings', 'Faculty account setup turned on', cleanDomain, req.user?.name);
    res.json({
      success: true,
      data: {
        enabled: true,
        domain: cleanDomain,
        openRegistration,
        requiresCode: !clearCode && (code.length > 0 || Boolean(existing.codeHash)),
      },
    });
  })
);

/**
 * Makes the never-signed-in Faculty accounts claimable: 'Invited' is the state the server already
 * treats as "first login activates it", and the delivered-but-undeliverable temporary password is
 * replaced by one that can never match. An admin can always set a password by hand afterwards.
 */
router.post(
  '/setup/enroll',
  authRequired,
  requireMenu('users'),
  asyncHandler(async (req, res) => {
    const [result] = await pool.query(
      `UPDATE users SET status = 'Invited', password_hash = ? WHERE ${WAITING_WHERE}`,
      [await setupOnlyHashValue()]
    );
    const count = result.affectedRows || 0;
    if (count > 0) logActivity('users', 'Accounts made ready for self-setup', `${count} account(s)`, req.user?.name);
    res.json({ success: true, count });
  })
);

// Live validation of the session + current permissions (roles are re-read from MySQL each call).
router.get(
  '/me',
  authRequired,
  asyncHandler(async (req, res) => {
    const [rows] = await pool.query(
      'SELECT id, name, email, department, role, allowed_menus, status, last_login, avatar_url FROM users WHERE id = ? LIMIT 1',
      [req.user.id]
    );
    res.json({ success: true, user: serializeUser(rows[0]) });
  })
);

export default router;
