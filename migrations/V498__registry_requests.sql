-- V498: заявка как вид строки реестра + связка со счётом.
--
-- ЗАДАЧА (заказчик 16.11.2026, Виктор Баринов). «Нужно добавить в реестр
-- счетов согласование и добавление заявок. Есть перевозка — по ней создаётся
-- заявка, где прописан маршрут, кто заказал и кто исполнитель. Или заявка на
-- услугу, вывоз мусора. Документ, где прописаны мы как заказчики и кто-то как
-- исполнитель. Такая заявка означает, что договорные отношения уже есть, но
-- счёт будет выставлен после услуги в срок, прописанный в заявке».
--
-- РЕШЕНИЕ. Заявка живёт в ТОМ ЖЕ реестре отдельной строкой с
-- package_type='request'. Новой таблицы нет: карточка, вложения, фильтры и
-- согласование уже есть, дублировать инфраструктуру смысла нет.
--
-- `package_type` — varchar без CHECK, новое значение безопасно.
--
-- Идемпотентна.

ALTER TABLE doc_registry ADD COLUMN IF NOT EXISTS request_kind VARCHAR(20);
ALTER TABLE doc_registry ADD COLUMN IF NOT EXISTS request_route TEXT;
ALTER TABLE doc_registry ADD COLUMN IF NOT EXISTS request_terms VARCHAR(20);
ALTER TABLE doc_registry ADD COLUMN IF NOT EXISTS request_period TEXT;
ALTER TABLE doc_registry ADD COLUMN IF NOT EXISTS request_linked_doc_id INTEGER;

-- Связь «заявка → счёт». Один счёт закрывает одну заявку; обратный индекс
-- нужен и на поиск «есть ли у счёта заявка».
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'doc_registry_request_linked_doc_fk') THEN
    ALTER TABLE doc_registry
      ADD CONSTRAINT doc_registry_request_linked_doc_fk
      FOREIGN KEY (request_linked_doc_id) REFERENCES doc_registry(id) ON DELETE SET NULL;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_registry_request_link
  ON doc_registry (request_linked_doc_id)
  WHERE request_linked_doc_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_registry_package_type
  ON doc_registry (package_type)
  WHERE deleted_at IS NULL;

COMMENT ON COLUMN doc_registry.request_kind IS
  'V498: вид заявки — transport (перевозка), waste (вывоз/утилизация), service (услуга).';
COMMENT ON COLUMN doc_registry.request_route IS
  'V498: маршрут или адрес объекта из заявки.';
COMMENT ON COLUMN doc_registry.request_terms IS
  'V498: условия оплаты по заявке — prepaid (предоплата), postpaid (отсрочка), on_completion (по факту/после услуги).';
COMMENT ON COLUMN doc_registry.request_period IS
  'V498: срок оплаты из текста заявки («в течение 10 дней», «до 30.11.2026»).';
COMMENT ON COLUMN doc_registry.request_linked_doc_id IS
  'V498: строка-счёт, которая закрывает эту заявку. NULL — счёт ещё не получен.';
