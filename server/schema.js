/*
 * Base schema bootstrap for a database that has never had the tables.
 *
 * server/migrations/index.js only PATCHES tables (ALTER TABLE ...): it assumes the twelve tables in
 * campuscast_schema.sql already exist. On a hosting panel the database is created empty by a wizard,
 * so the very first migration failed with "Table '<db>.users' doesn't exist" and the app exited.
 * On a XAMPP machine the file was imported once by hand (README step 1), which is why this was never
 * noticed locally.
 *
 * This runs once, only when the users table is missing, and applies the STRUCTURE from
 * campuscast_schema.sql: CREATE DATABASE / USE are dropped (the panel already picked the database and
 * a shared host does not allow creating another), and the seed INSERTs are dropped, because those are
 * demo accounts and demo screens. An empty users table is the normal first-run state:
 * services/bootstrap.js then creates the one administrator named by CAMPUSCAST_ADMIN_EMAIL.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pool } from './db.js';

const here = path.dirname(fileURLToPath(import.meta.url));
// One copy of the schema, the one the README and docker-compose already point at (repo root).
const schemaPath = path.join(here, '..', 'campuscast_schema.sql');

/* Not applied: the panel owns the database name, and the seed rows are demo data. */
const SKIP = /^(CREATE\s+DATABASE|USE\s|INSERT\s|UPDATE\s|DELETE\s)/i;

/**
 * Splits a .sql file into single statements. Naively splitting on ';' would break on the semicolon
 * inside a quoted string, so quotes (`'`, `"`, backtick) and comments (-- , #, block) are tracked.
 * The schema file contains no backslash escapes, so a doubled quote is the only escape to honour.
 */
export function splitStatements(sql) {
  const statements = [];
  let current = '';
  let quote = null; // the character that opened the current quoted value, or null
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (quote) {
      current += ch;
      if (ch === quote) {
        if (next === quote) {
          current += next; // doubled quote inside a value
          i += 2;
          continue;
        }
        quote = null;
      }
      i++;
      continue;
    }
    if (ch === '`' || ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      i++;
      continue;
    }
    if (ch === '-' && next === '-') {
      while (i < sql.length && sql[i] !== '\n') i++; // line comment
      continue;
    }
    if (ch === '#') {
      while (i < sql.length && sql[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    if (ch === ';') {
      const statement = current.trim();
      if (statement) statements.push(statement);
      current = '';
      i++;
      continue;
    }
    current += ch;
    i++;
  }
  const tail = current.trim();
  if (tail) statements.push(tail);
  return statements;
}

/** True when the database already has at least one of the base tables. */
async function hasUsersTable() {
  const [rows] = await pool.query(
    'SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? LIMIT 1',
    ['users']
  );
  return rows.length > 0;
}

/**
 * Creates the base tables when the database is empty. Returns { created, statements } so the caller
 * can log what happened; a database that already has tables is left completely untouched.
 */
export async function ensureBaseSchema() {
  if (await hasUsersTable()) return { created: false, statements: 0 };

  const dbName = process.env.DB_NAME || 'campuscast_db';
  if (!fs.existsSync(schemaPath)) {
    throw new Error(
      `Database "${dbName}" has no tables, and campuscast_schema.sql was not found next to the server code ` +
        `(looked in ${schemaPath}). Import that file into "${dbName}" once, then start the server again.`
    );
  }

  const all = splitStatements(fs.readFileSync(schemaPath, 'utf8'));
  const statements = all.filter((s) => !SKIP.test(s));
  for (const statement of statements) await pool.query(statement);

  console.log(
    `🗄️  Database "${dbName}" was empty: created ${statements.length} base tables from campuscast_schema.sql ` +
      `(structure only — the demo seed rows are skipped, accounts come from CAMPUSCAST_ADMIN_EMAIL)`
  );
  return { created: true, statements: statements.length };
}
