/**
 * Сравнить current прод CRM (cash non-worker) с журналом и найти что есть в журнале,
 * но НЕТ в CRM. Учитываем что 7 «mismatch per_diem» уже добавлены.
 */
const fs = require('fs');
const ExcelJS = require('exceljs');

function loadProd() {
  const txt = fs.readFileSync('C:/Users/Nikita-ASGARD/Downloads/prod_cash_now.csv', 'utf8').trim().split('\n');
  txt.shift();
  const rows = [];
  for (const ln of txt) {
    const parts = ln.split(';');
    if (parts.length < 6) continue;
    const [id, date, amount, sup, ...rest] = parts;
    const st = rest.pop();
    const description = rest.join(';');
    rows.push({ id: Number(id), date, amount: parseFloat(amount), supplier: sup, description, st, matched: false });
  }
  return rows;
}

async function loadJournalCandidates() {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(String.raw`C:\Users\Nikita-ASGARD\Downloads\КАО Азот Финотчёт СВОДНЫЙ на 04.06.2026.xlsx`);
  const ws = wb.getWorksheet('Журнал');
  const rows = [];
  ws.eachRow({ includeEmpty: true }, (row) => {
    const a = [];
    row.eachCell({ includeEmpty: true }, (c) => {
      let v = c.value;
      if (v && typeof v === 'object' && 'text' in v) v = v.text;
      if (v && typeof v === 'object' && 'result' in v) v = v.result;
      a.push(v == null ? null : v);
    });
    rows.push(a);
  });
  let hdr = -1;
  for (let i = 0; i < rows.length; i++) if (rows[i] && rows[i][0] === '№') { hdr = i; break; }
  const data = rows.slice(hdr + 1);
  // Был «Выплаты бригаде», теперь после переименования — Суточные/ЗП/Премии/Прочие выплаты
  const SKIP = new Set([
    'Выплаты бригаде', 'Суточные', 'ЗП', 'Премии', 'Прочие выплаты',
    'Получено от самозанятого', 'Пополнение через ReStaff',
    'Взнос личных средств', 'Возврат личных средств',
  ]);
  const parseDate = (s) => {
    if (!s) return null;
    if (s instanceof Date) return s.toISOString().slice(0, 10);
    const m = String(s).match(/^(\d{2})\.(\d{2})\.(\d{4})/);
    return m ? `${m[3]}-${m[2]}-${m[1]}` : null;
  };
  const cands = [];
  for (const row of data) {
    if (!row || !row[0]) continue;
    const typ = String(row[2] || '');
    if (!typ.includes('РАСХОД')) continue;
    const cat = String(row[4] || '');
    if (SKIP.has(cat)) continue;
    const recip = String(row[5] || '');
    const desc = String(row[6] || '');
    if (recip.toLowerCase().includes('андросов') &&
        (desc.toLowerCase().includes('crm') || desc.toLowerCase().includes('возврат') || desc.toLowerCase().includes('вложен'))) continue;
    const amount = Math.abs(Number(row[3]) || 0);
    if (amount <= 0) continue;
    cands.push({ num: row[0], date: parseDate(row[1]), category: cat,
      recipient: recip, description: desc, amount });
  }
  return cands;
}

(async () => {
  const prod = loadProd();
  const cands = await loadJournalCandidates();
  console.log(`Prod cash non-worker: ${prod.length}, сумма: ${prod.reduce((s,p)=>s+p.amount,0).toFixed(2)}`);
  console.log(`Journal candidates: ${cands.length}, сумма: ${cands.reduce((s,c)=>s+c.amount,0).toFixed(2)}`);

  // Мэтчим: amount ±10 ₽, date ±3 дня
  for (const c of cands) {
    let best = null, bestDiff = Infinity;
    for (const p of prod) {
      if (p.matched) continue;
      if (Math.abs(p.amount - c.amount) > 10) continue;
      const dd = Math.abs((new Date(p.date) - new Date(c.date)) / 86400000);
      if (dd > 3) continue;
      if (dd < bestDiff) { best = p; bestDiff = dd; }
    }
    if (best) { best.matched = true; c.matched_to = best; }
  }

  const missingInCrm = cands.filter(c => !c.matched_to);
  const extraInCrm = prod.filter(p => !p.matched);

  console.log();
  console.log('=== В журнале есть, в CRM НЕТ (' + missingInCrm.length + ') ===');
  let sumMissing = 0;
  for (const c of missingInCrm) {
    sumMissing += c.amount;
    console.log(`  #${c.num} ${c.date} ${c.amount.toString().padStart(10)} ₽ [${c.category}] ${c.recipient.substring(0,25).padEnd(25)} | ${c.description.substring(0,55)}`);
  }
  console.log(`Сумма: ${sumMissing.toFixed(2)} ₽`);

  console.log();
  console.log('=== В CRM есть, в журнале НЕТ (' + extraInCrm.length + ') ===');
  let sumExtra = 0;
  for (const p of extraInCrm) {
    sumExtra += p.amount;
    console.log(`  CRM #${p.id} ${p.date} ${p.amount.toString().padStart(10)} ₽ [${p.st}] ${p.supplier.substring(0,25).padEnd(25)} | ${p.description.substring(0,55)}`);
  }
  console.log(`Сумма: ${sumExtra.toFixed(2)} ₽`);
})();
