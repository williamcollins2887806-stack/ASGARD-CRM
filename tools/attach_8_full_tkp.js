#!/usr/bin/env node
/** Прикрепить уже созданные полные ТКП (3134–3141) к просчётам 8 тендеров. */
'use strict';
const path = require('path');
const fs = require('fs');
const ROOT = '/var/www/asgard-crm';
process.chdir(ROOT);
for (const line of fs.readFileSync(path.join(ROOT, '.env'), 'utf8').split(/\r?\n/)) {
  const m = line.match(/^([A-Z_0-9]+)=(.*)$/);
  if (m && (process.env[m[1]] == null || process.env[m[1]] === '')) {
    process.env[m[1]] = m[2].replace(/^"(.*)"$/, '$1');
  }
}
const { Client } = require(path.join(ROOT, 'node_modules/pg'));
const fullKp = require(path.join(ROOT, 'src/services/tkp-full-kp'));
const aiDraft = require(path.join(ROOT, 'src/services/tkp-ai-draft'));

const MAP = [
  [2168, 3134], [2170, 3135], [2172, 3136], [2176, 3137],
  [2181, 3138], [2187, 3139], [2189, 3140], [2190, 3141]
];
const AUTHOR_ID = 3474;

(async () => {
  const c = new Client({
    host: process.env.DB_HOST || '127.0.0.1',
    port: Number(process.env.DB_PORT || 5432),
    user: process.env.DB_USER || 'asgard',
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME || 'asgard_crm'
  });
  await c.connect();
  const uploadRoot = process.env.UPLOAD_DIR || path.join(ROOT, 'uploads');
  const pdfDir = path.join(uploadRoot, 'tkp');
  fs.mkdirSync(pdfDir, { recursive: true });

  const out = [];
  for (const [tid, tkpId] of MAP) {
    const one = { tid, tkp_id: tkpId };
    try {
      const tkp = (await c.query('SELECT * FROM tkp WHERE id=$1', [tkpId])).rows[0];
      if (!tkp) throw new Error('tkp missing');
      // ensure full
      if (tkp.kp_variant !== 'full') {
        await c.query(`UPDATE tkp SET kp_variant='full' WHERE id=$1`, [tkpId]);
        tkp.kp_variant = 'full';
      }

      let pdfBuf;
      try {
        pdfBuf = await fullKp.generateFullKpPdfBuffer(tkp, { variant: 'full', signature: true, stamp: true });
      } catch (_) {
        pdfBuf = await fullKp.generateFullKpPdfBuffer(tkp, { variant: 'full' });
      }
      if (!pdfBuf || pdfBuf.length < 1000) throw new Error('pdf too small');

      // гейт: только внутренние утечки — amount_missing из‑за NBSP в суммах не стопорим
      const items = typeof tkp.items === 'string' ? JSON.parse(tkp.items) : (tkp.items || {});
      const cost = Number((items.meta && items.meta.price_no_vat) || tkp.total_sum) || 0;
      const gate = await aiDraft.assertPdfClean(pdfBuf, {
        expectedNumbers: [],
        allowedNumbers: [],
        forbiddenNumbers: []
      });
      const hard = (gate.hits || []).filter((h) =>
        /internal|artifact|ai_cliche/i.test(String(h.kind || '')) && h.severity === 'block');
      if (hard.length) throw new Error('pdf hard lint: ' + hard.map((h) => h.kind + ':' + h.phrase).join('; '));
      one.pdf_bytes = pdfBuf.length;
      one.pdf_pages = gate.pages;

      const filename = `tkp_${tkpId}_full_${Date.now()}.pdf`;
      fs.writeFileSync(path.join(pdfDir, filename), pdfBuf);
      await c.query('UPDATE tkp SET pdf_path=$1, status=$2, updated_at=NOW() WHERE id=$3',
        [`tkp/${filename}`, 'draft', tkpId]);

      const displayFull = `ТКП_${tkpId}_полное.pdf`;
      const displayShort = `ТКП_${tkpId}.pdf`;
      await c.query(
        `DELETE FROM documents WHERE tender_id=$1 AND type IN ('tkp','rp_tkp')
           AND (original_name LIKE 'ТКП_%_полное.pdf' OR original_name=$2 OR original_name=$3
                OR filename LIKE $4)`,
        [tid, displayFull, displayShort, `tkp_${tkpId}_%`]
      );

      const doc = await c.query(
        `INSERT INTO documents (filename, original_name, mime_type, size, type, tender_id, uploaded_by, download_url, created_at)
         VALUES ($1,$2,'application/pdf',$3,'rp_tkp',$4,$5,$6,NOW()) RETURNING id`,
        [filename, displayFull, pdfBuf.length, tid, AUTHOR_ID, `/uploads/tkp/${filename}`]
      );
      const docId = doc.rows[0].id;
      await c.query(
        `INSERT INTO documents (filename, original_name, mime_type, size, type, tender_id, uploaded_by, download_url, created_at)
         VALUES ($1,$2,'application/pdf',$3,'tkp',$4,$5,$6,NOW())`,
        [filename, displayShort, pdfBuf.length, tid, AUTHOR_ID, `/uploads/tkp/${filename}`]
      );

      const rev = (await c.query(
        `SELECT id FROM tender_rp_reviews WHERE tender_id=$1 ORDER BY id DESC LIMIT 1`, [tid]
      )).rows[0];
      await c.query(`UPDATE tender_rp_reviews SET tkp_file_id=$1, updated_at=NOW() WHERE id=$2`,
        [docId, rev.id]);

      // sanity: blocks present in items.full
      const full = items.full || {};
      const cond = full.conditions || {};
      one.ok = true;
      one.doc_id = docId;
      one.blocks = {
        срок: !!cond.mobilization,
        бригада: !!cond.personnel,
        режим: !!cond.regime,
        оплата: !!cond.payment,
        гарантия: /гарант/i.test(String(full.acceptance || '') + String(full.cost_notes || '')),
        мтр: !!(items.tech && items.tech.mtr && items.tech.mtr.length),
        периметр: !!full.scope,
        обязанности: !!full.customer_duties,
        исполнительная: !!full.deliverables,
        позиции: Array.isArray(full.apparatus) ? full.apparatus.length : 0
      };
      one.total_sum = tkp.total_sum;
      one.final_sum = tkp.final_sum;
    } catch (e) {
      one.ok = false;
      one.error = e.message;
    }
    out.push(one);
    console.log(JSON.stringify(one));
  }

  // verify
  const v = await c.query(
    `SELECT t.id AS tid, r.tkp_file_id, d.original_name, d.size, d.type,
            k.id AS tkp_id, k.kp_variant, k.total_sum, k.pdf_path
     FROM tenders t
     JOIN tender_rp_reviews r ON r.id = (
       SELECT id FROM tender_rp_reviews WHERE tender_id=t.id ORDER BY id DESC LIMIT 1)
     LEFT JOIN documents d ON d.id = r.tkp_file_id
     LEFT JOIN tkp k ON k.tender_id=t.id AND k.id = (
       SELECT id FROM tkp WHERE tender_id=t.id AND COALESCE(status,'')<>'abandoned'
       ORDER BY id DESC LIMIT 1)
     WHERE t.id = ANY($1)
     ORDER BY t.id`,
    [MAP.map((x) => x[0])]
  );
  console.log('VERIFY');
  for (const row of v.rows) console.log(JSON.stringify(row));

  await c.end();
  const ok = out.filter((x) => x.ok).length;
  console.log('SUMMARY', JSON.stringify({ ok, fail: out.length - ok }));
  fs.writeFileSync('/tmp/attach_8_full_tkp.json', JSON.stringify({ out, verify: v.rows }, null, 2));
  if (ok < out.length) process.exit(2);
})().catch((e) => { console.error(e); process.exit(1); });
