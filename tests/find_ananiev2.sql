-- Расширенный поиск аренды авто и самозанятых
SELECT work_id, category, payment_method,
       LEFT(COALESCE(description,''),60) as desc,
       LEFT(COALESCE(supplier,''),40) as sup,
       amount, date
FROM work_expenses
WHERE description ILIKE '%аренда%' OR description ILIKE '%самозан%'
   OR supplier ILIKE '%аренда%' OR description ILIKE '%авто%'
   OR payment_method = 'self'
ORDER BY work_id, date DESC
LIMIT 30;

-- А ещё посмотрим разбивку по payment_method
SELECT payment_method, COUNT(*) cnt, ROUND(SUM(amount)::numeric,0) total
FROM work_expenses
GROUP BY payment_method
ORDER BY total DESC NULLS LAST;
