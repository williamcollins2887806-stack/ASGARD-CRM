const fs = require('fs');
const ExcelJS = require('exceljs');

const PROD_CSV = 'C:/Users/Nikita-ASGARD/Downloads/prod_we.csv';
const JOURNAL = String.raw`C:\Users\Nikita-ASGARD\Downloads\КАО Азот Финотчёт СВОДНЫЙ на 04.06.2026.xlsx`;

function loadProd() {
  const txt = fs.readFileSync(PROD_CSV, 'utf8').trim().split('\n');
  txt.shift();
  const rows = [];
  for (const ln of txt) {
    const parts = ln.split(';');
    if (parts.length < 8) continue;
    const [id, date, category, amount, sup, ...rest] = parts;
    const lastTwo = rest.slice(-2);
    const description = rest.slice(0, -2).join(';');
    rows.push({ id: Number(id), date, category, amount: parseFloat(amount),
      supplier: String(sup || '').replace(/^"|"$/g, ''),
      description: String(description || '').replace(/^"|"$/g, ''),
      source_table: lastTwo[0], payment_method: lastTwo[1], matched: false });
  }
  return rows;
}

async function loadJournal() {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(JOURNAL);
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
  const SKIP = new Set(['Выплаты бригаде', 'Получено от самозанятого', 'Пополнение через ReStaff',
    'Взнос личных средств', 'Возврат личных средств']);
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
  const cands = await loadJournal();
  const matches = [];
  for (const c of cands) {
    let best = null, bestDiff = Infinity;
    for (const p of prod) {
      if (p.matched) continue;
      if (Math.abs(p.amount - c.amount) > 10) continue;
      const dd = Math.abs((new Date(p.date) - new Date(c.date)) / 86400000);
      if (dd > 3) continue;
      if (dd < bestDiff) { best = p; bestDiff = dd; }
    }
    if (best) { best.matched = true; matches.push({ c, p: best, dd: bestDiff }); }
  }
  console.log('=== ВСЕ 29 ДУБЛЕЙ (пропустили, не вносили) ===');
  console.log('Журнал → Прод (date diff)\n');
  for (const m of matches) {
    const sameDate = m.dd === 0 ? '✓' : `Δ${m.dd}д`;
    console.log(`#${m.c.num.toString().padStart(3)} ${m.c.date} ${m.c.amount.toString().padStart(10)} ₽ ${sameDate.padStart(4)} → Прод #${m.p.id} ${m.p.date} [${m.p.category}] ${m.p.description.substring(0,60)}`);
  }
  console.log(`\nИтого 29 дублей на ${matches.reduce((s,m)=>s+m.c.amount,0).toLocaleString('ru-RU')} ₽`);

  // Новые
  const newOnes = cands.filter(c => !matches.find(m => m.c === c));
  console.log('\n\n=== ВСЕ 97 НОВЫХ (залиты на прод) ===');
  console.log('Дата       Сумма       Категория журнала         Получатель             Описание\n');
  for (const n of newOnes) {
    console.log(`${n.date} ${n.amount.toString().padStart(11)} ₽  [${n.category.padEnd(22)}] ${n.recipient.substring(0,22).padEnd(22)} | ${n.description.substring(0,50)}`);
  }
  console.log(`\nИтого 97 новых на ${newOnes.reduce((s,n)=>s+n.amount,0).toLocaleString('ru-RU')} ₽`);
})();
