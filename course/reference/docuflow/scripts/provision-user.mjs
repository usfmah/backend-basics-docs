import { randomBytes, randomUUID, scrypt } from 'node:crypto';
import { Client } from 'pg';

const VALID_ROLES = new Set(['reader', 'writer', 'admin']);
const WORKSPACE_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

function derivePasswordHash(password, saltHex) {
  return new Promise((resolve, reject) => {
    scrypt(
      password,
      saltHex,
      64,
      { N: 131_072, r: 8, p: 1, maxmem: 160 * 1024 * 1024 },
      (err, key) => (err ? reject(err) : resolve(key)),
    );
  });
}

const [email, workspaceId, role = 'writer', workspaceName] = process.argv.slice(2);
const password = process.env.INITIAL_PASSWORD ?? '';
const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.error('DATABASE_URL environment variable is required.');
  process.exit(1);
}

if (
  !email ||
  !email.includes('@') ||
  !WORKSPACE_RE.test(workspaceId ?? '') ||
  !VALID_ROLES.has(role) ||
  password.length < 15 ||
  password.length > 256
) {
  console.error(
    'Usage: INITIAL_PASSWORD="<15-256 chars>" node scripts/provision-user.mjs <email> <workspaceId> <reader|writer|admin> [workspaceName]',
  );
  process.exit(1);
}

const salt = randomBytes(32).toString('hex');
const passwordHash = await derivePasswordHash(password, salt);
const userId = `usr_${randomUUID()}`;

const client = new Client({
  connectionString: databaseUrl,
  connectionTimeoutMillis: 5_000,
});

await client.connect();

try {
  await client.query('BEGIN');

  await client.query(
    `INSERT INTO workspaces (id, name)
     VALUES ($1, $2)
     ON CONFLICT (id) DO NOTHING`,
    [workspaceId, workspaceName ?? workspaceId],
  );

  const userRes = await client.query(
    `INSERT INTO users (id, email, password_salt, password_hash)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (lower(email)) DO UPDATE SET email = EXCLUDED.email
     RETURNING id, email`,
    [userId, email.trim(), salt, passwordHash],
  );

  const resolvedUserId = userRes.rows[0].id;

  await client.query(
    `INSERT INTO memberships (user_id, workspace_id, role)
     VALUES ($1, $2, $3)
     ON CONFLICT (user_id, workspace_id) DO UPDATE SET role = EXCLUDED.role`,
    [resolvedUserId, workspaceId, role],
  );

  await client.query('COMMIT');
  console.log(
    JSON.stringify({
      event: 'user_provisioned',
      userId: resolvedUserId,
      email: userRes.rows[0].email,
      workspaceId,
      role,
    }),
  );
} catch (error) {
  await client.query('ROLLBACK').catch(() => {});
  console.error(
    JSON.stringify({
      event: 'user_provision_failed',
      message: error instanceof Error ? error.message : String(error),
    }),
  );
  process.exitCode = 1;
} finally {
  await client.end();
}
