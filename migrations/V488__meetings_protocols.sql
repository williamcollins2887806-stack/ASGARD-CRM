-- V488: единый контур встреч и протоколов.
--
-- Что делает:
--   1. protocol_templates  — шаблоны протоколов под сценарии (переговоры, проектное
--                            совещание, собеседование, планёрка, собрание).
--   2. meeting_protocols   — реестр протоколов: из встречи, из Тинга, из текста/файла,
--                            вручную. Один протокол может не иметь встречи вовсе.
--   3. meetings            — ссылки protocol_id / protocol_template_id.
--   4. Backfill            — существующие meeting_minutes / meetings.minutes
--                            превращаются в строки реестра. Идемпотентно.
--
-- Почему отдельная таблица, а не meeting_minutes:
--   meeting_minutes — это ПУНКТЫ конкретного совещания (item_order, ответственный,
--   task_id), к ним привязан гейт AI-протокола Тинга. Протокол из текста не имеет
--   совещания, а «Протоколы» как страница должны видеть всё сразу. Поэтому реестр
--   отдельный, а meeting_minutes остаётся источником пунктов для source='meeting'.
--
-- Все вставки ON CONFLICT: повторный прогон безопасен.

BEGIN;

-- ── 1. Шаблоны протоколов ───────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS protocol_templates (
  id              SERIAL PRIMARY KEY,
  code            VARCHAR(64)  NOT NULL,
  title           VARCHAR(255) NOT NULL,
  kind            VARCHAR(64)  NOT NULL DEFAULT 'custom',
  description     TEXT,
  /* structure_json: { sections: [{ key, title, type, hint, required }] }
     type ∈ text | list | table */
  structure_json  JSONB NOT NULL DEFAULT '{"sections":[]}'::jsonb,
  icon            VARCHAR(16),
  sort_order      INTEGER NOT NULL DEFAULT 100,
  is_active       BOOLEAN NOT NULL DEFAULT true,
  is_system       BOOLEAN NOT NULL DEFAULT false,
  created_by      INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (code)
);

CREATE INDEX IF NOT EXISTS idx_protocol_templates_active
  ON protocol_templates (is_active, sort_order);

COMMENT ON TABLE protocol_templates IS
  'Шаблоны протоколов. structure_json задаёт разделы, по которым ИИ раскладывает текст.';

-- ── 2. Реестр протоколов ────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS meeting_protocols (
  id              SERIAL PRIMARY KEY,
  /* Связи: у протокола может не быть встречи (текст/файл/вручную) */
  meeting_id      INTEGER REFERENCES meetings(id) ON DELETE SET NULL,
  thing_room_id   INTEGER REFERENCES thing_rooms(id) ON DELETE SET NULL,
  template_id     INTEGER REFERENCES protocol_templates(id) ON DELETE SET NULL,
  kind            VARCHAR(64) NOT NULL DEFAULT 'custom',
  source          VARCHAR(16) NOT NULL DEFAULT 'manual',
  status          VARCHAR(16) NOT NULL DEFAULT 'draft',
  title           VARCHAR(500) NOT NULL,
  protocol_no     VARCHAR(64),
  protocol_date   DATE,
  participants_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  /* content_json: { header:{...}, sections:[{key,title,type,items:[{text,assignee,due}]}] } */
  content_json    JSONB NOT NULL DEFAULT '{}'::jsonb,
  content_text    TEXT,
  /* Исходник, из которого собран протокол (текст разговора, расшифровка) */
  source_text     TEXT,
  source_file     VARCHAR(500),
  ai_model        VARCHAR(128),
  ai_raw_json     JSONB,
  docx_path       VARCHAR(500),
  created_by      INTEGER REFERENCES users(id) ON DELETE SET NULL,
  approved_by     INTEGER REFERENCES users(id) ON DELETE SET NULL,
  approved_at     TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT meeting_protocols_source_chk
    CHECK (source IN ('meeting', 'ting', 'text', 'file', 'manual')),
  CONSTRAINT meeting_protocols_status_chk
    CHECK (status IN ('draft', 'ready', 'approved'))
);

CREATE INDEX IF NOT EXISTS idx_meeting_protocols_meeting
  ON meeting_protocols (meeting_id) WHERE meeting_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_meeting_protocols_created
  ON meeting_protocols (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_meeting_protocols_date
  ON meeting_protocols (protocol_date DESC);
CREATE INDEX IF NOT EXISTS idx_meeting_protocols_status
  ON meeting_protocols (status);
CREATE INDEX IF NOT EXISTS idx_meeting_protocols_author
  ON meeting_protocols (created_by);

/* Один протокол на встречу через реестр — не больше одного «основного».
   Не уникальный индекс: у встречи могут быть повторные протоколы (доп. совещание
   по той же карточке), поэтому ограничение мягкое — на уровне кода. */

COMMENT ON TABLE meeting_protocols IS
  'Реестр протоколов встреч. source=meeting|ting — собраны из совещания/Тинга, '
  'text|file — из вставленного текста или файла через ИИ, manual — вручную.';

-- ── 3. Связь встречи ↔ протокол ─────────────────────────────────────────────
ALTER TABLE meetings
  ADD COLUMN IF NOT EXISTS protocol_id INTEGER REFERENCES meeting_protocols(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS protocol_template_id INTEGER REFERENCES protocol_templates(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_meetings_protocol ON meetings (protocol_id) WHERE protocol_id IS NOT NULL;

COMMENT ON COLUMN meetings.protocol_template_id IS
  'Шаблон, выбранный при создании встречи в календаре. По нему собирается протокол.';

-- ── 4. Сид шаблонов по перечню заказчика ────────────────────────────────────
INSERT INTO protocol_templates (code, title, kind, description, icon, sort_order, is_system, structure_json) VALUES
(
  'negotiation',
  'Коммерческие / технические переговоры',
  'negotiation',
  'Встреча с заказчиком или подрядчиком: договорённости, условия, сроки.',
  '🤝', 10, true,
  '{"sections":[
    {"key":"participants","title":"Участники и стороны","type":"table","hint":"Кто присутствовал, организация, должность","required":true},
    {"key":"agenda","title":"Предмет переговоров","type":"text","hint":"Что обсуждали, по какому объекту или договору","required":true},
    {"key":"positions","title":"Позиции сторон","type":"list","hint":"Что заявила каждая сторона: требования, ограничения","required":false},
    {"key":"agreements","title":"Достигнутые договорённости","type":"list","hint":"Конкретные договорённости с формулировками","required":true},
    {"key":"open_questions","title":"Открытые вопросы","type":"list","hint":"Что осталось нерешённым и кто должен ответить","required":false},
    {"key":"assignments","title":"Поручения","type":"table","hint":"Задача, ответственный, срок","required":true}
  ]}'::jsonb
),
(
  'project',
  'Внутреннее совещание по проекту',
  'project',
  'Обсуждение хода работ, проблем и решений по проекту.',
  '🏗️', 20, true,
  '{"sections":[
    {"key":"participants","title":"Участники","type":"table","hint":"Кто присутствовал, роль на проекте","required":true},
    {"key":"status","title":"Статус проекта","type":"text","hint":"Где сейчас работа: этап, готовность, отклонения","required":true},
    {"key":"problems","title":"Проблемы и риски","type":"list","hint":"Что мешает, на что обратить внимание","required":false},
    {"key":"decisions","title":"Принятые решения","type":"list","hint":"Что решили, с обоснованием","required":true},
    {"key":"assignments","title":"Поручения","type":"table","hint":"Задача, ответственный, срок","required":true}
  ]}'::jsonb
),
(
  'interview',
  'Собеседование',
  'interview',
  'Встреча с кандидатом: впечатление, опыт, решение по этапу.',
  '👤', 30, true,
  '{"sections":[
    {"key":"candidate","title":"Кандидат","type":"text","hint":"ФИО, вакансия, кто проводил","required":true},
    {"key":"experience","title":"Опыт и квалификация","type":"list","hint":"Что рассказал: опыт, инструменты, допуски","required":true},
    {"key":"answers","title":"Ответы на ключевые вопросы","type":"list","hint":"Существенные ответы по существу вакансии","required":false},
    {"key":"impression","title":"Впечатление","type":"text","hint":"Оценка мотивации, соответствия, рисков","required":true},
    {"key":"decision","title":"Решение","type":"text","hint":"Приглашаем / отказ / следующий этап и кто решает","required":true},
    {"key":"assignments","title":"Следующие шаги","type":"table","hint":"Действие, ответственный, срок","required":false}
  ]}'::jsonb
),
(
  'standup',
  'Планёрка',
  'standup',
  'Короткая ежедневная встреча: что сделано, что мешает, что дальше.',
  '⚡', 40, true,
  '{"sections":[
    {"key":"participants","title":"Участники","type":"table","hint":"Кто был","required":true},
    {"key":"done","title":"Сделано с прошлой планёрки","type":"list","hint":"По людям или по задачам","required":true},
    {"key":"today","title":"План на сегодня","type":"list","hint":"Что берём в работу","required":true},
    {"key":"blockers","title":"Блокеры","type":"list","hint":"Что мешает и кто снимает","required":false},
    {"key":"notes","title":"Заметки","type":"text","hint":"Всё остальное, что важно передать","required":false}
  ]}'::jsonb
),
(
  'department',
  'Собрание отдела / компании',
  'department',
  'Общее собрание: итоги, объявления, задачи подразделения.',
  '📣', 50, true,
  '{"sections":[
    {"key":"participants","title":"Участники","type":"table","hint":"Кто присутствовал, подразделение","required":true},
    {"key":"agenda","title":"Повестка","type":"list","hint":"Вопросы, которые рассматривались","required":true},
    {"key":"reports","title":"Отчёты и доклады","type":"list","hint":"Кто что доложил, ключевые цифры","required":false},
    {"key":"decisions","title":"Решения","type":"list","hint":"Принятые решения по вопросам повестки","required":true},
    {"key":"announcements","title":"Объявления","type":"list","hint":"Что сообщили всем","required":false},
    {"key":"assignments","title":"Поручения","type":"table","hint":"Задача, ответственный, срок","required":true}
  ]}'::jsonb
)
ON CONFLICT (code) DO NOTHING;

-- ── 5. Backfill: существующие протоколы совещаний → реестр ─────────────────
/* Берём встречи, у которых есть пункты meeting_minutes или итоговый текст
   meetings.minutes, и у которых ещё нет строки реестра. Пункты упаковываем в
   content_json.sections[0].items, итоговый текст — в content_text. */
WITH src AS (
  SELECT
    m.id                AS meeting_id,
    m.title             AS title,
    m.minutes           AS minutes_text,
    m.minutes_approved_at,
    m.organizer_id      AS created_by,
    m.start_time::date  AS protocol_date,
    (m.thing_room_id)   AS thing_room_id,
    COALESCE(
      (SELECT jsonb_agg(
                jsonb_build_object(
                  'text',      mm.content,
                  'type',      mm.item_type,
                  'assignee',  CASE WHEN mm.responsible_user_id IS NOT NULL
                                    THEN (SELECT name FROM users u WHERE u.id = mm.responsible_user_id)
                                    ELSE NULL END,
                  'due',       mm.deadline
                )
                ORDER BY mm.item_order
              )
         FROM meeting_minutes mm
        WHERE mm.meeting_id = m.id),
      '[]'::jsonb
    )                   AS items,
    (SELECT COUNT(*) FROM meeting_minutes mm WHERE mm.meeting_id = m.id) AS item_count
  FROM meetings m
  WHERE m.protocol_id IS NULL
    AND (
      m.minutes IS NOT NULL AND btrim(m.minutes) <> ''
      OR EXISTS (SELECT 1 FROM meeting_minutes mm WHERE mm.meeting_id = m.id)
    )
),
ins AS (
  INSERT INTO meeting_protocols (
    meeting_id, thing_room_id, kind, source, status, title, protocol_date,
    participants_json, content_json, content_text, created_by, approved_at
  )
  SELECT
    s.meeting_id,
    s.thing_room_id,
    'meeting',
    CASE WHEN s.thing_room_id IS NOT NULL THEN 'ting' ELSE 'meeting' END,
    CASE WHEN s.minutes_approved_at IS NOT NULL THEN 'approved' ELSE 'ready' END,
    COALESCE(NULLIF(btrim(s.title), ''), 'Протокол встречи'),
    s.protocol_date,
    COALESCE(
      (SELECT jsonb_agg(jsonb_build_object(
                'name', u.name, 'role', u.role,
                'rsvp', mp.rsvp_status, 'attended', mp.attended)
                ORDER BY u.name)
         FROM meeting_participants mp
         JOIN users u ON u.id = mp.user_id
        WHERE mp.meeting_id = s.meeting_id),
      '[]'::jsonb
    ),
    jsonb_build_object(
      'header', jsonb_build_object(
        'title', COALESCE(NULLIF(btrim(s.title), ''), 'Протокол встречи'),
        'date', s.protocol_date
      ),
      'sections', jsonb_build_array(
        jsonb_build_object(
          'key', 'items',
          'title', 'Пункты протокола',
          'type', 'list',
          'items', s.items
        )
      )
    ),
    s.minutes_text,
    s.created_by,
    s.minutes_approved_at
  FROM src s
  RETURNING id, meeting_id
)
UPDATE meetings m
   SET protocol_id = ins.id
  FROM ins
 WHERE m.id = ins.meeting_id;

COMMIT;
