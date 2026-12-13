import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
export const fields = {ai_calls:['plugin_version'],events:['plugin_version','workflow_id'],feedback:['plugin_version']};
// Compare PRAGMA output by name so rerunning the migration is idempotent and
// never rebuilds tables that may already contain production data.
export function missingColumns(table, columns) { return fields[table].filter(name=>!columns.some(c=>c.name===name)); }
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
 const args=process.argv.slice(2); const remote=args.includes('--remote');
 if(remote&&!args.includes('--confirm-production')) throw Error('Production requires --confirm-production');
 if(remote) {
  // Capture a recovery point before the first production ALTER TABLE.
  const recovery=execFileSync('npx',['wrangler','d1','time-travel','info','rolemi-metrics','--env','production','--json'],{encoding:'utf8',maxBuffer:1024*1024});
  console.log('Production recovery bookmark before analytics migration:');
  console.log(recovery.trim());
 }
 const persist=args.find(a=>a.startsWith('--persist-to='));
 const base=['wrangler','d1','execute','rolemi-metrics',...(remote?['--remote','--env','production']:['--local',...(persist?[persist]:[])])];
 const run=(...args)=>execFileSync('npx',[...base,...args],{encoding:'utf8',maxBuffer:16*1024*1024});
 for(const table of Object.keys(fields)) {
  const result=JSON.parse(run('--json','--command',`PRAGMA table_info(${table})`));
  const columns=result.flatMap(r=>r.results||[]);
  if(!columns.length) continue;
  for(const name of missingColumns(table,columns)) console.log(run('--command',`ALTER TABLE ${table} ADD COLUMN ${name} TEXT`));
 }
 for(const file of ['sql/schema.sql','sql/event-aggregates.sql']) console.log(run('--file',file));
}
