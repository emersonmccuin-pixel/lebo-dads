const railway = new Map([
  ['2e40ef4c-8f41-4b65-beef-4328438f3af1','staging'],
  ['dbbf3a9d-eef4-4665-88e7-ab3d1513198a','production']
]);

export function mobileEnvironment(env=process.env) {
  const hosted = railway.get(env.RAILWAY_ENVIRONMENT_ID);
  if (env.RAILWAY_ENVIRONMENT_ID && !hosted) throw Error('Unknown Railway environment');
  const name = env.LEBO_ENV || hosted || 'staging';
  if (!['staging','production'].includes(name) || (hosted && hosted !== name))
    throw Error('Invalid or conflicting mobile environment');
  const origin = name === 'staging'
    ? 'https://web-staging-c19dfa62.up.railway.app'
    : 'https://web-production-80b85f15.up.railway.app';
  for (const value of [env.LEBO_API_URL,env.LEBO_PUBLIC_URL]) {
    if (value && value !== origin && value !== origin+'/')
      throw Error('Mobile URL does not match '+name);
  }
  return {name,origin};
}
