-- V510: опросные листы Асгард-Сервис.
--
-- ЗАЧЕМ. Перед сметой нужно собрать вводные по объекту: среду, объёмы,
-- условия доступа, сроки. У заказчика есть 20 готовых форм по услугам
-- (20 листов, 56-75 вопросов в каждом). Встраиваем их в CRM: лист живёт
-- в заявке, ИИ заполняет по разговору, клиенту уходит письмом.
--
-- ПОЧЕМУ ОТДЕЛЬНАЯ ТАБЛИЦА, А НЕ JSONB В pre_tender_requests:
-- у одного листа есть история (черновик -> заполнен -> отправлен клиенту ->
-- вернулся), конфликты «человек vs ИИ», и лист привязан к конкретному
-- звонку. Это не одно поле, а сущность.
--
-- ВАЖНО ПРО МИГРАЦИИ: здесь только DDL. Никаких UPDATE по конкретным
-- звонкам/заявкам — такой блок уже однажды затёр ручную правку (V491,
-- инцидент 20.11.2026). Данные наполняет отдельный идемпотентный сидер.

-- ── Шаблоны листов ────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS questionnaire_templates (
  id            SERIAL PRIMARY KEY,
  code          VARCHAR(8)  NOT NULL UNIQUE,     -- '01'..'20'
  title         VARCHAR(300) NOT NULL,
  purpose       TEXT,
  -- blocks: [{index,title,note,prio,items:[{qid,text,kind,options?,table?,rows?}]}]
  blocks        JSONB NOT NULL DEFAULT '[]'::jsonb,
  -- Растёт при изменении СТРУКТУРЫ (добавили/убрали вопрос). Текст можно
  -- править без роста версии: ответы лежат по qid и не теряются.
  version       INTEGER NOT NULL DEFAULT 1,
  structure_sha256 CHAR(64),
  is_active     BOOLEAN NOT NULL DEFAULT true,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ
);

COMMENT ON COLUMN questionnaire_templates.blocks IS
  'Вопросы листа. qid стабилен: ответы в questionnaire_fills.answers ключуются им.';
COMMENT ON COLUMN questionnaire_templates.version IS
  'Версия структуры. Отличается от версии заполнения: старые ответы не ломаются.';

-- ── Заполнения ────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS questionnaire_fills (
  id               SERIAL PRIMARY KEY,
  template_code    VARCHAR(8)  NOT NULL REFERENCES questionnaire_templates(code),
  template_version INTEGER     NOT NULL DEFAULT 1,

  -- К чему привязан лист. Заявка может появиться позже звонка, поэтому
  -- pre_tender_id допускает NULL: лист создаётся по звонку, привязка — потом.
  pre_tender_id    INTEGER REFERENCES pre_tender_requests(id) ON DELETE CASCADE,
  call_id          INTEGER REFERENCES call_history(id) ON DELETE SET NULL,

  -- Ответы: {qid: value}. Пустое поле = ключа нет либо пустая строка.
  answers          JSONB NOT NULL DEFAULT '{}'::jsonb,
  -- Что ИИ ПРЕДЛАГАЕТ там, где расходится с человеком: {qid: {value, quote}}.
  -- Не применяется автоматически — ждёт решения оператора.
  ai_suggested     JSONB NOT NULL DEFAULT '{}'::jsonb,
  -- Что ИИ заполнил сам (пустые поля): {qid: {value, quote, at}}.
  ai_filled        JSONB NOT NULL DEFAULT '{}'::jsonb,
  -- Открытые расхождения: [{qid, human, ai, quote, at}]. Для подсветки.
  conflicts        JSONB NOT NULL DEFAULT '[]'::jsonb,

  -- Кто владелец листа. Определяется по последнему говорившему в разговоре,
  -- а не по тому, кто снял трубку (см. questionnaire-owner.js).
  owner_user_id    INTEGER REFERENCES users(id) ON DELETE SET NULL,

  filled_by        INTEGER REFERENCES users(id) ON DELETE SET NULL,
  filled_via       VARCHAR(12),   -- operator | ai | client
  status           VARCHAR(12) NOT NULL DEFAULT 'draft',

  -- Клиентский контур
  sent_to          VARCHAR(255),
  sent_at          TIMESTAMPTZ,
  returned_at      TIMESTAMPTZ,
  file_path        TEXT,

  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ DEFAULT NOW(),

  CONSTRAINT questionnaire_fills_status_check
    CHECK (status IN ('draft', 'complete', 'sent', 'returned', 'cancelled')),
  CONSTRAINT questionnaire_fills_via_check
    CHECK (filled_via IS NULL OR filled_via IN ('operator', 'ai', 'client'))
);

COMMENT ON TABLE questionnaire_fills IS
  'Заполненный опросный лист. Пустое поле = ключа в answers нет; ИИ не выдумывает.';
COMMENT ON COLUMN questionnaire_fills.conflicts IS
  'Расхождения «человек написал X, в разговоре прозвучало Y». Решает оператор.';

-- Один лист на звонок: повторный разбор не должен плодить дубли.
-- Частичный индекс: у листов без звонка (ручное создание) call_id NULL,
-- а NULL в UNIQUE не конфликтует, поэтому обычный UNIQUE тут тоже сработал бы,
-- но частичный дешевле и явнее по смыслу.
CREATE UNIQUE INDEX IF NOT EXISTS questionnaire_fills_call_uniq
  ON questionnaire_fills (call_id) WHERE call_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS questionnaire_fills_pt_idx
  ON questionnaire_fills (pre_tender_id);
CREATE INDEX IF NOT EXISTS questionnaire_fills_status_idx
  ON questionnaire_fills (status);
CREATE INDEX IF NOT EXISTS questionnaire_fills_owner_idx
  ON questionnaire_fills (owner_user_id);

-- ── Быстрый бейдж в канбане ───────────────────────────────────────────
-- Денормализация ради списков: канбан показывает прогресс без JOIN и без
-- разбора JSONB на каждой строке. Значение пишет сервис при сохранении.
ALTER TABLE pre_tender_requests
  ADD COLUMN IF NOT EXISTS questionnaire_status VARCHAR(20),
  ADD COLUMN IF NOT EXISTS questionnaire_code   VARCHAR(8),
  ADD COLUMN IF NOT EXISTS questionnaire_pct    SMALLINT;

COMMENT ON COLUMN pre_tender_requests.questionnaire_status IS
  'draft | complete | sent | returned — зеркало questionnaire_fills.status для канбана.';
COMMENT ON COLUMN pre_tender_requests.questionnaire_pct IS
  'Процент заполнения, 0..100. Считается сервисом, не триггером.';
