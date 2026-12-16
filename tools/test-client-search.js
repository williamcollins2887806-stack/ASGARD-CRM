'use strict';
/**
 * ЖИВОЙ ТЕСТ поиска контрагента (без записи в БД).
 *
 * Проверяет три сценария:
 *  1. Обычное название + город (то, что было раньше).
 *  2. Общее название + предмет («кабель») — должно сузить выбор.
 *  3. Название + телефон — самый точный.
 *
 * Запуск на сервере: node tools/test-client-search.js
 */

const link = require('/var/www/asgard-crm/src/services/call-client-link');
const ai = require('/var/www/asgard-crm/src/services/ai-provider');
const dadata = require('/var/www/asgard-crm/src/services/dadata');

async function main() {
  if (typeof ai._loadKeysFromDB === 'function') {
    try { await ai._loadKeysFromDB(); } catch (_) {}
  }

  const cases = [
    {
      label: '1. Название + город (базовый сценарий)',
      card: { company_name: 'Ямал Дорстрой', city: 'Новый Уренгой' },
    },
    {
      label: '2. Название + предмет (кабель)',
      card: { company_name: 'Спектр', offer: 'кабель', city: 'Сургут' },
    },
    {
      label: '3. Название + телефон',
      card: { company_name: 'Ансервис', phone: '+7 926 243-85-52' },
    },
  ];

  for (const c of cases) {
    console.log('\n=== ' + c.label + ' ===');
    console.log('карточка:', JSON.stringify(c.card));
    try {
      const r = await link.findInnViaWeb(c.card);
      if (!r) {
        console.log('  результат: не найдено');
      } else {
        console.log('  ИНН:', r.inn);
        console.log('  организация:', r.org && r.org.name);
        console.log('  адрес:', r.org && r.org.address);
        console.log('  каким запросом:', r.search_kind);
        console.log('  регион проверен:', r.region_checked);
        console.log('  телефон совпал:', r.phone_hit);
      }
    } catch (e) {
      console.log('  ОШИБКА:', e.message);
    }
  }

  console.log('\n=== проверка DaData: отдаёт ли телефоны ===');
  try {
    const org = await dadata.resolveByInn('0273955137');
    console.log('  ИНН 0273955137:', org && org.name);
    console.log('  phone:', org && org.phone);
    console.log('  phones:', org && JSON.stringify(org.phones));
  } catch (e) {
    console.log('  ОШИБКА:', e.message);
  }

  process.exit(0);
}

main().catch((e) => { console.error(e); process.exit(1); });
