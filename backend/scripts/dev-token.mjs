// LOCAL DEVELOPMENT ONLY. Creates (or reuses) a user in the dev-shim auth.users table and prints a signed access token.
// Usage: DATABASE_URL=... SUPABASE_JWT_SECRET=... node scripts/dev-token.mjs [email] [--staff moderator|administrator|support_agent|analyst]
// Refuses to run against a real Supabase database (it has auth.users.encrypted_password) or when NODE_ENV=production.
import pg from 'pg';
import { SignJWT } from 'jose';

const args = process.argv.slice(2);
const staffIdx = args.indexOf('--staff');
const staff = staffIdx >= 0 ? args.splice(staffIdx, 2)[1] : null;
const email = args[0] ?? 'dev@kinari.local';
if (process.env.NODE_ENV === 'production') { console.error('refusing: NODE_ENV=production'); process.exit(1); }
const { DATABASE_URL, SUPABASE_JWT_SECRET } = process.env;
if (!DATABASE_URL || !SUPABASE_JWT_SECRET || SUPABASE_JWT_SECRET.length < 32) { console.error('DATABASE_URL and SUPABASE_JWT_SECRET (>= 32 chars) are required'); process.exit(1); }
if (staff && !['administrator', 'moderator', 'support_agent', 'analyst'].includes(staff)) { console.error('unknown staff role'); process.exit(1); }

const db = new pg.Client({ connectionString: DATABASE_URL });
await db.connect();
try {
  const real = await db.query(`select 1 from information_schema.columns where table_schema = 'auth' and table_name = 'users' and column_name = 'encrypted_password'`);
  if (real.rowCount) { console.error('refusing: this looks like a real Supabase auth schema. Use real sign-in there.'); process.exit(1); }
  const u = await db.query(`insert into auth.users (email) values ($1) on conflict (email) do update set email = excluded.email returning id`, [email]);
  const id = u.rows[0].id;
  if (staff) await db.query(`insert into public.staff_roles (user_id, role) values ($1, $2::staff_role) on conflict do nothing`, [id, staff]);
  const token = await new SignJWT({ role: 'authenticated' }).setProtectedHeader({ alg: 'HS256' })
    .setSubject(id).setAudience('authenticated').setIssuedAt().setExpirationTime('12h').sign(new TextEncoder().encode(SUPABASE_JWT_SECRET));
  console.error(`user ${id} (${email})${staff ? ` staff=${staff}` : ''}; token valid 12 h`);
  console.log(token);
} finally { await db.end(); }
