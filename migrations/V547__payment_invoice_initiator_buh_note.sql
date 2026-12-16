-- V547: комментарий инициатора БУХГАЛТЕРУ + платёжка в карточке реестра.
--
-- Заказчик 04.12.2026:
--   «1) ни инициатор ни директор не видят платёжки. бухгалтер прикрепляет
--    платёжки и инициатор должен видеть их в карточке счёта в реестре
--    документов + в заявке на согласование когда бухгалтер оплатил.
--    2) нужно чтобы инициатор мог написать комментарий бухгалтеру как
--    директору. проверь есть ли это сейчас если нет, то добавь чтобы
--    инициатор мог отправить и написать комментарий бухгалтеру и бухгалтер
--    когда откроет карточку увидит баннер комментарий».
--
-- Что было:
--   • `initiator_note` — комментарий инициатора ДИРЕКТОРУ (V404). Он виден
--     в карточке директора. Отдельного канала «инициатор → бухгалтерия» не
--     было вовсе: после согласования писать инициатору было некуда.
--   • Платёжка (`pp_file_path`/`pp_file_name`, V540) писАлась в
--     payment_invoices при оплате, но её НЕ отдавали ни в «Мои заявки»
--     (инициатору), ни в карточку директора, ни в строку реестра документов.
--     Инициатор видел только слово «Оплачен» и не мог подтвердить, что деньги
--     действительно ушли и по каким реквизитам.
--
-- Что заводим:
--   initiator_buh_note       — текст просьбы/вопроса инициатора для бухгалтерии;
--   initiator_buh_note_at    — когда написан (для «свежести» баннера);
--   initiator_buh_note_by    — кто написал (для подписи в карточке);
--   initiator_buh_note_read_at — когда бухгалтер прочитал. Нужно, чтобы баннер
--                              можно было снять, а не показывать его вечно;
--   initiator_buh_note_reply — ответ бухгалтерии на этот вопрос (инициатор
--                              иначе не увидит, что ему ответили).
--
-- Платёжку отдельными колонками в реестре НЕ дублируем: единственный источник
-- истины — payment_invoices.pp_file_*. Реестр получает её через JOIN по
-- `payment_invoice_id` (см. doc-registry.js:JOIN_SQL), чтобы две копии не
-- разъехались (класс дефекта D-378: «одно и то же поле в двух местах»).

ALTER TABLE payment_invoices
  ADD COLUMN IF NOT EXISTS initiator_buh_note text,
  ADD COLUMN IF NOT EXISTS initiator_buh_note_at timestamptz,
  ADD COLUMN IF NOT EXISTS initiator_buh_note_by integer REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS initiator_buh_note_read_at timestamptz,
  ADD COLUMN IF NOT EXISTS initiator_buh_note_reply text;

COMMENT ON COLUMN payment_invoices.initiator_buh_note IS
  'Комментарий/вопрос инициатора бухгалтерии. Бухгалтер видит баннер в карточке.';
COMMENT ON COLUMN payment_invoices.initiator_buh_note_read_at IS
  'Когда бухгалтерия прочитала вопрос (баннер можно снять)';
COMMENT ON COLUMN payment_invoices.initiator_buh_note_reply IS
  'Ответ бухгалтерии на вопрос инициатора — показывается инициатору';

-- Баннер «есть непрочитанное сообщение» ищется по паре (note IS NOT NULL,
-- read_at IS NULL). Индекс частичный: строк с запиской мало относительно всех.
CREATE INDEX IF NOT EXISTS ix_pi_buh_note_unread
  ON payment_invoices (initiator_buh_note_at DESC)
  WHERE initiator_buh_note IS NOT NULL AND initiator_buh_note_read_at IS NULL;
