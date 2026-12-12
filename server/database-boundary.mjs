import {mobileEnvironment} from '../mobile/environment.mjs';

// Run this read-only check before any schema bootstrap or scheduled work.
export async function verifyDatabase(query, env=process.env) {
  if (!env.RAILWAY_ENVIRONMENT_ID || !env.DATABASE_URL)
    throw Error('Railway requires an environment ID and PostgreSQL');
  const target = mobileEnvironment(env).name;
  const [row] = await query("SELECT current_setting('lebo.environment', true) AS marker");
  if (row?.marker !== target)
    throw Error('Missing or mismatched database marker for '+target+'. Startup stopped before migrations.');
}
