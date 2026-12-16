-- V548: пересчёт works.cost_fact — слушать смену work_id и не терять агрегат.
--
-- ── ДЕФЕКТ 1 (найден 06.12.2026, аудит расходов) ─────────────────────────────
-- Триггер стоял как `AFTER INSERT OR DELETE OR UPDATE OF amount`. Если расход
-- ПЕРЕЕХАЛ на другой объект (`work_expenses.work_id` изменился, сумма та же),
-- триггер не срабатывал: старый объект навсегда сохранял завышенную
-- себестоимость, новый — заниженную. На проде это дало расхождения по 10
-- работам на 38,97 млн ₽.
--
-- ── ДЕФЕКТ 2 ────────────────────────────────────────────────────────────────
-- Функция обновляла только NEW.work_id. При удалении/переносе нужно пересчитать
-- И СТАРЫЙ объект, иначе в нём остаётся мёртвая сумма.
--
-- ── ДЕФЕКТ 3 ────────────────────────────────────────────────────────────────
-- UPDATE works при отсутствии строки молча не срабатывал (0 rows), и агрегат
-- оставался 0. Масса расходов залита 05.10.2026 — раньше, чем созданы строки
-- работ (06.10). Отсюда cost_fact=0 у работ 1936, 1938, 1940.

CREATE OR REPLACE FUNCTION public.update_work_cost_fact()
RETURNS trigger
LANGUAGE plpgsql
AS $function$
DECLARE
  _old_id INTEGER;
  _new_id INTEGER;
  _total NUMERIC;
  _target INTEGER;
BEGIN
  IF TG_OP = 'DELETE' THEN
    _old_id := OLD.work_id;
    _new_id := NULL;
  ELSIF TG_OP = 'INSERT' THEN
    _old_id := NULL;
    _new_id := NEW.work_id;
  ELSE
    -- UPDATE: важны ОБА значения — расход мог переехать с одного объекта на другой.
    _old_id := OLD.work_id;
    _new_id := NEW.work_id;
  END IF;

  -- Пересчитываем старый объект (если был и отличается от нового).
  IF _old_id IS NOT NULL AND _old_id IS DISTINCT FROM _new_id THEN
    SELECT COALESCE(SUM(amount), 0) INTO _total FROM work_expenses WHERE work_id = _old_id;
    UPDATE works SET cost_fact = _total WHERE id = _old_id;
  END IF;

  -- Пересчитываем новый объект.
  IF _new_id IS NOT NULL THEN
    SELECT COALESCE(SUM(amount), 0) INTO _total FROM work_expenses WHERE work_id = _new_id;
    UPDATE works SET cost_fact = _total WHERE id = _new_id;
  END IF;

  RETURN COALESCE(NEW, OLD);
END;
$function$;

-- Триггер должен ловить ЛЮБОЕ изменение строки, а не только amount: иначе
-- смена work_id, status или удаление проходят мимо пересчёта.
DROP TRIGGER IF EXISTS trg_work_expenses_cost_fact ON public.work_expenses;
CREATE TRIGGER trg_work_expenses_cost_fact
  AFTER INSERT OR UPDATE OR DELETE ON public.work_expenses
  FOR EACH ROW EXECUTE FUNCTION update_work_cost_fact();

COMMENT ON FUNCTION public.update_work_cost_fact() IS
  'Пересчёт works.cost_fact. Слушает INSERT/UPDATE/DELETE целиком и пересчитывает ОБА объекта при переносе расхода (V548).';
