-- V549: себестоимость объекта не должна включать ОТКЛОНЁННЫЕ расходы.
--
-- ── ДЕФЕКТ (найден 06.12.2026 при проверке «все ли расходы видны в работах») ──
-- Функция пересчёта считала `SELECT SUM(amount) FROM work_expenses WHERE work_id = _work_id`
-- БЕЗ фильтра по статусу. Отклонённый расход (status='rejected') — это расход,
-- который бухгалтерия/РП не приняла; он не должен формировать себестоимость.
--
-- На проде: 4 отклонённых расхода на 166 398 ₽ завышали cost_fact двух объектов
-- (417 и 418). Карточка работы показывала их как реальные затраты.
--
-- Почему это важно: себестоимость объекта — база для прибыли и рентабельности.
-- Завышение ровно на сумму отклонённого = занижение прибыли.
--
-- ── ГРАНИЦА ────────────────────────────────────────────────────────────────
-- Фильтр «не rejected» согласован с тем, как расходы читает ВЕСЬ остальной код:
--   • works.js:178  — карточка работы;
--   • works.js:698  — синхронизация при закрытии;
--   • restore_lost_work_expenses.js;
--   • конвейер (pipeline_check.js).
-- Раньше агрегат жил по одному правилу, а всё остальное — по другому.

CREATE OR REPLACE FUNCTION public.update_work_cost_fact()
RETURNS trigger
LANGUAGE plpgsql
AS $function$
DECLARE
  _old_id INTEGER;
  _new_id INTEGER;
  _total NUMERIC;
BEGIN
  IF TG_OP = 'DELETE' THEN
    _old_id := OLD.work_id;
    _new_id := NULL;
  ELSIF TG_OP = 'INSERT' THEN
    _old_id := NULL;
    _new_id := NEW.work_id;
  ELSE
    _old_id := OLD.work_id;
    _new_id := NEW.work_id;
  END IF;

  -- Пересчитываем старый объект, если расход «уехал» с него.
  IF _old_id IS NOT NULL AND _old_id IS DISTINCT FROM _new_id THEN
    SELECT COALESCE(SUM(amount), 0) INTO _total
      FROM work_expenses
     WHERE work_id = _old_id AND COALESCE(status, '') <> 'rejected';
    UPDATE works SET cost_fact = _total WHERE id = _old_id;
  END IF;

  -- Пересчитываем новый объект.
  IF _new_id IS NOT NULL THEN
    SELECT COALESCE(SUM(amount), 0) INTO _total
      FROM work_expenses
     WHERE work_id = _new_id AND COALESCE(status, '') <> 'rejected';
    UPDATE works SET cost_fact = _total WHERE id = _new_id;
  END IF;

  RETURN COALESCE(NEW, OLD);
END;
$function$;

-- Триггер уже слушает INSERT/UPDATE/DELETE целиком (V548). Пересоздаём, чтобы
-- гарантировать это и на стендах, где V548 ещё не применялась.
DROP TRIGGER IF EXISTS trg_work_expenses_cost_fact ON public.work_expenses;
CREATE TRIGGER trg_work_expenses_cost_fact
  AFTER INSERT OR UPDATE OR DELETE ON public.work_expenses
  FOR EACH ROW EXECUTE FUNCTION update_work_cost_fact();

-- Приводим существующие агрегаты к правилу «без отклонённых».
UPDATE works w
   SET cost_fact = COALESCE((
        SELECT SUM(e.amount) FROM work_expenses e
         WHERE e.work_id = w.id AND COALESCE(e.status, '') <> 'rejected'), 0)
 WHERE w.deleted_at IS NULL
   AND COALESCE(w.cost_fact, 0) <> COALESCE((
        SELECT SUM(e.amount) FROM work_expenses e
         WHERE e.work_id = w.id AND COALESCE(e.status, '') <> 'rejected'), 0);

COMMENT ON FUNCTION public.update_work_cost_fact() IS
  'Пересчёт works.cost_fact БЕЗ отклонённых расходов (V548+V549). Слушает любое изменение строки и пересчитывает оба объекта при переносе.';
