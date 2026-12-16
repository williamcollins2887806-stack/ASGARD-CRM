'use strict';
/**
 * Слияние выгрузок FaceKit → нормализованный JSON.
 *   node tools/facekit_normalize.js
 *   node tools/facekit_normalize.js --out=tests/reports/facekit-normalized.json
 */
const fs = require('fs');
const path = require('path');
const XLSX = require('xlsx');
const {
  PATHS, s, mapSite, normalizeName, mapFacekitStatus, parsePrice,
  parseFacekitDate, extractPersonName, personMatchKey, mapCategoryName,
  classifyHistoryMove, canonBrand, isGarbageName,
} = require('./facekit_lib');

function argOut() {
  const a = process.argv.find((x) => x.startsWith('--out='));
  return a ? a.slice(6) : path.join(__dirname, '..', 'tests', 'reports', 'facekit-normalized.json');
}

function sheetRows(filePath) {
  const wb = XLSX.readFile(filePath, { cellDates: false });
  const sheet = wb.Sheets[wb.SheetNames[0]];
  const aoa = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: null, raw: true });
  let headerIdx = -1;
  let headers = [];
  for (let i = 0; i < aoa.length; i++) {
    const row = (aoa[i] || []).map((x) => s(x));
    if (row.includes('Наименование') || (row.includes('ТМЦ') && row.includes('Тип'))) {
      headerIdx = i;
      headers = row;
      break;
    }
  }
  if (headerIdx < 0) throw new Error('header not found: ' + filePath);
  const idx = {};
  headers.forEach((h, i) => { if (h) idx[h] = i; });
  const rows = [];
  for (let i = headerIdx + 1; i < aoa.length; i++) {
    const raw = aoa[i] || [];
    const get = (name) => (idx[name] != null ? raw[idx[name]] : null);
    rows.push({ get, raw, idx });
  }
  return { headers, idx, rows, filePath };
}

function loadPositions() {
  const byId = new Map();
  const sources = [];
  for (const fp of PATHS.positions) {
    if (!fs.existsSync(fp)) {
      console.warn('skip missing', fp);
      continue;
    }
    const { rows } = sheetRows(fp);
    let n = 0;
    for (const { get } of rows) {
      const idRaw = get('ID');
      if (idRaw == null || idRaw === '') continue;
      const facekitId = Number(idRaw);
      if (!Number.isFinite(facekitId)) continue;
      const nameRaw = s(get('Наименование'));
      const brand = canonBrand(get('Бренд'));
      const nm = normalizeName(nameRaw, brand);
      const warehouse = s(get('Склад'));
      const site = mapSite(warehouse);
      const statusRaw = s(get('Статус'));
      const responsible = s(get('Ответственный'));
      const mapped = mapFacekitStatus({ status: statusRaw, warehouse, responsible });
      const price = parsePrice(get('Стоимость'));
      const qr = s(get('QR-код'));
      const cat = s(get('Товарная категория') || get('Категория'));
      const unit = s(get('Ед. изм')) || 'шт';
      const qty = Number(get('Кол-во') || 1) || 1;
      const invNo = s(get('№'));
      const row = {
        facekit_id: facekitId,
        name_raw: nameRaw,
        name_canonical: nm.ok ? nm.canonical : nameRaw,
        name_ok: nm.ok,
        name_reason: nm.reason,
        name_review: !!nm.review,
        brand: brand || null,
        category_facekit: cat || null,
        category_crm: mapCategoryName(cat),
        unit,
        qty,
        warehouse_raw: warehouse || null,
        location_site: site.site,
        location_label: site.label || null,
        location_note: site.note || null,
        project: s(get('Проект')) || null,
        inventory_no: invNo || null,
        purchase_price: price,
        status_raw: statusRaw || null,
        status: mapped.status,
        status_reason: mapped.reason,
        responsible_raw: responsible || null,
        responsible_name: extractPersonName(responsible) || null,
        responsible_key: personMatchKey(responsible) || null,
        qr: qr || null,
        comment: s(get('Комментарий')) || null,
        source_file: path.basename(fp),
      };
      const prev = byId.get(facekitId);
      if (!prev) {
        byId.set(facekitId, row);
        n++;
      } else {
        // merge: fill empties from newer file
        for (const k of Object.keys(row)) {
          if ((prev[k] == null || prev[k] === '') && row[k] != null && row[k] !== '') prev[k] = row[k];
        }
        if (!prev.purchase_price && row.purchase_price) prev.purchase_price = row.purchase_price;
        if (!prev.qr && row.qr) prev.qr = row.qr;
        if (prev.location_site === 'unknown' && row.location_site !== 'unknown') {
          prev.location_site = row.location_site;
          prev.location_label = row.location_label;
          prev.location_note = row.location_note;
          prev.warehouse_raw = row.warehouse_raw;
        }
        prev.source_file = prev.source_file + '+' + path.basename(fp);
      }
    }
    sources.push({ file: path.basename(fp), rows: n });
  }
  return { byId, sources };
}

function loadHistory() {
  const fp = PATHS.history;
  if (!fs.existsSync(fp)) throw new Error('history missing: ' + fp);
  const { rows } = sheetRows(fp);
  const out = [];
  for (const { get } of rows) {
    const idRaw = get('ID');
    if (idRaw == null || idRaw === '') continue;
    const moveId = Number(String(idRaw).trim());
    if (!Number.isFinite(moveId)) continue;
    const tmcId = Number(String(get('ID ТМЦ') || '').trim());
    const type = s(get('Тип'));
    const nameRaw = s(get('ТМЦ'));
    const brand = canonBrand(get('Бренд'));
    const nm = normalizeName(nameRaw, brand);
    const fromWh = s(get('Со склада'));
    const toWh = s(get('На склад'));
    const row = {
      move_id: moveId,
      facekit_id: Number.isFinite(tmcId) ? tmcId : null,
      name_raw: nameRaw,
      name_canonical: nm.ok ? nm.canonical : nameRaw,
      name_ok: nm.ok,
      name_review: !!nm.review,
      brand: brand || null,
      qty: Number(get('Кол-во') || 1) || 1,
      unit: s(get('Ед. изм')) || 'шт',
      inv_no: s(get('Номер')) || null,
      type,
      from_person_raw: s(get('С кого')) || null,
      to_person_raw: s(get('Кому')) || null,
      from_person_name: extractPersonName(get('С кого')) || null,
      to_person_name: extractPersonName(get('Кому')) || null,
      from_person_key: personMatchKey(get('С кого')) || null,
      to_person_key: personMatchKey(get('Кому')) || null,
      from_wh: fromWh || null,
      to_wh: toWh || null,
      from_site: mapSite(fromWh).site,
      to_site: mapSite(toWh).site,
      from_status: s(get('Со статуса')) || null,
      to_status: s(get('На статус')) || null,
      started_at: parseFacekitDate(get('Дата начала')),
      finished_at: parseFacekitDate(get('Дата завершения')),
      status: s(get('Статус')) || null,
      comment_from: s(get('Комментарий передающего')) || null,
      comment_to: s(get('Комментарий принимающего')) || null,
      category_facekit: s(get('Категория')) || null,
      purchase_price: parsePrice(get('Стоимость')),
    };
    row.kind = classifyHistoryMove({
      type: row.type,
      from_wh: row.from_wh,
      to_wh: row.to_wh,
      from_status: row.from_status,
      to_status: row.to_status,
      from_person: row.from_person_raw,
      to_person: row.to_person_raw,
    });
    out.push(row);
  }
  out.sort((a, b) => String(a.started_at || '').localeCompare(String(b.started_at || '')) || a.move_id - b.move_id);
  return out;
}

function main() {
  const { byId, sources } = loadPositions();
  const positions = [...byId.values()].sort((a, b) => a.facekit_id - b.facekit_id);
  const history = loadHistory();

  const garbage = positions.filter((p) => !p.name_ok || isGarbageName(p.name_raw));
  const review = positions.filter((p) => p.name_review);
  const materials = history.filter((h) => h.type === 'MATERIALS');
  const materialsNames = new Map();
  for (const m of materials) {
    if (!m.name_ok) continue;
    const k = m.name_canonical.toLowerCase();
    if (!materialsNames.has(k)) {
      materialsNames.set(k, {
        name_canonical: m.name_canonical,
        name_raw: m.name_raw,
        brand: m.brand,
        unit: m.unit,
        category_facekit: m.category_facekit,
        location_site: m.to_site !== 'unknown' ? m.to_site : m.from_site,
        purchase_price: m.purchase_price,
        moves: [],
      });
    }
    const g = materialsNames.get(k);
    if (!g.purchase_price && m.purchase_price) g.purchase_price = m.purchase_price;
    g.moves.push(m.move_id);
  }

  const renameMap = {};
  for (const p of positions) {
    if (p.name_raw !== p.name_canonical) renameMap[p.name_raw] = p.name_canonical;
  }

  const summary = {
    positions_total: positions.length,
    positions_garbage: garbage.length,
    positions_review: review.length,
    positions_with_price: positions.filter((p) => p.purchase_price).length,
    positions_by_status: countBy(positions, (p) => p.status),
    positions_by_site: countBy(positions, (p) => p.location_site),
    history_total: history.length,
    history_by_kind: countBy(history, (h) => h.kind),
    history_by_status: countBy(history, (h) => h.status),
    materials_rows: materials.length,
    materials_unique: materialsNames.size,
    sources,
  };

  const payload = {
    generated_at: new Date().toISOString(),
    summary,
    rename_map: renameMap,
    garbage: garbage.map((g) => ({ facekit_id: g.facekit_id, name_raw: g.name_raw })),
    review: review.slice(0, 200).map((r) => ({
      facekit_id: r.facekit_id, name_raw: r.name_raw, name_canonical: r.name_canonical,
    })),
    positions: positions.filter((p) => p.name_ok),
    history,
    materials: [...materialsNames.values()],
  };

  const out = argOut();
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(payload, null, 2), 'utf8');
  console.log(JSON.stringify(summary, null, 2));
  console.log('wrote', out);
}

function countBy(arr, fn) {
  const o = {};
  for (const x of arr) {
    const k = fn(x) || '';
    o[k] = (o[k] || 0) + 1;
  }
  return o;
}

main();
