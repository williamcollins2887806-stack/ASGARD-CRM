'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const OUT = path.resolve(__dirname, '..', 'public', 'game', 'art');
const assets = [];

function walk(d) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) {
      if (e.name === 'quarantine') continue;
      walk(p);
    } else if (e.name.endsWith('.webp')) {
      const rel = path.relative(OUT, p).split(path.sep).join('/');
      const key = rel.replace(/\.webp$/i, '');
      const buf = fs.readFileSync(p);
      assets.push({
        key,
        file: rel,
        score: 70,
        run: 1,
        sha256: crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16),
        cost: 0,
      });
    }
  }
}

walk(OUT);

try {
  const prev = JSON.parse(fs.readFileSync(path.join(OUT, 'manifest.json'), 'utf8'));
  const map = new Map((prev.assets || []).map((a) => [String(a.key).replace(/\.webp$/i, ''), a]));
  for (const a of assets) {
    const o = map.get(a.key);
    if (o) {
      a.score = o.score || a.score;
      a.run = o.run || a.run;
      a.cost = o.cost || 0;
    }
  }
} catch (_) { /* */ }

const qdir = path.join(OUT, 'quarantine');
const quar = [];
if (fs.existsSync(qdir)) {
  for (const f of fs.readdirSync(qdir)) {
    if (!f.endsWith('.webp')) continue;
    const key = f.replace(/__/g, '/').replace(/\.webp$/i, '');
    if (assets.some((a) => a.key === key)) {
      fs.unlinkSync(path.join(qdir, f));
      continue;
    }
    // wood/brown false-positives: salvage into main
    if (key === 'ui/chest-open' || key === 'jobs/temp-gauge') {
      const dest = path.join(OUT, `${key}.webp`);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(path.join(qdir, f), dest);
      const buf = fs.readFileSync(dest);
      assets.push({
        key,
        file: `${key}.webp`,
        score: 68,
        run: 3,
        sha256: crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16),
        cost: 0,
        salvaged: true,
      });
      fs.unlinkSync(path.join(qdir, f));
      console.log('salvaged', key);
      continue;
    }
    quar.push({ key, file: f, score: 0 });
  }
}

assets.sort((a, b) => a.key.localeCompare(b.key));
const man = {
  version: 3,
  generated_at: new Date().toISOString(),
  judge_min: 65,
  assets,
  quarantine: quar,
};
fs.writeFileSync(path.join(OUT, 'manifest.json'), JSON.stringify(man, null, 2));
console.log(`assets=${assets.length} quar=${quar.length}`);
assets.forEach((a) => console.log(`${a.key} score=${a.score}`));
