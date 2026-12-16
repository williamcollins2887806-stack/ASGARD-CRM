'use strict';

const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..', '..');

/** Плейсхолдеры в квадратных скобках — в Word не ломаются как {{...}} */
module.exports = {
  VERSION: 'v1.2-DRAFT',
  DRAFT_MARK: 'DRAFT для согласования юриста (вычитан)',
  FULL_NAME: 'Общество с ограниченной ответственностью «АСГАРД-Сервис»',
  SHORT_NAME: 'ООО «Асгард-Сервис»',
  INN: '7736244785',
  KPP: '770101001',
  OGRN: '1157746388128',
  ADDRESS: '105082, г. Москва, ул. Большая Почтовая, д. 55/59, стр. 1, пом. 37',
  FACT_ADDRESS: 'г. Москва, ул. Большая Почтовая, д. 55/59, стр. 1, этаж 6, офис 655',
  PHONE: '+7 (499) 322-30-62',
  EMAIL: 'info@asgard-service.com',
  SITE: 'https://asgard-service.com',
  DIRECTOR: 'Кудряшов Олег Сергеевич',
  DIRECTOR_SHORT: 'Кудряшов О.С.',
  LOGO_PATH: path.join(ROOT, '.deploy', 'obs-tpl', 'logo_only2.png'),
  OUT_ROOT: path.join(ROOT, 'docs', 'offers-pack-2026'),
  PLACEHOLDERS: {
    FIO: '[ФИО]',
    BIRTH: '[ДАТА_РОЖДЕНИЯ]',
    PASSPORT: '[ПАСПОРТ]',
    PHONE: '[ТЕЛЕФОН]',
    STATUS: '[СТАТУС]',
    OBJECT: '[ОБЪЕКТ]',
    OBJECT_ADDR: '[АДРЕС_ОБЪЕКТА]',
    RATE: '[СТАВКА]',
    SCHEDULE: '[РЕЖИМ_ДОСТУПА_ИЛИ_ГРАФИК]',
    START: '[ДАТА_НАЧАЛА]',
    END: '[ДАТА_ОКОНЧАНИЯ]',
    VERSION: '[ВЕРСИЯ_ТЕКСТА]',
    AMOUNT: '[СУММА_ПО_ДОГОВОРУ]',
    PREMIUM_PCT: '[ПРОЦЕНТ_ПО_ПОЛОЖЕНИЮ_ПРЕМИРОВАНИЯ_НЕ_БОЛЕЕ_20]',
    AGENCY: '[АГЕНТСТВО]',
    CONTRACT_NO: '[ДОГОВОР_N]',
    CONTRACT_DATE: '[ДАТА_ДОГОВОРА]',
  },
};
