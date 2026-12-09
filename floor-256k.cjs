// Durable 256K floor + fix the 3 Gemini aliases whose context the catalog sync
// nulls out. Uses model_overrides (re-applied after every catalog sync) for the
// context values, and enabled=0 (respected by sync) for the floor.
//   node floor-256k.cjs <db> [--apply]
const Database = require('better-sqlite3');
const db = new Database(process.argv[2]);
const APPLY = process.argv.includes('--apply');

// Context the catalog sync strips but the live provider reports.
const FIX_CONTEXT = {
  'google:gemini-flash-latest': 1048576,
  'google:gemini-flash-lite-latest': 1048576,
  'google:gemini-3.1-flash-lite-preview': 1048576,
};
const FLOOR = 256000; // 256K (accepts both 256000 and 262144 as "256K")

const rows = db.prepare('SELECT id, platform, model_id, display_name, context_window, enabled FROM models WHERE enabled=1').all();
const effCtx = m => FIX_CONTEXT[`${m.platform}:${m.model_id}`] ?? m.context_window ?? 0;

const keep = rows.filter(m => effCtx(m) >= FLOOR);
const drop = rows.filter(m => effCtx(m) < FLOOR);

console.log(`enabled: ${rows.length}  keep(>=256K): ${keep.length}  disable(<256K): ${drop.length}`);
console.log('\n--- WOULD DISABLE ---');
for (const m of drop.sort((a, b) => effCtx(b) - effCtx(a))) console.log(`  ${String(effCtx(m)).padStart(8)}  ${m.platform}:${m.model_id}`);

if (!APPLY) { console.log('\nDRY RUN — re-run with --apply.'); db.close(); process.exit(0); }

db.transaction(() => {
  // 1. Durable context override for the aliases (merge into existing overrides).
  const getOv = db.prepare('SELECT overrides_json FROM model_overrides WHERE platform=? AND model_id=?');
  const putOv = db.prepare(`INSERT INTO model_overrides (platform, model_id, overrides_json, updated_at)
    VALUES (?, ?, ?, datetime('now'))
    ON CONFLICT(platform, model_id) DO UPDATE SET overrides_json=excluded.overrides_json, updated_at=datetime('now')`);
  for (const [k, ctx] of Object.entries(FIX_CONTEXT)) {
    const [platform, model_id] = k.split(':');
    const row = getOv.get(platform, model_id);
    const ov = row ? JSON.parse(row.overrides_json) : {};
    ov.contextWindow = ctx;
    putOv.run(platform, model_id, JSON.stringify(ov));
  }
  // 2. Disable everything under the floor (enabled=0 survives catalog sync).
  const dis = db.prepare('UPDATE models SET enabled=0 WHERE id=?');
  const unch = db.prepare('UPDATE fallback_config SET enabled=0 WHERE model_db_id=?');
  for (const m of drop) { dis.run(m.id); unch.run(m.id); }
})();

const left = db.prepare('SELECT COUNT(*) c FROM models WHERE enabled=1').get().c;
console.log(`\nAPPLIED. enabled now: ${left}`);
db.close();
