/**
 * Set an account's password from the command line (admin recovery — there is no e-mail reset yet).
 *
 *   node server/scripts/setPassword.js someone@college.edu "New-Password"
 *
 * It writes the same scrypt hash the app uses (server/utils/auth.js), changes that one row only,
 * and prints the account it touched. No password is stored in this file, in git, or in the logs.
 */
import { pool } from '../db.js';
import { hashPassword, isScryptHash, MIN_PASSWORD_LENGTH } from '../utils/auth.js';

const [email, password] = process.argv.slice(2);

if (!email || !password) {
  console.error('Usage: node server/scripts/setPassword.js <email> <new-password>');
  process.exit(1);
}
if (password.length < MIN_PASSWORD_LENGTH) {
  console.error(`Password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
  process.exit(1);
}

const [rows] = await pool.query('SELECT id, name, email, role, password_hash FROM users WHERE email = ? LIMIT 1', [email]);
const user = rows[0];
if (!user) {
  console.error(`No account with e-mail ${email}`);
  await pool.end();
  process.exit(1);
}
if (isScryptHash(user.password_hash)) {
  console.log(`Note: ${email} already had a password set; it is being replaced.`);
}

const hash = await hashPassword(password);
const result = await pool.query('UPDATE users SET password_hash = ? WHERE id = ?', [hash, user.id]);
const changed = Number(result[0]?.changedRows ?? 0);

console.log(changed === 1
  ? `Password set for ${user.name} <${user.email}> (${user.role}). Takes effect at the next sign-in.`
  : `Nothing changed for ${user.email} — the stored hash was already identical.`);

await pool.end();
process.exit(changed === 1 ? 0 : 1);
