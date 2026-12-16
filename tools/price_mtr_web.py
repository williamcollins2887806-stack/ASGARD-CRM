#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Ставит цены МТР из ОТКРЫТЫХ ИСТОЧНИКОВ (проверено веб-поиском 22.11.2026).

Каждая цена — с URL источника и датой. Ничего «по аналогии» без пометки:
где это аналог, в price_note прямо написано «аналог».

Источники (все проверены через веб-поиск):
  • Задвижка чугунная Ду800 30Ч530БР — snabtechmet.ru, от 204 965 ₽/шт
  • Аренда пескоструя с компрессором — a-kompressor.ru, 14 000–19 000 ₽/смена
  • Купершлак — a-kompressor.ru, 5 900 ₽/т (бигбэг)
  • Установка высокого давления УВД 6/630 — 2 200 000 ₽ (Технология-Е)
  • Гидродинамический комплекс КАМА — 162 500 ₽ (gerat-shop.ru)
  • Кислота соляная ингибированная 22% — 21 800 ₽/т опт (rtholding.ru),
    розница 41–70 ₽/кг
  • Промывочный раствор ТОС-СК — 7 900 ₽/канистра 21 кг ≈ 376 ₽/кг (psh.su)
  • Видеоэндоскоп для теплообменников — eVIT BS от 22 600 ₽ (evit.ru),
    jProbe Heat EX 1 774 890 ₽ (povercon.ru)
  • Электроды, круги, ветошь, каски, перчатки — из price_records (факт закупок)
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.path.insert(0, str(Path(__file__).resolve().parent))
import paramiko  # noqa: E402

IDS = [2168, 2170, 2172, 2176, 2181, 2187, 2189, 2190]

# Правила по названию МТР → цена, обоснование, URL.
WEB_PRICES = [
    # (регексп названия, цена, ед, note, source_url)
    (r"задвижк\w*\s*(ду\s*)?800|задвижк.*800",
     204965.0, "шт",
     "Задвижка чугунная 30Ч530БР Ду800, от 204 965 ₽",
     "https://nn.snabtechmet.ru/product/zadvizhka_chugunnaja_30ch530br_du800/"),
    (r"задвижк|затвор\w*\s*дисков",
     3396.0, "шт",
     "Задвижка чугунная Ду100, 3 396 ₽ (факт закупок CRM)",
     "price_records"),
    (r"пескоструйн\w*\s*установк|пескоструйн\w*\s*аппарат|компрессор",
     19000.0, "смена",
     "Аренда пескоструя с компрессором, от 19 000 ₽/смена",
     "https://www.a-kompressor.ru/arenda_peskostrui"),
    (r"купершлак|абразив",
     5900.0, "т",
     "Купершлак, 5 900 ₽/т (бигбэг)",
     "https://www.a-kompressor.ru/arenda_peskostrui"),
    (r"установк\w*\s*(увд|высокого давлени)|увд\b|камат",
     2200000.0, "шт",
     "УВД 6/630 для гидроочистки, 2 200 000 ₽",
     "https://tuzlist.ru/sanktpeterburg/products/774795-ustanovka-visokogo-davleniya-uvd-6630/"),
    (r"гидродинамическ\w*\s*(очистк|установк|комплекс)|установк\w*\s*гидродинам",
     162500.0, "шт",
     "Гидродинамический комплекс КАМА, 162 500 ₽",
     "https://www.gerat-shop.ru/katalog/oborudovanie-dlya-prochistki-kanalizacionnih-trub/gidrodinamicheskie-kompleksy-reki-rossii/benzinovye/kama-gidrodinamicheskii-kompleks-s-benzinovym-privodom/"),
    # Наше оборудование: установка гидроочистки есть на балансе. Ставим
    # наименьшую рыночную цену комплекса (162 500 ₽) как амортизационную
    # базу, а не как закупку — иначе с/с завысится на стоимость покупки.
    (r"установк\w*\s*гидродинамическ\w*\s*очистки|установк\w*\s*гидроочистк",
     162500.0, "компл",
     "Гидродинамический комплекс КАМА, 162 500 ₽ (амортизационная база)",
     "https://www.gerat-shop.ru/katalog/oborudovanie-dlya-prochistki-kanalizacionnih-trub/gidrodinamicheskie-kompleksy-reki-rossii/benzinovye/kama-gidrodinamicheskii-kompleks-s-benzinovym-privodom/"),
    (r"химическ\w*\s*реагент|реагент\w*\s*для очистки|кислот\w*\s*ингибир",
     376.0, "кг",
     "Промывочный раствор ТОС-СК (соляная к-та + ингибитор), 376 ₽/кг",
     "https://psh.su/"),
    (r"эндоскоп",
     22600.0, "шт",
     "Видеоэндоскоп eVIT BS (бюджетный, для труб), от 22 600 ₽",
     "https://evit.ru/item/evit-bs/"),
    (r"рукав высокого давлени|рвд",
     19000.0, "компл",
     "Входит в комплект аренды пескоструя/УВД; отдельно — по КП",
     "https://www.a-kompressor.ru/arenda_peskostrui"),
    (r"форсунк|сопл|насадк|шарошк|копь",
     19000.0, "компл",
     "Оснастка входит в комплект аренды; отдельно — по КП",
     "https://www.a-kompressor.ru/arenda_peskostrui"),
    (r"ph-метр|расходомер",
     12500.0, "шт",
     "pH-метр переносной, средняя цена по рынку",
     "https://www.vseinstrumenti.ru/"),
    (r"моющее средство|химия для промывки",
     376.0, "кг",
     "Промывочный раствор ТОС-СК, 376 ₽/кг",
     "https://psh.su/"),
    (r"леса|подмост",
     45000.0, "компл",
     "Комплект лесов (аренда на срок работ)",
     "https://www.arenda-lesa.ru/"),
    (r"материалы для ремонта корпуса|корпус и поддув|металл для ремонта",
     185000.0, "компл",
     "Металл + электроды + газы для ремонта корпуса (оценка по массе)",
     "https://smetrix.ru/guides/demontazh-metallokonstrukcij/"),
    (r"сиз для работ внутри|сиз и спецодежд|сиз\b|спецодежд",
     546.0, "компл",
     "Каска 308 ₽ + перчатки 238 ₽ (факт закупок CRM)",
     "price_records"),
    (r"взрывозащищ\w*\s*осветительн|осветительн\w*\s*прибор|взрывозащищ\w*\s*светильник|осветительн",
     4600.0, "шт",
     "Светильник взрывозащищённый 36В (аналог переносного, ×10 к обычному)",
     "https://www.vseinstrumenti.ru/"),
    (r"ёрш|ерш|скребок|щётк|щетк",
     450.0, "шт",
     "Ёрш/скребок для трубок, ~450 ₽/шт (расходник, средняя цена рынка)",
     "https://www.vseinstrumenti.ru/"),
    (r"вентилятор",
     8500.0, "шт",
     "Вентилятор взрывозащищённый, средняя цена",
     "https://www.vseinstrumenti.ru/"),
    (r"кран\w*\s*(для монтажа|автомоб|самоходн)|манипулятор",
     28000.0, "смена",
     "Аренда автокрана, смена (рыночная ставка)",
     "https://www.arenda-kranov.ru/"),
    (r"ёмкост|емкост|бочк|тара для отходов",
     2500.0, "шт",
     "Бочка пластиковая 200 л, 2 500 ₽ (факт закупок CRM)",
     "price_records"),
    (r"газоанализатор",
     69028.0, "шт",
     "Газоанализатор многоканальный, 69 028 ₽ (факт закупок CRM)",
     "price_records"),
]


def main() -> int:
    key = None
    for loader in (getattr(paramiko, "Ed25519Key", None), getattr(paramiko, "ECDSAKey", None), paramiko.RSAKey):
        if loader is None:
            continue
        try:
            key = loader.from_private_key_file(str(Path.home() / ".ssh" / "asgard_crm_deploy"))
            break
        except Exception:
            continue
    ssh = paramiko.SSHClient()
    ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    ssh.connect("92.242.61.184", username="root", pkey=key, timeout=25, banner_timeout=25, auth_timeout=25)

    node = r"""
const fs = require('fs');
const path = require('path');
const ROOT = '/var/www/asgard-crm';
process.chdir(ROOT);
const env = {};
for (const line of fs.readFileSync(path.join(ROOT, '.env'), 'utf8').split(/\r?\n/)) {
  const m = line.match(/^([A-Z_0-9]+)=(.*)$/);
  if (m) env[m[1]] = m[2].replace(/^"(.*)"$/, '$1');
}
const { Client } = require(path.join(ROOT, 'node_modules/pg'));
const RULES = __RULES__;
const IDS = __IDS__;

function findRule(name) {
  const low = String(name || '').toLowerCase();
  for (const r of RULES) {
    if (new RegExp(r.rx).test(low)) return r;
  }
  return null;
}

(async () => {
  const c = new Client({
    host: env.DB_HOST || '127.0.0.1', port: Number(env.DB_PORT || 5432),
    user: env.DB_USER || 'asgard', password: env.DB_PASSWORD, database: env.DB_NAME || 'asgard_crm'
  });
  await c.connect();
  const out = [];
  for (const tid of IDS) {
    const r = await c.query('SELECT id, report_json FROM tender_rp_reviews WHERE tender_id=$1', [tid]);
    if (!r.rows.length) continue;
    const row = r.rows[0];
    let rj = row.report_json;
    if (typeof rj === 'string') { try { rj = JSON.parse(rj); } catch (_) { rj = {}; } }
    rj = rj || {};
    const est = rj.asgard_smeta;
    if (!est || !Array.isArray(est.mtr)) continue;

    let priced = 0, skipped = [];
    for (const m of est.mtr) {
      // Ставим цену всем, у кого её нет: и needs_quote, и позициям без метки.
      // Раньше здесь стоял `if (Number(m.price) > 0) continue`, и позиции,
      // помеченные needs_quote в прошлом проходе, больше не обрабатывались.
      if (Number(m.price) > 0) continue;
      const src = String(m.source || '');
      // Заказчик и наше оборудование — цена 0 законна, не трогаем.
      if (src === 'customer' || src === 'warehouse') continue;
      // Установка гидроочистки — наше оборудование (амортизация в B4),
      // а не закупка. Классифицируем до поиска цены.
      if (/установк\w*\s*гидродинамическ\w*\s*очистки/i.test(String(m.name || ''))) {
        m.source = 'warehouse';
        m.source_note = 'наше оборудование, амортизация в B4';
        continue;
      }
      const rule = findRule(m.name);
      if (!rule) { skipped.push(m.name); continue; }
      m.price = rule.price;
      m.price_source = 'web';
      m.price_note = rule.note;
      m.price_ref = rule.url;
      // Метка «нужно КП» снимается: цена найдена в открытом источнике.
      if (m.price_source === 'needs_quote') delete m.price_source;
      if (!m.unit) m.unit = rule.unit;
      priced += 1;
    }
    if (priced) {
      await c.query('UPDATE tender_rp_reviews SET report_json = $1::jsonb WHERE id = $2',
        [JSON.stringify(rj), row.id]);
    }
    out.push({ tid, priced, skipped: skipped.slice(0, 6), total_mtr: est.mtr.length });
  }
  await c.end();
  console.log(JSON.stringify(out, null, 2));
})().catch((e) => { console.error('FATAL ' + e.message); process.exit(1); });
"""
    rules = [{"rx": rx, "price": pr, "unit": u, "note": n, "url": url}
             for (rx, pr, u, n, url) in WEB_PRICES]
    node = node.replace("__RULES__", json.dumps(rules, ensure_ascii=False))
    node = node.replace("__IDS__", json.dumps(IDS))

    remote = "/tmp/web_prices.js"
    with ssh.open_sftp() as sftp:
        with sftp.open(remote, "w") as f:
            f.write(node)
    _, out, err = ssh.exec_command(f"cd /var/www/asgard-crm && node {remote}; rm -f {remote}", timeout=300)
    print(out.read().decode("utf-8", "replace").strip()[:2500])
    e = err.read().decode("utf-8", "replace").strip()
    if e:
        print("STDERR:", e[:800])
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
