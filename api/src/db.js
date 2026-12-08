import pg from 'pg';

const { Pool } = pg;

const DEFAULT_DATABASE_URL = 'postgres://jaunt:jaunt_secret@db:5432/jaunt_routing';

export const pool = new Pool({
  connectionString: process.env.DATABASE_URL || DEFAULT_DATABASE_URL,
  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 5000,
});

pool.on('error', (err) => {
  console.error('[db] Unexpected idle PostgreSQL client error:', err.message);
});

export async function query(text, params = []) {
  return pool.query(text, params);
}

export async function getClient() {
  return pool.connect();
}

export async function waitForDb(retries = 20, delayMs = 2000) {
  let lastError = null;
  for (let attempt = 1; attempt <= retries; attempt += 1) {
    try {
      await pool.query('SELECT 1');
      return;
    } catch (err) {
      lastError = err;
      console.warn(
        `[db] Waiting for PostgreSQL (${attempt}/${retries}): ${err.message}`
      );
      if (attempt < retries) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
  }
  throw new Error(
    `PostgreSQL did not become ready after ${retries} attempts: ${lastError?.message}`
  );
}
