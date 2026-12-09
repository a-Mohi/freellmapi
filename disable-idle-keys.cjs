// Disable keys that serve nothing enabled (no chat, decision, or search rows).
// Reversible: enabled=0, the rows stay. electronhub is already disabled.
const Database = require('better-sqlite3');
const db = new Database(process.argv[2]);
const APPLY = process.argv.includes('--apply');

const chat = {}; for (const r of db.prepare("SELECT platform, COUNT(*) c FROM models WHERE enabled=1 GROUP BY platform").all()) chat[r.platform]=r.c;
const dec = {}; for (const r of db.prepare("SELECT platform, COUNT(*) c FROM media_models WHERE modality='decision' AND enabled=1 GROUP BY platform").all()) dec[r.platform]=r.c;
const srch = {}; for (const r of db.prepare("SELECT platform, COUNT(*) c FROM media_models WHERE modality='search' AND enabled=1 GROUP BY platform").all()) srch[r.platform]=r.c;
const customChatScope = new Set(db.prepare("SELECT DISTINCT endpoint_scope FROM models WHERE enabled=1 AND platform='custom'").all().map(r=>r.endpoint_scope));
const customDecScope = new Set(db.prepare("SELECT DISTINCT endpoint_scope FROM media_models WHERE enabled=1 AND modality='decision' AND platform='custom'").all().map(r=>r.endpoint_scope));

const keys = db.prepare('SELECT id, platform, enabled, base_url FROM api_keys').all();
const idle = [];
for (const k of keys) {
  if (k.enabled !== 1) continue; // already off
  let useful;
  if (k.platform === 'custom') {
    const scope = (k.base_url || '').replace(/\/+$/, '');
    useful = customChatScope.has(scope) || customDecScope.has(scope);
  } else {
    useful = (chat[k.platform] || 0) + (dec[k.platform] || 0) + (srch[k.platform] || 0) > 0;
  }
  if (!useful) idle.push(k);
}

console.log('IDLE keys to disable:');
for (const k of idle) console.log(`  id=${k.id} ${k.platform} ${k.base_url || ''}`);

if (APPLY && idle.length) {
  const dis = db.prepare('UPDATE api_keys SET enabled = 0 WHERE id = ?');
  db.transaction(() => { for (const k of idle) dis.run(k.id); })();
  console.log(`\nAPPLIED: disabled ${idle.length} idle keys.`);
} else if (!APPLY) {
  console.log('\nDRY RUN — re-run with --apply.');
}
db.close();
