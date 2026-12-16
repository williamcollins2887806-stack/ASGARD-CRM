/**
 * Антидубль строк реестра ТО.
 * Сравнивает ссылку на закупку (нормализованную / номер извещения),
 * точное название и «тот же заказчик + похожее название».
 */

function normalizeInn(inn) {
  return String(inn || '').replace(/\D/g, '');
}

function normalizeTitle(t) {
  return String(t || '').toLowerCase().trim().replace(/\s+/g, ' ');
}

function normalizePurchaseUrl(url) {
  let s = String(url || '').trim().toLowerCase();
  if (!s) return '';
  s = s.replace(/^https?:\/\//, '').replace(/^www\./, '');
  s = s.split('#')[0];
  s = s.replace(/\/+$/, '');
  return s;
}

/** Ключ сравнения ссылок: номер извещения либо нормализованный URL. */
function purchaseKey(url) {
  const n = normalizePurchaseUrl(url);
  if (!n) return '';
  const reg = n.match(/(?:regnumber|reg_number|notificationnumber|noticeid)=(\d{5,})/i);
  if (reg) return 'reg:' + reg[1];
  const longNum = n.match(/(?:^|[^\d])(\d{18,20})(?:[^\d]|$)/);
  if (longNum) return 'num:' + longNum[1];
  return 'url:' + n;
}

function fuzzyScore(a, b) {
  const s1 = normalizeTitle(a);
  const s2 = normalizeTitle(b);
  if (!s1 || !s2) return 0;
  if (s1 === s2) return 1;
  const w1 = s1.split(/\s+/).filter((w) => w.length > 2);
  const w2 = s2.split(/\s+/).filter((w) => w.length > 2);
  if (!w1.length || !w2.length) return 0;
  let matches = 0;
  for (const x of w1) {
    for (const y of w2) {
      if (x === y || x.includes(y) || y.includes(x)) {
        matches += 1;
        break;
      }
    }
  }
  return matches / Math.max(w1.length, w2.length);
}

function parseConfirmDuplicate(raw) {
  return raw === true || raw === 'true' || raw === 1 || raw === '1';
}

/**
 * @param {import('pg').Pool|import('pg').PoolClient} db
 * @param {{ title?: string, tender_title?: string, purchase_url?: string, url?: string,
 *           customer_inn?: string, customer_name?: string, customer?: string }} input
 * @returns {Promise<Array<object>>}
 */
async function findRegistryDuplicates(db, input = {}) {
  const title = normalizeTitle(input.title || input.tender_title);
  const urlRaw = String(input.purchase_url || input.url || '').trim();
  const urlNorm = normalizePurchaseUrl(urlRaw);
  const urlKey = purchaseKey(urlRaw);
  const inn = normalizeInn(input.customer_inn);
  const customer = String(input.customer_name || input.customer || '').trim();

  if (!title && !urlNorm && !inn && !customer) return [];

  const params = [];
  const or = [];

  if (title) {
    params.push(title);
    or.push(`LOWER(TRIM(COALESCE(t.tender_title, ''))) = $${params.length}`);
    if (title.length >= 10) {
      const frag = title.slice(0, Math.min(48, title.length));
      params.push('%' + frag.replace(/%/g, '\\%') + '%');
      or.push(`LOWER(COALESCE(t.tender_title, '')) LIKE $${params.length}`);
    }
  }
  if (urlKey.startsWith('reg:') || urlKey.startsWith('num:')) {
    const num = urlKey.slice(4);
    params.push('%' + num + '%');
    or.push(`COALESCE(t.purchase_url, '') ILIKE $${params.length}`);
  } else if (urlNorm) {
    const frag = urlNorm.slice(0, Math.min(96, urlNorm.length)).replace(/%/g, '\\%');
    params.push('%' + frag + '%');
    or.push(`LOWER(COALESCE(t.purchase_url, '')) LIKE $${params.length}`);
  }
  if (inn) {
    params.push(inn);
    or.push(`regexp_replace(COALESCE(t.customer_inn, ''), '\\D', '', 'g') = $${params.length}`);
  }
  if (customer) {
    params.push('%' + customer.toLowerCase().replace(/%/g, '\\%') + '%');
    or.push(`LOWER(COALESCE(t.customer_name, '')) LIKE $${params.length}`);
  }
  if (!or.length) return [];

  const r = await db.query(`
    SELECT t.id, t.tender_title, t.customer_name, t.customer_inn, t.purchase_url,
           t.registry_status, t.tender_status, t.tender_price, t.docs_deadline, t.created_at,
           cb.name AS created_by_name
      FROM tenders t
      LEFT JOIN users cb ON cb.id = t.created_by
     WHERE t.deleted_at IS NULL
       AND (${or.join(' OR ')})
     ORDER BY t.id DESC
     LIMIT 80
  `, params);

  const byId = new Map();
  for (const row of r.rows) {
    let matchType = null;
    let similarity = 0;
    const rowUrlKey = purchaseKey(row.purchase_url);
    const titleSim = title ? fuzzyScore(title, row.tender_title) : 0;
    similarity = titleSim;

    if (urlKey && rowUrlKey && urlKey === rowUrlKey) {
      matchType = 'exact';
      similarity = Math.max(similarity, 1);
    } else if (title && normalizeTitle(row.tender_title) === title) {
      matchType = 'exact';
      similarity = 1;
    } else {
      const sameCustomer =
        (inn && normalizeInn(row.customer_inn) === inn) ||
        (customer && fuzzyScore(customer, row.customer_name) >= 0.7);
      if (sameCustomer && titleSim >= 0.55) {
        matchType = 'similar';
      }
    }

    if (!matchType) continue;
    const prev = byId.get(row.id);
    if (!prev || (prev.match_type !== 'exact' && matchType === 'exact') || similarity > (prev.similarity || 0)) {
      byId.set(row.id, {
        id: row.id,
        tender_title: row.tender_title,
        customer_name: row.customer_name,
        customer_inn: row.customer_inn,
        purchase_url: row.purchase_url,
        registry_status: row.registry_status,
        tender_status: row.tender_status,
        tender_price: row.tender_price,
        docs_deadline: row.docs_deadline,
        created_at: row.created_at,
        created_by_name: row.created_by_name,
        match_type: matchType,
        similarity
      });
    }
  }

  return Array.from(byId.values())
    .sort((a, b) => {
      if (a.match_type !== b.match_type) return a.match_type === 'exact' ? -1 : 1;
      return (b.similarity || 0) - (a.similarity || 0) || b.id - a.id;
    })
    .slice(0, 10);
}

function formatDuplicateConfirmLines(items) {
  return (items || []).slice(0, 5).map((d) => {
    const who = d.created_by_name || '—';
    const st = d.registry_status || d.tender_status || '—';
    const title = d.tender_title ? `\n   ${d.tender_title}` : '';
    const kind = d.match_type === 'exact' ? 'точное совпадение' : 'похоже';
    return `#${d.id} · ${who} · ${st} · ${kind}${title}`;
  }).join('\n');
}

module.exports = {
  normalizeInn,
  normalizeTitle,
  normalizePurchaseUrl,
  purchaseKey,
  fuzzyScore,
  parseConfirmDuplicate,
  findRegistryDuplicates,
  formatDuplicateConfirmLines
};
