import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

// Analytics columns are nullable by design: old rows remain valid and current
// business writers can continue during a rolling Worker/database deployment.
export const fields = {
  ai_calls: ['plugin_version'],
  events: ['plugin_version', 'workflow_id'],
  feedback: ['plugin_version']
};

// Compare PRAGMA output by name so rerunning the migration is idempotent and
// never rebuilds tables that may already contain production data.
export function missingColumns(table, columns) {
  return fields[table].filter(name => !columns.some(column => column.name === name));
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const remote = args.includes('--remote');
  if (remote && !args.includes('--confirm-production')) {
    throw Error('Production requires --confirm-production');
  }

  if (remote) {
    // Capture a recovery point before the first production ALTER TABLE.
    const recovery = execFileSync('npx', [
      'wrangler', 'd1', 'time-travel', 'info', 'rolemi-metrics',
      '--env', 'production', '--json'
    ], { encoding: 'utf8', maxBuffer: 1024 * 1024 });
    console.log('Production recovery bookmark before analytics migration:');
    console.log(recovery.trim());
  }

  const persist = args.find(argument => argument.startsWith('--persist-to='));
  const target = remote
    ? ['--remote', '--env', 'production']
    : ['--local', ...(persist ? [persist] : [])];
  const base = ['wrangler', 'd1', 'execute', 'rolemi-metrics', ...target];
  const run = (...commandArgs) => execFileSync(
    'npx',
    [...base, ...commandArgs],
    { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }
  );

  // ALTER only missing nullable columns. Missing tables are created later by
  // schema.sql, so an empty PRAGMA result is intentionally skipped here.
  for (const table of Object.keys(fields)) {
    const result = JSON.parse(run('--json', '--command', `PRAGMA table_info(${table})`));
    const columns = result.flatMap(entry => entry.results || []);
    if (!columns.length) continue;
    for (const name of missingColumns(table, columns)) {
      console.log(run('--command', `ALTER TABLE ${table} ADD COLUMN ${name} TEXT`));
    }
  }

  // Both files are idempotent (IF NOT EXISTS), completing fresh databases and
  // restoring required aggregate triggers without deleting existing rows.
  for (const file of ['sql/schema.sql', 'sql/event-aggregates.sql']) {
    console.log(run('--file', file));
  }
}
