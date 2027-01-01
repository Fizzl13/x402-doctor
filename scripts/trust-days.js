// Publishes the Trust Index records of every anchored day that has no file yet (lib/trust-days.js).
//   GITHUB_TOKEN=… node scripts/trust-days.js [--dry-run]
const { createTrustDays } = require('../lib/trust-days');

async function main(argv = process.argv.slice(2), env = process.env, days = createTrustDays({ token: env.GITHUB_TOKEN })) {
  const dryRun = argv.includes('--dry-run');
  const { done, failed, gone } = await days.run({ dryRun });
  if (done.length) console.log(`${dryRun ? 'Would publish' : 'Published'} ${done.length} day(s): ${done[0]} to ${done.at(-1)}`);
  else if (!failed.length && !gone.length) console.log('Every anchored day has its file.');
  if (gone.length) console.log(`::warning::No records to be found any more for ${gone.join(', ')}`);
  if (failed.length) { console.log(`::error::Not published: ${failed.join(', ')}`); return 1; }
  return 0;
}

if (require.main === module) main().then((code) => { process.exitCode = code; }, (err) => { console.error(err); process.exitCode = 1; });
module.exports = { main };
