// Catalogue cleanup. DRY RUN unless --apply is passed.
//   node cleanup-catalog.cjs <db> [--apply]
//
// Three passes, each reported before anything is written:
//   1. unroutable providers — a platform with NO enabled key and NOT keyless can
//      never serve a request, so its models are pure clutter (removed from the
//      chain and the models table).
//   2. non-chat leaks — guard/safety, audio/STT/TTS and image/video models that
//      ended up in the CHAT chain. Removed from the chain only (kept as model
//      rows if some other route needs them; this pass only touches
//      fallback_config membership).
//   3. same-model duplicates — left to the existing UI grouping (no merges here).
const Database = require('better-sqlite3');
const db = new Database(process.argv[2]);
const APPLY = process.argv.includes('--apply');

const KEYLESS = new Set(['kilo', 'ovh', 'keenable', 'parallel', 'aihorde', 'halx', 'aisense', 'classifierdev', 'tanod', 'sttai', 'hfspaces']);
const keyed = new Set(db.prepare('SELECT DISTINCT platform FROM api_keys WHERE enabled = 1').all().map(r => r.platform));
const routable = new Set([...keyed, ...KEYLESS]);

// Guard/safety, audio, and image/video markers checked against id + display name.
const GUARD = /guard|safeguard|moderation|nemoguard|prompt.?guard|content.?safety|jailbreak|topic.?control|safety-guard/i;
const AUDIO = /whisper|tts|speech|audio|transcri|voxtral|kokoro|melotts|chatterbox|vibevoice|lyria|musicgen/i;
const IMAGEVID = /flux|sd(xl)?\d|dall|imagen|kolors|dreamshaper|realvis|cogview|diffusion|wan\d|t2v|i2v|video|cogvideo/i;

const all = db.prepare('SELECT id, platform, model_id, display_name FROM models WHERE enabled = 1').all();

// Pass 1: models belonging to unroutable platforms.
const dead = all.filter(m => !routable.has(m.platform));

// Pass 2: routable models that are guard/audio/image/video (not useful chat).
const leaks = all.filter(m => routable.has(m.platform) &&
  (GUARD.test(m.model_id + ' ' + m.display_name) || AUDIO.test(m.model_id + ' ' + m.display_name) || IMAGEVID.test(m.model_id + ' ' + m.display_name)));

function byPlat(list) {
  const m = {};
  for (const x of list) m[x.platform] = (m[x.platform] || 0) + 1;
  return Object.entries(m).sort((a, b) => b[1] - a[1]);
}

console.log(`\n=== PASS 1: unroutable-provider models (${dead.length}) ===`);
for (const [p, c] of byPlat(dead)) console.log(`  ${p.padEnd(16)} ${c}`);

console.log(`\n=== PASS 2: non-chat leaks in routable providers (${leaks.length}) ===`);
for (const m of leaks) console.log(`  ${m.platform}:${m.model_id}`);

if (!APPLY) {
  console.log('\nDRY RUN — nothing deleted. Re-run with --apply to execute.');
  db.close();
  process.exit(0);
}

// Apply inside one transaction.
const delChain = db.prepare('DELETE FROM fallback_config WHERE model_db_id = ?');
const delModel = db.prepare('DELETE FROM models WHERE id = ?');
const delProfiles = db.prepare('DELETE FROM profile_models WHERE model_db_id = ?');

let removedModels = 0, removedChainRows = 0;
db.transaction(() => {
  for (const m of dead) {
    removedChainRows += delChain.run(m.id).changes;
    delProfiles.run(m.id);
    delModel.run(m.id);
    removedModels++;
  }
  for (const m of leaks) {
    removedChainRows += delChain.run(m.id).changes;
  }
})();
console.log(`\nAPPLIED: removed ${removedModels} unroutable model rows, ${removedChainRows} chain rows.`);
db.close();
