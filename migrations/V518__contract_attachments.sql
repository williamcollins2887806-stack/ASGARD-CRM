-- V518: допсоглашения и другие файлы в карточке договора
--
-- Проблема (жалоба Д. Путкова 25.11.2026): допсоглашение №2 пришло в почту,
-- система его распознала и даже «привязала» (`contract_attached_addendum#228`),
-- но в карточке договора его НЕ ВИДНО.
--
-- Причина: у `contracts` было ровно ОДНО поле файла — `file_path` / `file_url`.
-- Код привязки писал через `COALESCE(file_path, $2)`, то есть срабатывал
-- только если скана ещё нет. У договора #228 скан уже был → допник
-- МОЛЧА выбрасывался. Файл оставался только в почте, в реестре его не было.
--
-- Решение: массив файлов `attachments` (тот же формат, что у
-- `doc_registry.attachments` — фронт уже умеет такой рендерить).
--   {name, path, url, mime, size, kind, note, added_at}
--
-- `kind`: 'scan'        — сам договор (основной скан);
--         'addendum'    — доп. соглашение;
--         'spec'        — спецификация / приложение;
--         'other'       — прочее.
--
-- `file_path` / `file_url` НЕ удаляем: старый код и UI читают их,
-- миграция ниже переносит их в массив как kind='scan'.

ALTER TABLE public.contracts
  ADD COLUMN IF NOT EXISTS attachments jsonb NOT NULL DEFAULT '[]'::jsonb;

COMMENT ON COLUMN public.contracts.attachments IS
  'Файлы карточки договора: [{name,path,url,mime,size,kind,note,added_at}]. kind: scan|addendum|spec|other. V518';

-- Переносим существующий единственный скан в массив, чтобы UI не показывал
-- «скана нет» у договоров, где файл уже был.
UPDATE public.contracts
   SET attachments = jsonb_build_array(
         jsonb_build_object(
           'name', COALESCE(
             NULLIF(regexp_replace(COALESCE(file_path, file_url, ''), '^.*/', ''), ''),
             'Скан договора'
           ),
           'path', file_path,
           'url',  file_url,
           'mime', CASE WHEN COALESCE(file_path, file_url, '') ~* '\.pdf$' THEN 'application/pdf' ELSE NULL END,
           'size', NULL,
           'kind', 'scan',
           'note', 'перенесено из file_path при миграции V518',
           'added_at', NOW()
         )
       )
 WHERE COALESCE(jsonb_array_length(attachments), 0) = 0
   AND (file_path IS NOT NULL OR file_url IS NOT NULL);

-- Индекс для поиска договоров, у которых есть допсоглашения
-- (используется в карточке и в отчётах).
CREATE INDEX IF NOT EXISTS idx_contracts_has_addendum
  ON public.contracts ((attachments @> '[{"kind":"addendum"}]'::jsonb))
  WHERE COALESCE(jsonb_array_length(attachments), 0) > 0;
