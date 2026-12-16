-- V494: карточка гостя встречи.
--
-- Зачем: в приглашении и в списке участников гость был безымянным email.
-- Заказчик не понимал, кому именно ушло приглашение, а в письме не было
-- обращения по имени и организации. Добавляем данные, по которым к человеку
-- можно обратиться: организация, должность, телефон.
--
-- name уже есть с V339 — используем как ФИО, отдельную колонку не вводим.

BEGIN;

ALTER TABLE meeting_guests
  ADD COLUMN IF NOT EXISTS organization VARCHAR(255),
  ADD COLUMN IF NOT EXISTS position     VARCHAR(255),
  ADD COLUMN IF NOT EXISTS phone        VARCHAR(64);

COMMENT ON COLUMN meeting_guests.name         IS 'ФИО гостя — используется в обращении в письме';
COMMENT ON COLUMN meeting_guests.organization IS 'Организация гостя (заказчик, подрядчик)';
COMMENT ON COLUMN meeting_guests.position     IS 'Должность гостя';
COMMENT ON COLUMN meeting_guests.phone        IS 'Телефон гостя (необязательно)';

COMMIT;
