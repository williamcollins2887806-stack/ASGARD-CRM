SELECT work_id, category, description, supplier, amount, payment_method, date
FROM work_expenses
WHERE description ILIKE '%Ананиев%' OR supplier ILIKE '%Ананиев%'
   OR description ILIKE '%Еськова%' OR supplier ILIKE '%Еськова%'
ORDER BY work_id, date DESC
LIMIT 20;
