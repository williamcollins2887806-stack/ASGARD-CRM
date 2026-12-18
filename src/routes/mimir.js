/**
 * ASGARD CRM - Mimir AI Assistant Routes v3.0
 *
 * Полный функционал:
 * - Чат с AI (Claude / OpenAI)
 * - Стриминг ответов (SSE)
 * - История диалогов
 * - Загрузка и анализ файлов (PDF, DOCX, XLSX, изображения)
 * - Генерация ТКП
 * - Умные рекомендации
 * - Ограничения по ролям
 */

'use strict';

const path = require('path');
const fs = require('fs');
const { Readable } = require('stream');

// Сервисы
const aiProvider = require('../services/ai-provider');
const mimirData = require('../services/mimir-data');
const mimirSchema = require('../services/mimir-schema');
const { notClosedSql } = require('../helpers/work-status');
const mimirJobs = require('../services/mimir-jobs'); // persistent storage для просчётов

async function mimirRoutes(fastify, options) {
  const db = fastify.db;

  // ═══════════════════════════════════════════════════════════════════════════
  // БЛОК 1: УПРАВЛЕНИЕ ДИАЛОГАМИ (CRUD)
  // ═══════════════════════════════════════════════════════════════════════════

  // Получить список диалогов пользователя
  fastify.get('/conversations', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    const user = request.user;
    const { limit = 30, archived = 'false' } = request.query;

    try {
      const isArchived = archived === 'true';
      const result = await db.query(`
        SELECT id, title, is_pinned, is_archived, message_count, last_message_at,
               last_message_preview, created_at, updated_at
        FROM mimir_conversations
        WHERE user_id = $1 AND is_archived = $2
        ORDER BY is_pinned DESC, updated_at DESC
        LIMIT $3
      `, [user.id, isArchived, parseInt(limit)]);

      return { success: true, conversations: result.rows };
    } catch (e) {
      fastify.log.error('Get conversations error:', e.message);
      return reply.code(500).send({ success: false, message: 'Ошибка получения диалогов' });
    }
  });

  // Создать новый диалог
  fastify.post('/conversations', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    const user = request.user;
    const { title } = request.body || {};

    try {
      const result = await db.query(`
        INSERT INTO mimir_conversations (user_id, title)
        VALUES ($1, $2)
        RETURNING id, title, created_at
      `, [user.id, title || 'Новый диалог']);

      return { success: true, conversation: result.rows[0] };
    } catch (e) {
      fastify.log.error('Create conversation error:', e.message);
      return reply.code(500).send({ success: false, message: 'Ошибка создания диалога' });
    }
  });

  // Получить диалог с историей сообщений
  fastify.get('/conversations/:id', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    const user = request.user;
    const convId = parseInt(request.params.id);

    try {
      // Проверяем принадлежность диалога
      const conv = await db.query(
        'SELECT * FROM mimir_conversations WHERE id = $1 AND user_id = $2',
        [convId, user.id]
      );

      if (conv.rows.length === 0) {
        return reply.code(404).send({ success: false, message: 'Диалог не найден' });
      }

      // Получаем сообщения
      const messages = await db.query(`
        SELECT id, role, content, content_type, has_files, file_names,
               search_results, tokens_input, tokens_output, model_used, created_at
        FROM mimir_messages
        WHERE conversation_id = $1
        ORDER BY created_at ASC
      `, [convId]);

      return {
        success: true,
        conversation: conv.rows[0],
        messages: messages.rows
      };
    } catch (e) {
      fastify.log.error('Get conversation error:', e.message);
      return reply.code(500).send({ success: false, message: 'Ошибка получения диалога' });
    }
  });

  // Обновить диалог (title, is_pinned)
  fastify.patch('/conversations/:id', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    const user = request.user;
    const convId = parseInt(request.params.id);
    const { title, is_pinned } = request.body || {};

    try {
      const updates = [];
      const params = [];
      let paramIndex = 1;

      if (title !== undefined) {
        updates.push(`title = $${paramIndex++}`);
        params.push(title);
      }
      if (is_pinned !== undefined) {
        updates.push(`is_pinned = $${paramIndex++}`);
        params.push(is_pinned);
      }

      if (updates.length === 0) {
        return { success: true, message: 'Нет изменений' };
      }

      params.push(convId, user.id);
      const result = await db.query(`
        UPDATE mimir_conversations
        SET ${updates.join(', ')}
        WHERE id = $${paramIndex++} AND user_id = $${paramIndex}
        RETURNING *
      `, params);

      if (result.rows.length === 0) {
        return reply.code(404).send({ success: false, message: 'Диалог не найден' });
      }

      return { success: true, conversation: result.rows[0] };
    } catch (e) {
      fastify.log.error('Update conversation error:', e.message);
      return reply.code(500).send({ success: false, message: 'Ошибка обновления диалога' });
    }
  });

  // Удалить диалог (мягкое удаление — архивация)
  fastify.delete('/conversations/:id', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    const user = request.user;
    const convId = parseInt(request.params.id);

    try {
      const result = await db.query(`
        UPDATE mimir_conversations
        SET is_archived = TRUE
        WHERE id = $1 AND user_id = $2
        RETURNING id
      `, [convId, user.id]);

      if (result.rows.length === 0) {
        return reply.code(404).send({ success: false, message: 'Диалог не найден' });
      }

      return { success: true, message: 'Диалог архивирован' };
    } catch (e) {
      fastify.log.error('Delete conversation error:', e.message);
      return reply.code(500).send({ success: false, message: 'Ошибка удаления диалога' });
    }
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // БЛОК 2: ОСНОВНОЙ ЧАТ
  // ═══════════════════════════════════════════════════════════════════════════

  // Главный чат (обратно совместимый)
  /** UI-контекст в user-message: объект → JSON, не «[object Object]» (conv 1176). */
  function formatUiContext(context) {
    if (context == null || context === '') return '';
    if (typeof context === 'string') return context;
    if (typeof context === 'number' || typeof context === 'boolean') return String(context);
    try { return JSON.stringify(context); }
    catch (_) { return '[контекст не сериализован]'; }
  }

  fastify.post('/chat', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    const { message, context, conversation_id } = request.body;
    const user = request.user;

    if (!message?.trim()) {
      return reply.code(400).send({ success: false, message: 'Пустое сообщение' });
    }

    const startTime = Date.now();

    try {
      let convId = conversation_id;

      // Создаём диалог если не передан
      if (!convId) {
        const newConv = await db.query(`
          INSERT INTO mimir_conversations (user_id, title)
          VALUES ($1, $2)
          RETURNING id
        `, [user.id, 'Новый диалог']);
        convId = newConv.rows[0].id;
      }

      // Загружаем ВСЮ историю (270K контекст позволяет)
      const history = await db.query(`
        SELECT role, content FROM mimir_messages
        WHERE conversation_id = $1
        ORDER BY created_at ASC
      `, [convId]);

      const historyMessages = history.rows;

      // Обработка запроса — поиск данных (regex)
      const { additionalData, results, action } = await mimirData.processQuery(db, message, user);

      // Text-to-SQL: AI генерирует SQL → сервер выполняет → данные в контекст
      let sqlContext = '';
      try {
        const { dataContext, sql, rowCount } = await mimirSchema.textToSQL(aiProvider, db, message, user);
        if (dataContext) {
          sqlContext = '\n\n[ДАННЫЕ ИЗ БД]\n' + dataContext;
        }
      } catch (e) { /* Text-to-SQL не критичен, продолжаем без данных */ }

      let userMessage = message;
      if (context) {
        const ctxText = formatUiContext(context);
        if (ctxText) userMessage = '[Раздел: ' + ctxText + ']\n' + userMessage;
      }
      if (additionalData) userMessage += additionalData;
      if (sqlContext) userMessage += sqlContext;

      // Строим системный промпт
      const systemPrompt = await mimirData.buildSystemPrompt(db, user);

      // Формируем массив сообщений для AI
      const aiMessages = [
        ...historyMessages.map(m => ({ role: m.role, content: m.content })),
        { role: 'user', content: userMessage }
      ];

      // Вызов AI
      const aiResult = await aiProvider.complete({
        system: systemPrompt,
        messages: aiMessages,
        maxTokens: 8000,
        temperature: 0.5
      });

      const durationMs = Date.now() - startTime;
      const aiResponse = aiResult.text || 'Руны молчат. Попробуй перефразировать.';

      // Сохраняем сообщение пользователя
      await db.query(`
        INSERT INTO mimir_messages (conversation_id, role, content, search_results)
        VALUES ($1, 'user', $2, $3)
      `, [convId, message, results ? JSON.stringify(results) : null]);

      // Сохраняем ответ ассистента
      await db.query(`
        INSERT INTO mimir_messages (conversation_id, role, content, tokens_input, tokens_output, model_used, duration_ms)
        VALUES ($1, 'assistant', $2, $3, $4, $5, $6)
      `, [convId, aiResponse, aiResult.usage?.inputTokens || 0, aiResult.usage?.outputTokens || 0, aiResult.model, durationMs]);

      // Обновляем метаданные диалога
      const preview = aiResponse.substring(0, 100);
      await db.query(`
        UPDATE mimir_conversations
        SET message_count = message_count + 2,
            total_tokens = total_tokens + $1,
            last_message_at = NOW(),
            last_message_preview = $2
        WHERE id = $3
      `, [(aiResult.usage?.inputTokens || 0) + (aiResult.usage?.outputTokens || 0), preview, convId]);

      // Автогенерация заголовка для нового диалога
      if (!conversation_id && historyMessages.length === 0) {
        generateTitle(db, convId, message, aiResponse).catch(e => {
          fastify.log.warn('Title generation failed:', e.message);
        });
      }

      // Логируем использование
      await logUsage(db, user.id, convId, aiResult);

      return {
        success: true,
        response: aiResponse,
        results: results,
        action: action || null,
        conversation_id: convId,
        userRole: user?.role,
        tokens: aiResult.usage
      };

    } catch (error) {
      fastify.log.error('Mimir error: ' + error.message);

      // Логируем ошибку
      try {
        const prov = (aiProvider.getProvider && aiProvider.getProvider()) || 'unknown';
        const mdl = (aiProvider.getConfig && aiProvider.getConfig()?.model) || 'unknown';
        await db.query(`
          INSERT INTO mimir_usage_log (user_id, provider, model, success, error_message)
          VALUES ($1, $2, $3, FALSE, $4)
        `, [user.id, prov, mdl, String(error.message || error).slice(0, 2000)]);
      } catch (e) { /* ignore */ }

      // Человеческие сообщения для известных ошибок (пустая казна — викинг-фраза).
      const errMsg = String(error.message || '');
      let userMessage = 'Один из воронов заблудился... Попробуйте позже.';
      if (aiProvider.isInsufficientFundsError && aiProvider.isInsufficientFundsError(error)) {
        userMessage = aiProvider.TREASURY_EMPTY_MSG
          || 'Один закрыл врата — манеты в казне кончились. Ждём пополнения.';
      } else if (errMsg.includes('402') || errMsg.includes('Недостаточно средств') || errMsg.includes('insufficient')) {
        userMessage = (aiProvider.TREASURY_EMPTY_MSG)
          || 'Один закрыл врата — манеты в казне кончились. Ждём пополнения.';
      } else if (errMsg.includes('403') || errMsg.includes('PermissionDenied')) {
        userMessage = 'Нет доступа к AI-сервису. Обратитесь к администратору.';
      } else if (errMsg.includes('timeout') || errMsg.includes('AbortError')) {
        userMessage = 'AI-сервис не ответил вовремя. Попробуйте ещё раз.';
      }
      return reply.code(500).send({
        success: false,
        error: userMessage,
        message: userMessage
      });
    }
  });

  // GET /chat/models — список доступных моделей чата (для UI-selector'a в Хугине и ФАБ).
  fastify.get('/chat/models', { preHandler: [fastify.authenticate] }, async () => {
    const chatModels = require('../services/chat-models');
    return { models: chatModels.getModels(), default: chatModels.getDefault().id };
  });

  // Чат со стримингом (SSE)
  fastify.post('/chat-stream', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    const { message, context, conversation_id, model: requestedModel } = request.body || {};
    const user = request.user;

    // Резолв модели из реестра. Если клиент прислал невалидный id — fallback на default.
    const chatModels = require('../services/chat-models');
    const modelConfig = chatModels.getModel(requestedModel) || chatModels.getDefault();
    const systemMode = modelConfig.system_mode;     // 'light' | 'full'
    const modelId = modelConfig.id;

    if (!message?.trim()) {
      return reply.code(400).send({ success: false, message: 'Пустое сообщение' });
    }

    // Устанавливаем SSE headers
    // ERR_HTTP_HEADERS_SENT (заказчик 19.10.2026): hijack() ДО writeHead, иначе
    // Fastify по завершении async-обработчика пытается отправить ответ повторно.
    reply.hijack();
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no'
    });

    const sendEvent = (data) => {
      reply.raw.write(`data: ${JSON.stringify(data)}\n\n`);
    };

    const startTime = Date.now();
    let convId = conversation_id;
    let fullResponse = '';
    let inputTokens = 0;
    let outputTokens = 0;

    try {
      // Создаём диалог если не передан
      if (!convId) {
        const newConv = await db.query(`
          INSERT INTO mimir_conversations (user_id, title)
          VALUES ($1, $2)
          RETURNING id
        `, [user.id, 'Новый диалог']);
        convId = newConv.rows[0].id;
      }

      sendEvent({ type: 'start', conversation_id: convId, model: modelId, system_mode: systemMode });

      // === LIGHT-режим: минимальный промпт, без БД-контекста, без истории, без Text-to-SQL ===
      // Подходит для быстрых вопросов вроде «как создать тендер», «где посмотреть отчёт».
      // Не нагружает модель — light-tier на длинном системном prompt'е обрывает ответ
      // после одного chunk'а. Эта ветка обходит проблему.
      let systemPrompt;
      let aiMessages;
      // ── Объявлены ДО ветвления (18.11.2026) ─────────────────────────────
      // `historyMessages` и `results` создавались внутри ветки full-режима,
      // а используются ниже, после if/else: сохранение сообщения с
      // `search_results` и автогенерация заголовка. В light-режиме это
      // давало ReferenceError — то есть ответ обрывался на сохранении.
      let historyMessages = [];
      let results = null;

      if (systemMode === 'light') {
        systemPrompt = 'Ты Мимир — ИИ-помощник в ASGARD CRM (стройподряд, ' +
          'промывки, химочистки). Помогаешь сотрудникам с навигацией по системе ' +
          'и общими вопросами. Отвечай кратко (2–4 предложения), на русском, без эмодзи. ' +
          'Если вопрос требует данных из БД — попроси переключить модель на «думающую» (GPT-5.5).';
        let userMessage = message;
        if (context) {
        const ctxText = formatUiContext(context);
        if (ctxText) userMessage = '[Раздел: ' + ctxText + ']\n' + userMessage;
      }
        aiMessages = [{ role: 'user', content: userMessage }];
      } else {
        // === FULL-режим: текущий тяжёлый путь с историей+БД+text-to-SQL. ===
        const history = await db.query(`
          SELECT role, content FROM mimir_messages
          WHERE conversation_id = $1
          ORDER BY created_at ASC
        `, [convId]);
        historyMessages = history.rows;

        const processed = await mimirData.processQuery(db, message, user);
        const additionalData = processed.additionalData;
        const streamAction = processed.action;
        results = processed.results;
        if (results) sendEvent({ type: 'results', data: results });
        if (streamAction) sendEvent({ type: 'action', data: streamAction });

        let sqlContext = '';
        try {
          const { dataContext } = await mimirSchema.textToSQL(aiProvider, db, message, user);
          if (dataContext) {
            sqlContext = '\n\n[ДАННЫЕ ИЗ БД]\n' + dataContext;
            sendEvent({ type: 'status', message: 'Данные из БД получены' });
          }
        } catch (e) { /* Text-to-SQL не критичен */ }

        let userMessage = message;
        if (context) {
        const ctxText = formatUiContext(context);
        if (ctxText) userMessage = '[Раздел: ' + ctxText + ']\n' + userMessage;
      }
        if (additionalData) userMessage += additionalData;
        if (sqlContext) userMessage += sqlContext;

        systemPrompt = await mimirData.buildSystemPrompt(db, user);
        aiMessages = [
          ...historyMessages.map(m => ({ role: m.role, content: m.content })),
          { role: 'user', content: userMessage }
        ];
      }

      const streamResponse = await aiProvider.stream({
        // D-306: мысли видны пользователю в чате — требуем русский язык.
        system: 'ВАЖНО: все рассуждения (reasoning) веди ИСКЛЮЧИТЕЛЬНО на русском языке — '
          + 'их видит руководитель. Коротко и по делу.\n\n' + systemPrompt,
        messages: aiMessages,
        maxTokens: 8000,
        temperature: 0.5,
        model: modelId
      });

      // Парсим поток
      const streamParser = aiProvider.parseStream(streamResponse, aiProvider.getProvider());

      for await (const event of streamParser) {
        // Проверяем, не отключился ли клиент
        if (request.raw.destroyed) {
          break;
        }

        if (event.type === 'text') {
          fullResponse += event.content;
          sendEvent({ type: 'text', content: event.content });
        } else if (event.type === 'reasoning') {
          // reasoning_content от reasoning-моделей — отдельный поток
          // мыслей. Шлём клиенту для UX (можно показать «Мимир размышляет: …»),
          // но не добавляем в fullResponse — это не финальный ответ.
          sendEvent({ type: 'reasoning', content: event.content });
        } else if (event.type === 'done') {
          inputTokens = event.usage?.inputTokens || 0;
          outputTokens = event.usage?.outputTokens || 0;
        } else if (event.type === 'error') {
          sendEvent({ type: 'error', message: event.message });
        }
      }

      const durationMs = Date.now() - startTime;

      // Сохраняем сообщения
      await db.query(`
        INSERT INTO mimir_messages (conversation_id, role, content, search_results)
        VALUES ($1, 'user', $2, $3)
      `, [convId, message, results ? JSON.stringify(results) : null]);

      await db.query(`
        INSERT INTO mimir_messages (conversation_id, role, content, tokens_input, tokens_output, model_used, duration_ms)
        VALUES ($1, 'assistant', $2, $3, $4, $5, $6)
      `, [convId, fullResponse, inputTokens, outputTokens, aiProvider.getConfig().model, durationMs]);

      // Обновляем диалог
      const preview = fullResponse.substring(0, 100);
      await db.query(`
        UPDATE mimir_conversations
        SET message_count = message_count + 2,
            total_tokens = total_tokens + $1,
            last_message_at = NOW(),
            last_message_preview = $2
        WHERE id = $3
      `, [inputTokens + outputTokens, preview, convId]);

      // Автогенерация заголовка
      if (!conversation_id && historyMessages.length === 0) {
        generateTitle(db, convId, message, fullResponse).catch(() => {});
      }

      // Логируем
      await logUsage(db, user.id, convId, {
        provider: aiProvider.getProvider(),
        model: aiProvider.getConfig().model,
        usage: { inputTokens, outputTokens },
        durationMs
      });

      sendEvent({
        type: 'done',
        tokens: { input: inputTokens, output: outputTokens },
        duration_ms: durationMs
      });

    } catch (error) {
      fastify.log.error({ err: error }, 'Stream error details');
      // Преобразуем код ошибки в понятное юзеру сообщение + подсказку выбрать
      // другую модель. UI смотрит code='model_unavailable' чтобы подсветить
      // селектор модели.
      const errMsg = String(error?.message || '');
      let humanMsg, code = 'model_error';
      if (/Insufficient balance|balance_rub|недостаточно средств|insufficient.*(funds|balance)/i.test(errMsg)
          || (aiProvider.isInsufficientFundsError && aiProvider.isInsufficientFundsError(error))) {
        humanMsg = (aiProvider.TREASURY_EMPTY_MSG)
          || 'Один закрыл врата — манеты в казне кончились. Ждём пополнения.';
        code = 'insufficient_funds';
      } else if (/HTTP 401|Request error/.test(errMsg)) {
        humanMsg = `Модель «${modelId}» недоступна по этому ключу Токенатора. Выбери другую модель в шапке чата.`;
        code = 'model_unavailable';
      } else if (/HTTP 5\d{2}/.test(errMsg)) {
        humanMsg = `Модель «${modelId}» сейчас недоступна на стороне Токенатора. Попробуй ещё раз или выбери другую модель.`;
        code = 'model_unavailable';
      } else {
        humanMsg = `Ошибка модели «${modelId}»: ${errMsg.slice(0, 200)}. Попробуй другую модель в шапке чата.`;
      }
      sendEvent({ type: 'error', code, model: modelId, message: humanMsg });
    }

    reply.raw.end();
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // БЛОК 3: АНАЛИЗ ФАЙЛОВ
  // ═══════════════════════════════════════════════════════════════════════════

  fastify.post('/analyze', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    const user = request.user;
    const parts = request.parts ? request.parts() : null;

    let message = '';
    let context = '';
    let conversationId = null;
    const filesData = [];

    try {
      if (parts) {
        for await (const part of parts) {
          if (part.file) {
            const chunks = [];
            for await (const chunk of part.file) {
              chunks.push(chunk);
            }
            const buffer = Buffer.concat(chunks);

            // Ограничение размера
            if (buffer.length > 20 * 1024 * 1024) {
              continue; // Skip files > 20MB
            }

            const fileData = await extractFileContent(buffer, part.filename, part.mimetype);
            filesData.push({
              name: part.filename,
              size: buffer.length,
              type: part.mimetype,
              data: fileData
            });
          } else {
            if (part.fieldname === 'message') message = part.value;
            if (part.fieldname === 'context') context = part.value;
            if (part.fieldname === 'conversation_id') conversationId = parseInt(part.value) || null;
          }
        }
      }
    } catch (e) {
      fastify.log.error('File parse error:', e.message);
    }

    if (filesData.length === 0) {
      return reply.code(400).send({ success: false, message: 'Файлы не загружены' });
    }

    const startTime = Date.now();

    try {
      // Создаём диалог если нужно
      if (!conversationId) {
        const newConv = await db.query(`
          INSERT INTO mimir_conversations (user_id, title)
          VALUES ($1, $2)
          RETURNING id
        `, [user.id, 'Анализ файлов']);
        conversationId = newConv.rows[0].id;
      }

      const systemPrompt = await mimirData.buildSystemPrompt(db, user);

      // Формируем контент для AI
      const aiMessages = [];
      const fileNames = filesData.map(f => f.name);

      // Для текстовых файлов — добавляем содержимое
      // Для изображений — multimodal content
      const hasImages = filesData.some(f => f.data.type === 'image');

      if (hasImages) {
        // Multimodal запрос с изображениями
        const content = [];

        for (const file of filesData) {
          if (file.data.type === 'image') {
            content.push({
              type: 'image',
              source: {
                type: 'base64',
                media_type: file.data.media_type,
                data: file.data.data
              }
            });
          } else if (file.data.type === 'text') {
            content.push({
              type: 'text',
              text: `\n=== Файл: ${file.name} ===\n${file.data.content}\n`
            });
          }
        }

        content.push({
          type: 'text',
          text: message || 'Проанализируй эти документы. Дай подробный структурированный отчёт.'
        });

        aiMessages.push({ role: 'user', content });
      } else {
        // Только текстовые файлы
        let combinedContent = '';
        for (const file of filesData) {
          if (file.data.type === 'text') {
            combinedContent += `\n=== Файл: ${file.name} (${(file.size / 1024).toFixed(1)} КБ) ===\n`;
            combinedContent += file.data.content + '\n';
          }
        }

        combinedContent += '\n' + (message || 'Проанализируй эти документы. Дай подробный структурированный отчёт.');

        aiMessages.push({ role: 'user', content: combinedContent });
      }

      // Вызов AI
      const aiResult = await aiProvider.complete({
        system: systemPrompt + '\n\nПользователь загрузил файлы для анализа. Проанализируй содержимое и дай развёрнутый структурированный ответ.',
        messages: aiMessages,
        maxTokens: 4096,
        temperature: 0.5
      });

      const durationMs = Date.now() - startTime;
      const aiResponse = aiResult.text || 'Не удалось проанализировать файлы.';

      // Сохраняем сообщение пользователя
      await db.query(`
        INSERT INTO mimir_messages (conversation_id, role, content, content_type, has_files, file_names)
        VALUES ($1, 'user', $2, 'file_analysis', TRUE, $3)
      `, [conversationId, message || 'Анализ файлов', fileNames]);

      // Сохраняем ответ
      await db.query(`
        INSERT INTO mimir_messages (conversation_id, role, content, content_type, tokens_input, tokens_output, model_used, duration_ms)
        VALUES ($1, 'assistant', $2, 'file_analysis', $3, $4, $5, $6)
      `, [conversationId, aiResponse, aiResult.usage?.inputTokens || 0, aiResult.usage?.outputTokens || 0, aiResult.model, durationMs]);

      // Обновляем диалог
      await db.query(`
        UPDATE mimir_conversations
        SET message_count = message_count + 2,
            total_tokens = total_tokens + $1,
            last_message_at = NOW(),
            last_message_preview = $2
        WHERE id = $3
      `, [(aiResult.usage?.inputTokens || 0) + (aiResult.usage?.outputTokens || 0), aiResponse.substring(0, 100), conversationId]);

      // Логируем
      await logUsage(db, user.id, conversationId, aiResult);

      return {
        success: true,
        response: aiResponse,
        files: filesData.map(f => ({ name: f.name, size: f.size, type: f.type })),
        conversation_id: conversationId,
        tokens: aiResult.usage
      };

    } catch (error) {
      fastify.log.error({ err: error }, 'Analyze error');
      return reply.code(500).send({
        success: false,
        message: 'Ошибка анализа файлов'
      });
    }
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // БЛОК 4: АНАЛИТИКА (сохранено из старой версии)
  // ═══════════════════════════════════════════════════════════════════════════

  // Health check
  fastify.get('/health', {
    preHandler: [fastify.authenticate]
  }, async () => {
    const config = aiProvider.getConfig();
    return {
      status: 'ok',
      service: 'Mimir AI v3',
      provider: config.hasAnthropicKey || config.hasOpenAIKey ? config.provider : 'demo',
      model: config.hasAnthropicKey || config.hasOpenAIKey ? config.model : 'demo',
      demo: !config.hasAnthropicKey && !config.hasOpenAIKey,
      timestamp: new Date().toISOString()
    };
  });

  // Статистика
  fastify.get('/stats', {
    preHandler: [fastify.authenticate]
  }, async (request) => {
    const stats = await mimirData.getDbStats(db, request.user);
    return { success: true, userRole: request.user?.role, stats };
  });

  // Поиск
  fastify.get('/search', {
    preHandler: [fastify.authenticate]
  }, async (request) => {
    const { q, type } = request.query;
    if (!q || q.length < 2) return { success: false, results: [] };

    let results = [];
    if (type === 'works') {
      results = await mimirData.searchWorks(db, q, request.user);
    } else if (type === 'employees') {
      results = await mimirData.searchEmployees(db, q, request.user);
    } else {
      results = await mimirData.searchTenders(db, q, request.user);
    }

    return { success: true, count: results.length, results };
  });

  // Персональные подсказки для чипов Мимира
  fastify.get('/suggestions', {
    preHandler: [fastify.authenticate]
  }, async (request) => {
    const user = request.user;
    const role = user?.role || 'USER';
    const suggestions = [];

    try {
      // Общие подсказки — непрочитанные уведомления
      const unreadRes = await db.query(
        'SELECT COUNT(*) as cnt FROM notifications WHERE user_id = $1 AND is_read = false',
        [user.id]
      );
      const unread = parseInt(unreadRes.rows[0]?.cnt || 0);
      if (unread > 0) {
        suggestions.push({ icon: '🔔', label: `Уведомления (${unread})`, query: `У меня ${unread} непрочитанных уведомлений. Что важного?` });
      }

      // Директора и админы — расширенные подсказки
      if (mimirData.hasFullAccess(role)) {
        // Пропущенные звонки
        const missedRes = await db.query(
          `SELECT COUNT(*) as cnt FROM call_history
           WHERE call_type = 'inbound' AND duration_seconds < 5
           AND created_at > NOW() - INTERVAL '24 hours'`
        );
        const missed = parseInt(missedRes.rows[0]?.cnt || 0);
        if (missed > 0) {
          suggestions.push({ icon: '📞', label: `Пропущено: ${missed}`, query: `Покажи пропущенные звонки за сегодня` });
        }

        // Срочные тендеры (дедлайн < 3 дней)
        const urgentRes = await db.query(
          `SELECT COUNT(*) as cnt FROM tenders
           WHERE archived_at IS NULL AND tender_status NOT IN ('Закрыт', 'Отменён', 'Выиграли', 'Проиграли')
           AND docs_deadline IS NOT NULL AND docs_deadline < CURRENT_DATE + INTERVAL '3 days' AND docs_deadline >= CURRENT_DATE`
        );
        const urgent = parseInt(urgentRes.rows[0]?.cnt || 0);
        if (urgent > 0) {
          suggestions.push({ icon: '⚡', label: `Срочные тендеры: ${urgent}`, query: `Покажи тендеры с дедлайном в ближайшие 3 дня` });
        }

        // Неоплаченные счета
        const overdueRes = await db.query(
          `SELECT COUNT(*) as cnt FROM invoices
           WHERE status NOT IN ('paid','cancelled') AND due_date < CURRENT_DATE`
        );
        const overdue = parseInt(overdueRes.rows[0]?.cnt || 0);
        if (overdue > 0) {
          suggestions.push({ icon: '💰', label: `Просрочено: ${overdue}`, query: `Покажи просроченные счета` });
        }
      }

      // PM — активные тендеры и работы
      if (mimirData.isPM(role)) {
        const myTendersRes = await db.query(
          `SELECT COUNT(*) as cnt FROM tenders WHERE archived_at IS NULL AND responsible_pm_id = $1 AND tender_status NOT IN ('Закрыт', 'Отменён', 'Выиграли', 'Проиграли')`,
          [user.id]
        );
        const myTenders = parseInt(myTendersRes.rows[0]?.cnt || 0);
        if (myTenders > 0) {
          suggestions.push({ icon: '📋', label: `Мои тендеры: ${myTenders}`, query: `Покажи мои активные тендеры` });
        }

        const staleRes = await db.query(
          `SELECT COUNT(*) as cnt FROM works
           WHERE deleted_at IS NULL AND pm_id = $1 AND ${notClosedSql('work_status')} AND updated_at < NOW() - INTERVAL '14 days'`,
          [user.id]
        );
        const stale = parseInt(staleRes.rows[0]?.cnt || 0);
        if (stale > 0) {
          suggestions.push({ icon: '⏳', label: `Застой: ${stale} работ`, query: `Покажи работы без обновлений более 2 недель` });
        }
      }

      // BUH — ожидающие оплаты
      if (mimirData.isBUH(role)) {
        const pendingRes = await db.query(
          `SELECT COUNT(*) as cnt FROM invoices WHERE status = 'pending'`
        );
        const pending = parseInt(pendingRes.rows[0]?.cnt || 0);
        if (pending > 0) {
          suggestions.push({ icon: '💳', label: `К оплате: ${pending}`, query: `Покажи счета ожидающие оплаты` });
        }
      }

      // TO — тендерный отдел
      if (mimirData.isTO(role)) {
        suggestions.push({ icon: '📊', label: 'Статистика тендеров', query: 'Покажи статистику по тендерам за этот месяц' });
      }

      // Дефолтные подсказки по роли (если мало персональных)
      if (suggestions.length < 2) {
        suggestions.push({ icon: '📊', label: 'Тендеры', query: 'Сколько у нас активных тендеров?' });
        suggestions.push({ icon: '🔍', label: 'Поиск', query: 'Найди работы по Газпром' });
        suggestions.push({ icon: '❓', label: 'Помощь', query: 'Как добавить новый расход?' });
      }

      return { success: true, suggestions: suggestions.slice(0, 6) };
    } catch (err) {
      fastify.log.error({ err }, '[Mimir Suggestions] Error');
      return {
        success: true,
        suggestions: [
          { icon: '📊', label: 'Тендеры', query: 'Сколько у нас активных тендеров?' },
          { icon: '🔍', label: 'Поиск', query: 'Найди работы по Газпром' },
          { icon: '❓', label: 'Помощь', query: 'Как добавить новый расход?' }
        ]
      };
    }
  });

  // Финансовая статистика
  fastify.get('/finance-stats', {
    preHandler: [fastify.authenticate]
  }, async (request) => {
    const user = request.user;
    const role = user?.role || 'USER';

    if (!mimirData.hasFullAccess(role) && !mimirData.isBUH(role)) {
      return { success: false, message: 'Нет доступа к финансовой информации' };
    }

    try {
      const overdue = await db.query(`
        SELECT COUNT(*) as cnt, COALESCE(SUM(total_amount - COALESCE(paid_amount, 0)), 0) as sum
        FROM invoices
        WHERE status NOT IN ('paid', 'cancelled') AND due_date < CURRENT_DATE
      `);

      const debtors = await db.query(`
        SELECT customer_name, COALESCE(SUM(total_amount - COALESCE(paid_amount, 0)), 0) as debt
        FROM invoices
        WHERE status NOT IN ('paid', 'cancelled')
        GROUP BY customer_name
        HAVING SUM(total_amount - COALESCE(paid_amount, 0)) > 0
        ORDER BY debt DESC
        LIMIT 5
      `);

      const expected = await db.query(`
        SELECT COALESCE(SUM(total_amount - COALESCE(paid_amount, 0)), 0) as sum
        FROM invoices
        WHERE status NOT IN ('paid', 'cancelled')
          AND due_date BETWEEN CURRENT_DATE AND CURRENT_DATE + INTERVAL '7 days'
      `);

      return {
        success: true,
        stats: {
          overdueInvoices: {
            count: parseInt(overdue.rows[0]?.cnt || 0),
            sum: parseFloat(overdue.rows[0]?.sum || 0)
          },
          topDebtors: debtors.rows,
          expectedThisWeek: parseFloat(expected.rows[0]?.sum || 0)
        }
      };
    } catch (e) {
      fastify.log.error('Finance stats error:', e.message);
      return { success: false, message: 'Ошибка получения данных' };
    }
  });

  // Аналитика работ
  fastify.get('/works-analytics', {
    preHandler: [fastify.authenticate]
  }, async (request) => {
    const user = request.user;
    const role = user?.role || 'USER';
    const userId = user?.id;

    if (!mimirData.hasFullAccess(role) && !mimirData.isPM(role)) {
      return { success: false, message: 'Нет доступа к аналитике работ' };
    }

    try {
      let whereClause = '';
      let params = [];

      if (mimirData.isPM(role) && !mimirData.hasFullAccess(role)) {
        params.push(userId);
        whereClause = ` WHERE pm_id = $${params.length}`;
      }

      const byStatus = await db.query(`
        SELECT work_status, COUNT(*) as cnt
        FROM works ${whereClause || 'WHERE 1=1'}
        GROUP BY work_status
      `, params);

      const deadlines = await db.query(`
        SELECT id, work_number, work_title, customer_name, end_plan
        FROM works
        ${whereClause || 'WHERE 1=1'}
          AND end_plan IS NOT NULL
          AND ${notClosedSql('work_status')}
        ORDER BY end_plan ASC
        LIMIT 5
      `, params);

      return {
        success: true,
        stats: {
          byStatus: byStatus.rows,
          upcomingDeadlines: deadlines.rows
        }
      };
    } catch (e) {
      fastify.log.error('Works analytics error:', e.message);
      return { success: false, message: 'Ошибка получения данных' };
    }
  });

  // Рекомендация по тендеру (legacy score; см. tender-history-brain для промпта Mimir)
  fastify.get('/tender-recommendation/:id', {
    preHandler: [fastify.authenticate]
  }, async (request) => {
    const tenderId = request.params.id;

    try {
      const tender = await db.query('SELECT * FROM tenders WHERE id = $1', [tenderId]);
      if (tender.rows.length === 0) {
        return { success: false, message: 'Тендер не найден' };
      }

      const t = tender.rows[0];
      let historyBlock = null;
      try {
        const { buildHistoryBlock } = require('../services/tender-history-brain');
        historyBlock = await buildHistoryBlock(db, t);
      } catch (_) { /* до V460+ */ }

      const history = await db.query(`
        SELECT tender_status, COUNT(*) as cnt
        FROM tenders WHERE customer_name = $1
        GROUP BY tender_status
      `, [t.customer_name]);

      const wonCount = parseInt(history.rows.find(r => r.tender_status === 'Выиграли')?.cnt || 0);
      const totalCount = history.rows.reduce((s, r) => s + parseInt(r.cnt), 0);
      const winRate = totalCount > 0 ? Math.round((wonCount / totalCount) * 100) : 0;

      let recommendation = '';
      let score = 0;

      if (totalCount === 0) {
        recommendation = 'Новый клиент. Требуется качественное КП.';
        score = 50;
      } else if (winRate >= 60) {
        recommendation = 'Высокие шансы! Клиент лоялен, % выигранных ' + winRate + '%';
        score = 85;
      } else if (winRate >= 30) {
        recommendation = 'Средние шансы. % выигранных ' + winRate + '%. Подготовь конкурентное КП.';
        score = 60;
      } else {
        recommendation = 'Низкие шансы. % выигранных ' + winRate + '%. Оцени целесообразность участия.';
        score = 30;
      }

      return {
        success: true,
        tender: { id: t.id, customer_name: t.customer_name, tender_title: t.tender_title },
        history: { total: totalCount, won: wonCount, winRate },
        history_block: historyBlock,
        recommendation,
        score
      };
    } catch (e) {
      return { success: false, message: 'Ошибка анализа' };
    }
  });

  // Генерация ТКП
  fastify.post('/generate-tkp', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    const { tender_id, work_title, customer_name, services, total_sum, deadline } = request.body;

    try {
      const prompt = `Составь профессиональное коммерческое предложение (ТКП) для заказчика.

Заказчик: ${customer_name || 'Не указан'}
Название работ: ${work_title || 'Не указано'}
Перечень услуг: ${services || 'Сервисные работы'}
Ориентировочная сумма: ${total_sum ? total_sum + ' руб.' : 'По запросу'}
Срок выполнения: ${deadline || 'По согласованию'}

О компании:
- ООО «Асгард Сервис» — российская сервисная компания нефтегазового сектора
- Опыт работы на платформе «Приразломная» в Арктике
- Квалифицированные специалисты с допусками (НАКС, газоопасные работы, высота)
- Собственное оборудование

Формат:
1. Заголовок и обращение (1-2 предложения)
2. Описание предлагаемых услуг (2-3 абзаца)
3. Наши преимущества (4-5 пунктов)
4. Условия, стоимость и сроки
5. Контактная информация

Пиши профессионально, развёрнуто, но без воды.`;

      const aiResult = await aiProvider.complete({
        system: 'Ты — профессиональный менеджер по продажам сервисной компании. Составляешь коммерческие предложения.',
        messages: [{ role: 'user', content: prompt }],
        maxTokens: 2000,
        temperature: 0.7
      });

      const tkpText = aiResult.text || '';

      await logUsage(db, request.user.id, null, aiResult);

      return { success: true, tkp: tkpText };
    } catch (error) {
      fastify.log.error({ err: error }, 'TKP generation error');
      return reply.code(500).send({ success: false, message: 'Ошибка генерации ТКП' });
    }
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // БЛОК 4.5: ГЕНЕРАЦИЯ И СОЗДАНИЕ ТКП ЧЕРЕЗ МИМИР
  // ═══════════════════════════════════════════════════════════════════════════

  fastify.post('/suggest-tkp', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    const { tender_id, work_id, customer_name, description, mode } = request.body;
    const user = request.user;

    try {
      // 1. Собрать контекст из БД
      let context = '';
      let customerData = {};
      let tenderData = {};

      if (tender_id) {
        const t = await db.query(`
          SELECT t.*, c.address, c.phone, c.email, c.contact_person, c.kpp
          FROM tenders t
          LEFT JOIN customers c ON c.inn = t.customer_inn
          WHERE t.id = $1
        `, [tender_id]);
        if (t.rows[0]) {
          tenderData = t.rows[0];
          context += 'Тендер: ' + tenderData.tender_title + '\n';
          context += 'Заказчик: ' + tenderData.customer_name + ' (ИНН: ' + tenderData.customer_inn + ')\n';
          if (tenderData.tender_description) context += 'Описание: ' + tenderData.tender_description + '\n';
          if (tenderData.tender_sum) context += 'Бюджет: ' + tenderData.tender_sum + ' руб.\n';
          customerData = {
            name: tenderData.customer_name,
            inn: tenderData.customer_inn,
            address: tenderData.address || '',
            phone: tenderData.phone || '',
            email: tenderData.email || '',
            contact_person: tenderData.contact_person || '',
            kpp: tenderData.kpp || ''
          };
        }
      }

      if (work_id) {
        const w = await db.query('SELECT * FROM works WHERE id = $1', [work_id]);
        if (w.rows[0]) {
          const work = w.rows[0];
          context += 'Работа: ' + work.work_title + ' (' + work.work_number + ')\n';
          context += 'Заказчик: ' + work.customer_name + '\n';
          if (work.work_description) context += 'Описание: ' + work.work_description + '\n';
          if (!customerData.name) {
            customerData.name = work.customer_name;
            customerData.inn = work.customer_inn || '';
          }
        }
      }

      if (customer_name && !customerData.name) {
        customerData.name = customer_name;
        const c = await db.query(
          'SELECT * FROM customers WHERE LOWER(name) LIKE $1 LIMIT 1',
          ['%' + customer_name.toLowerCase() + '%']
        );
        if (c.rows[0]) {
          customerData = {
            name: c.rows[0].name,
            inn: c.rows[0].inn || '',
            address: c.rows[0].address || c.rows[0].legal_address || '',
            phone: c.rows[0].phone || '',
            email: c.rows[0].email || '',
            contact_person: c.rows[0].contact_person || '',
            kpp: c.rows[0].kpp || ''
          };
        }
      }

      if (description) context += 'Дополнительно: ' + description + '\n';

      // 2. Загрузить настройки НДС
      const settingsRow = await db.query("SELECT value_json FROM settings WHERE key = 'app'");
      const vatPct = settingsRow.rows[0]
        ? (JSON.parse(settingsRow.rows[0].value_json || '{}').vat_pct || 22)
        : 22;

      // 3. Сгенерировать через AI
      const prompt = 'На основе данных создай структурированное коммерческое предложение (ТКП).\n\n' +
        'ДАННЫЕ:\n' + (context || 'Описание: ' + (description || 'Сервисные работы')) + '\n\n' +
        'ПРАВИЛА:\n' +
        '- Компания: ООО «Асгард Сервис» — промышленный сервис (химическая очистка, гидродинамическая очистка, HVAC)\n' +
        '- НДС: ' + vatPct + '%\n' +
        '- Разбей работы на 3-8 логичных позиций (не меньше 3)\n' +
        '- Цены должны быть реалистичными для промышленного сервиса (от 50 000 до 2 000 000 руб. за позицию)\n' +
        '- Единицы: усл., компл., шт., м², п.м., т., час, смена\n' +
        '- Сроки: обычно 5-15 рабочих дней\n' +
        '- Условия оплаты: обычно "Аванс 50% по договору, остаток 50% по акту выполненных работ"\n\n' +
        'ОТВЕТ СТРОГО В JSON (без markdown, без ```, только чистый JSON):\n' +
        '{\n' +
        '  "subject": "Название ТКП",\n' +
        '  "work_description": "Подробное описание работ (2-3 предложения)",\n' +
        '  "items": [\n' +
        '    {"name": "Название работы", "unit": "усл.", "qty": 1, "price": 280000, "total": 280000}\n' +
        '  ],\n' +
        '  "deadline": "10 рабочих дней с момента допуска на объект",\n' +
        '  "payment_terms": "Аванс 50% по договору, остаток 50% по акту выполненных работ",\n' +
        '  "notes": "Дополнительные условия (1-2 предложения)"\n' +
        '}';

      const aiResult = await aiProvider.complete({
        system: 'Ты — менеджер по продажам ООО «Асгард Сервис». Генерируешь коммерческие предложения. Отвечай ТОЛЬКО валидным JSON без обёрток.',
        messages: [{ role: 'user', content: prompt }],
        maxTokens: 2000,
        temperature: 0.5
      });

      // 4. Парсинг ответа (агрессивный).
      // Реальный прод-инцидент: DeepSeek вернул content="" (все completion-токены
      // ушли в reasoning_content) → JSON.parse('') бросал → 500 «невалидный JSON».
      // ВАЖНО: ai-provider НЕ возвращает .reasoning — reasoning лежит только в
      // _rawMessage.reasoning_content (см. src/services/ai-provider.js:619-632).
      // Пробуем content, затем reasoning_content; если пусто — ОДИН повтор.
      function extractTkpJson(result) {
        if (!result) return null;
        const raw = result._rawMessage || {};
        const candidates = [result.text, result.reasoning, raw.reasoning_content, raw.reasoning];
        for (const src of candidates) {
          let text = String(src || '').trim();
          if (!text) continue;
          text = text.replace(/^```json\s*/i, '').replace(/\s*```$/i, '').trim();
          const firstBrace = text.indexOf('{');
          const lastBrace = text.lastIndexOf('}');
          if (firstBrace >= 0 && lastBrace > firstBrace) {
            text = text.substring(firstBrace, lastBrace + 1);
          }
          try { return JSON.parse(text); } catch (_) { /* пробуем следующий источник */ }
        }
        return null;
      }

      let tkpData = extractTkpJson(aiResult);
      if (!tkpData) {
        // Повтор: просим тот же JSON, но коротко и без «размышлений».
        try {
          const retry = await aiProvider.complete({
            system: 'Отвечай ТОЛЬКО валидным JSON без обёрток и пояснений.',
            messages: [{ role: 'user', content: prompt }],
            maxTokens: 2000,
            temperature: 0.2
          });
          tkpData = extractTkpJson(retry);
        } catch (_) { /* повтор не удался — ниже отдадим понятную ошибку */ }
      }
      if (!tkpData) {
        return reply.code(502).send({
          success: false,
          message: 'AI вернул пустой ответ. Повторите запрос через несколько секунд.'
        });
      }

      // mode='items' — вернуть только строки работ
      if (mode === 'items') {
        return { success: true, items: tkpData.items || [], description: tkpData.work_description || '' };
      }
      if (mode === 'description') {
        return { success: true, description: tkpData.work_description || '' };
      }

      // 5. Создать черновик ТКП в БД
      const items = tkpData.items || [];
      let subtotal = 0;
      items.forEach(function(i) { subtotal += (i.total || i.qty * i.price || 0); });
      // НДС в целых копейках (канон D-181 / vatFromBase). Math.round до рублей
      // давал «база + НДС ≠ ИТОГО» в клиентском PDF.
      const { vatFromBase } = require('../services/tkp-ai-draft');
      const vatTotals = vatFromBase(subtotal, vatPct);
      const vatSum = vatTotals.vat;
      const totalWithVat = vatTotals.total;

      const itemsJson = JSON.stringify({
        vat_pct: vatPct,
        items: items,
        subtotal: vatTotals.base,
        vat_sum: vatSum,
        total_with_vat: totalWithVat,
        payment_terms: tkpData.payment_terms || '',
        author_name: 'Кудряшов О.С.',
        author_position: 'Генеральный директор',
        notes: tkpData.notes || ''
      });

      const result = await db.query(`
        INSERT INTO tkp (subject, tender_id, work_id, customer_name, customer_inn,
                          contact_person, contact_phone, contact_email,
                          customer_address, work_description,
                          items, total_sum, deadline, validity_days,
                          author_id, source)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,'mimir')
        RETURNING *
      `, [
        tkpData.subject || 'ТКП',
        tender_id || null, work_id || null,
        customerData.name || null, customerData.inn || null,
        customerData.contact_person || null, customerData.phone || null,
        customerData.email || null, customerData.address || null,
        tkpData.work_description || null,
        itemsJson, totalWithVat,
        tkpData.deadline || null, 30,
        user.id
      ]);

      const tkp = result.rows[0];

      await logUsage(db, user.id, null, aiResult);

      return {
        success: true,
        tkp_id: tkp.id,
        tkp_number: tkp.tkp_number,
        subject: tkp.subject,
        total_sum: totalWithVat,
        customer_name: customerData.name,
        items_count: items.length,
        message: 'Создано ' + tkp.tkp_number + ': "' + tkp.subject + '". ' + items.length + ' позиций, итого ' + totalWithVat.toLocaleString('ru-RU') + ' \u20BD (с НДС ' + vatPct + '%)'
      };

    } catch (error) {
      fastify.log.error({ err: error }, 'Mimir suggest-tkp error');
      return reply.code(500).send({ success: false, message: 'Ошибка генерации ТКП: ' + error.message });
    }
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // AI-ХАРАКТЕРИСТИКА СОТРУДНИКА
  // ═══════════════════════════════════════════════════════════════════════════

  fastify.post('/employee-summary', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    const { employee_id } = request.body;
    if (!employee_id) return reply.code(400).send({ success: false, message: 'employee_id обязателен' });

    try {
      // 1. Основные данные сотрудника
      const empResult = await db.query('SELECT * FROM employees WHERE id = $1', [employee_id]);
      const emp = empResult.rows[0];
      if (!emp) return reply.code(404).send({ success: false, message: 'Сотрудник не найден' });

      // 2. Анкета-характеристика (worker_profiles)
      let profile = null;
      try {
        const profResult = await db.query(
          'SELECT * FROM worker_profiles WHERE user_id = $1 ORDER BY updated_at DESC LIMIT 1',
          [emp.user_id || employee_id]
        );
        profile = profResult.rows[0] || null;
      } catch (_) {
        // Таблица может не существовать — не критично
      }

      // 3. Отзывы РП
      const reviews = await db.query(`
        SELECT r.rating, r.comment, r.created_at,
               w.work_title, u.name as reviewer_name
        FROM employee_reviews r
        LEFT JOIN works w ON w.id = r.work_id
        LEFT JOIN users u ON u.id = r.pm_id
        WHERE r.employee_id = $1
        ORDER BY r.created_at DESC LIMIT 10
      `, [employee_id]);

      // 4. История работ (назначения)
      const assigns = await db.query(`
        SELECT ea.date_from, ea.date_to, ea.role,
               w.work_title, w.work_number, w.customer_name, w.work_status, w.city
        FROM employee_assignments ea
        JOIN works w ON w.id = ea.work_id
        WHERE ea.employee_id = $1
        ORDER BY ea.date_from DESC LIMIT 15
      `, [employee_id]);

      // 5. Допуски и квалификация
      const permits = Array.isArray(emp.permits) ? emp.permits : [];

      // 6. Зарплатные данные (средний доход)
      let avgPay = null;
      try {
        const payResult = await db.query(`
          SELECT AVG(pi.base_amount + COALESCE(pi.bonus,0)) as avg_total,
                 SUM(pi.days_worked) as total_days
          FROM payroll_items pi
          WHERE pi.employee_id = $1
            AND pi.base_amount > 0
        `, [employee_id]);
        if (payResult.rows[0]?.avg_total) {
          avgPay = {
            avg_total: Math.round(parseFloat(payResult.rows[0].avg_total)),
            total_days: parseInt(payResult.rows[0].total_days) || 0
          };
        }
      } catch (_) {}

      // ─── Собрать контекст для AI ───
      let context = 'ДАННЫЕ О СОТРУДНИКЕ:\n';
      context += 'ФИО: ' + (emp.fio || emp.full_name || '—') + '\n';
      context += 'Должность: ' + (emp.position || emp.role_tag || '—') + '\n';
      context += 'Разряд: ' + (emp.grade || '—') + '\n';
      context += 'Бригада: ' + (emp.brigade || '—') + '\n';
      context += 'Квалификация: ' + (emp.qualification_name || '—') + ' ' + (emp.qualification_grade || '') + '\n';
      context += 'Город: ' + (emp.city || '—') + '\n';
      context += 'В компании с: ' + (emp.hire_date || emp.employment_date || '—') + '\n';
      context += 'Активен: ' + (emp.is_active ? 'Да' : 'Уволен') + '\n';
      context += 'Контракт: ' + (emp.contract_type || 'labor') + '\n';
      context += 'Дневная ставка: ' + (emp.day_rate || '—') + ' ₽\n';
      context += 'Рейтинг: ' + (emp.rating_avg || '—') + '/10 (' + (emp.rating_count || 0) + ' отзывов)\n';

      // Допуски
      context += '\nДОПУСКИ:\n';
      if (emp.naks) context += 'НАКС: ' + emp.naks + ' (удостоверение ' + (emp.naks_number || '—') + ', до ' + (emp.naks_expiry || '—') + ')\n';
      if (emp.imt_number) context += 'ИМТ: ' + emp.imt_number + ' (до ' + (emp.imt_expires || '—') + ')\n';
      if (emp.fsb_pass) context += 'ФСБ-допуск: ' + emp.fsb_pass + '\n';
      if (permits.length > 0) context += 'Допуски: ' + permits.join(', ') + '\n';
      if (emp.skills && emp.skills.length) context += 'Навыки: ' + emp.skills.join(', ') + '\n';

      // Анкета-характеристика
      if (profile && profile.data) {
        context += '\nАНКЕТА-ХАРАКТЕРИСТИКА (от РП):\n';
        try {
          const pData = typeof profile.data === 'string' ? JSON.parse(profile.data) : profile.data;
          for (const [key, val] of Object.entries(pData)) {
            if (val && typeof val === 'object' && val.value) {
              context += key + ': ' + val.value;
              if (val.comment) context += ' (комментарий: ' + val.comment + ')';
              context += '\n';
            } else if (val && typeof val !== 'object') {
              context += key + ': ' + val + '\n';
            }
          }
        } catch (_) {}
      }

      // Отзывы
      if (reviews.rows.length > 0) {
        context += '\nОТЗЫВЫ РП (' + reviews.rows.length + ' шт.):\n';
        reviews.rows.forEach((r, i) => {
          const date = r.created_at ? new Date(r.created_at).toLocaleDateString('ru-RU') : '';
          context += (i + 1) + '. Оценка ' + r.rating + '/10';
          if (r.work_title) context += ' (работа: ' + r.work_title + ')';
          if (r.reviewer_name) context += ' от ' + r.reviewer_name;
          if (date) context += ' [' + date + ']';
          if (r.comment) context += ': ' + r.comment;
          context += '\n';
        });
      }

      // История работ
      if (assigns.rows.length > 0) {
        context += '\nИСТОРИЯ РАБОТ (' + assigns.rows.length + ' назначений):\n';
        assigns.rows.forEach(a => {
          const from = a.date_from ? new Date(a.date_from).toLocaleDateString('ru-RU') : '?';
          const to = a.date_to ? new Date(a.date_to).toLocaleDateString('ru-RU') : 'по н.в.';
          context += '• ' + from + '–' + to + ': ' + (a.work_title || '—') + ' (' + (a.customer_name || '—') + ', ' + (a.city || '—') + ') роль: ' + (a.role || '—') + '\n';
        });
      }

      // Зарплата
      if (avgPay) {
        context += '\nЗАРПЛАТА:\n';
        context += 'Средний доход: ~' + avgPay.avg_total.toLocaleString('ru-RU') + ' ₽/месяц\n';
        context += 'Всего отработано: ' + avgPay.total_days + ' дней\n';
      }

      // ─── Генерация через AI ───
      const aiResult = await aiProvider.complete({
        system: `Ты — HR-аналитик ООО «Асгард Сервис» (промышленный сервис: химическая очистка, гидрочистка, HVAC на НПЗ и нефтегазовых объектах).

Составь КРАТКУЮ (5-8 предложений) деловую характеристику сотрудника.

Структура:
1. Кто: ФИО, должность, стаж в компании (1 предложение)
2. Опыт: на каких объектах/заказчиках работал, основные роли (1-2 предложения)
3. Качества: на основе анкеты и отзывов РП — сильные стороны и зоны роста (2-3 предложения)
4. Рекомендация: на какие задачи/проекты рекомендуется (1 предложение)

Правила:
- Пиши по-деловому, без воды, конкретно
- Если данных мало — пиши что есть, не додумывай
- Если рейтинг низкий или есть проблемы — упомяни корректно
- Используй факты из данных, не общие фразы
- НЕ используй маркдаун, только текст`,
        messages: [{ role: 'user', content: context }],
        maxTokens: 800,
        temperature: 0.4
      });

      const summary = (aiResult.text || '').trim();

      return {
        success: true,
        employee_id: employee_id,
        fio: emp.fio || emp.full_name,
        summary: summary,
        data_sources: {
          has_profile: !!profile,
          reviews_count: reviews.rows.length,
          assignments_count: assigns.rows.length,
          has_payroll: !!avgPay
        }
      };

    } catch (error) {
      fastify.log.error({ err: error }, 'Employee summary error');
      return reply.code(500).send({ success: false, message: 'Ошибка генерации: ' + error.message });
    }
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // БЛОК 5: АДМИН-ПАНЕЛЬ AI
  // ═══════════════════════════════════════════════════════════════════════════

  // Статистика использования AI
  fastify.get('/admin/usage', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    const user = request.user;

    if (!mimirData.hasFullAccess(user?.role)) {
      return reply.code(403).send({ success: false, message: 'Нет доступа' });
    }

    try {
      // Общая статистика
      const total = await db.query(`
        SELECT
          COUNT(*) as total_requests,
          SUM(tokens_input) as total_input_tokens,
          SUM(tokens_output) as total_output_tokens,
          AVG(duration_ms) as avg_duration_ms,
          COUNT(CASE WHEN success = FALSE THEN 1 END) as failed_requests
        FROM mimir_usage_log
        WHERE created_at > NOW() - INTERVAL '30 days'
      `);

      // По дням
      const byDay = await db.query(`
        SELECT
          DATE(created_at) as date,
          COUNT(*) as requests,
          SUM(tokens_input + tokens_output) as tokens
        FROM mimir_usage_log
        WHERE created_at > NOW() - INTERVAL '7 days'
        GROUP BY DATE(created_at)
        ORDER BY date DESC
      `);

      // Топ пользователей
      const topUsers = await db.query(`
        SELECT
          u.name as user_name,
          COUNT(*) as requests,
          SUM(l.tokens_input + l.tokens_output) as tokens
        FROM mimir_usage_log l
        JOIN users u ON l.user_id = u.id
        WHERE l.created_at > NOW() - INTERVAL '30 days'
        GROUP BY u.id, u.name
        ORDER BY tokens DESC
        LIMIT 10
      `);

      return {
        success: true,
        usage: {
          summary: total.rows[0],
          byDay: byDay.rows,
          topUsers: topUsers.rows
        }
      };
    } catch (e) {
      fastify.log.error('Usage stats error:', e.message);
      return { success: false, message: 'Ошибка получения статистики' };
    }
  });

  // Текущая конфигурация AI
  fastify.get('/admin/config', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    const user = request.user;

    if (!mimirData.hasFullAccess(user?.role)) {
      return reply.code(403).send({ success: false, message: 'Нет доступа' });
    }

    const config = aiProvider.getConfig();

    // Маскируем ключи
    return {
      success: true,
      config: {
        provider: config.provider,
        model: config.model,
        maxTokens: config.maxTokens,
        temperature: config.temperature,
        hasAnthropicKey: config.hasAnthropicKey,
        hasOpenAIKey: config.hasOpenAIKey
      }
    };
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // ВСПОМОГАТЕЛЬНЫЕ ФУНКЦИИ
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Извлечение содержимого файла
   */
  async function extractFileContent(buffer, filename, mimetype) {
    const ext = path.extname(filename).toLowerCase();

    try {
      // PDF → текст
      if (ext === '.pdf') {
        const pdfParse = require('pdf-parse');
        const data = await pdfParse(buffer);
        return { type: 'text', content: data.text.substring(0, 100000), pages: data.numpages };
      }

      // DOCX → текст
      if (ext === '.docx') {
        const mammoth = require('mammoth');
        const result = await mammoth.extractRawText({ buffer });
        return { type: 'text', content: result.value.substring(0, 100000) };
      }

      // Excel → текст
      if (['.xlsx', '.xls'].includes(ext)) {
        const ExcelJS = require('exceljs');
        const workbook = new ExcelJS.Workbook();
        await workbook.xlsx.load(buffer);

        let text = '';
        workbook.eachSheet((sheet, sheetId) => {
          text += `\n=== Лист: ${sheet.name} ===\n`;
          sheet.eachRow((row, rowNum) => {
            const vals = [];
            row.eachCell((cell, colNum) => {
              vals.push(String(cell.value ?? ''));
            });
            text += vals.join(' | ') + '\n';
          });
        });
        return { type: 'text', content: text.substring(0, 100000) };
      }

      // CSV
      if (ext === '.csv') {
        return { type: 'text', content: buffer.toString('utf8').substring(0, 100000) };
      }

      // Изображения → base64 для Claude Vision
      if (mimetype?.startsWith('image/')) {
        const supportedTypes = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];
        if (!supportedTypes.includes(mimetype)) {
          return { type: 'text', content: `[Неподдерживаемый формат изображения: ${mimetype}]` };
        }
        return {
          type: 'image',
          media_type: mimetype,
          data: buffer.toString('base64')
        };
      }

      // TXT и прочие текстовые
      return { type: 'text', content: buffer.toString('utf8').substring(0, 100000) };

    } catch (e) {
      fastify.log.error('File extraction error:', e.message);
      return { type: 'text', content: `[Ошибка чтения файла: ${e.message}]` };
    }
  }

  /**
   * Автогенерация заголовка диалога
   */
  async function generateTitle(db, conversationId, userMessage, assistantResponse) {
    try {
      // Единый модуль с основным чатом: правила чистки и лимиты одни.
      const titleSvc = require('../services/mimir-title');
      const title = await titleSvc.generateChatTitle({
        text: String(userMessage || ''),
        complete: (args) => aiProvider.complete(args)
      });

      await db.query(
        'UPDATE mimir_conversations SET title = $1 WHERE id = $2',
        [title, conversationId]
      );

      return title;
    } catch (e) {
      // Ignore errors
      return null;
    }
  }

  /**
   * Логирование использования AI
   */
  async function logUsage(db, userId, conversationId, aiResult) {
    try {
      const prov = aiResult.provider || (aiProvider.getProvider && aiProvider.getProvider()) || 'unknown';
      const mdl = aiResult.model || (aiProvider.getConfig && aiProvider.getConfig()?.model) || 'unknown';
      await db.query(`
        INSERT INTO mimir_usage_log (user_id, conversation_id, provider, model, tokens_input, tokens_output, duration_ms, success)
        VALUES ($1, $2, $3, $4, $5, $6, $7, TRUE)
      `, [
        userId,
        conversationId,
        prov,
        mdl,
        aiResult.usage?.inputTokens || 0,
        aiResult.usage?.outputTokens || 0,
        aiResult.durationMs || 0
      ]);
    } catch (e) {
      // Ignore logging errors
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // УНИВЕРСАЛЬНОЕ АВТОЗАПОЛНЕНИЕ ФОРМ — POST /mimir/suggest-form
  // ═══════════════════════════════════════════════════════════════════════════

  fastify.post('/suggest-form', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    const { form_type, context = {} } = request.body || {};
    if (!form_type) return reply.code(400).send({ error: 'form_type обязателен' });

    try {
      let systemPrompt = '';
      let userPrompt = '';
      let dbContext = '';

      // ── Контекст из БД по типу формы ──
      switch (form_type) {

        case 'contract': {
          // Договор: подтянуть данные контрагента и тендера
          const { counterparty_id, tender_id, existing_fields = {} } = context;
          if (counterparty_id) {
            const c = await db.query('SELECT * FROM customers WHERE inn = $1', [counterparty_id]);
            if (c.rows[0]) dbContext += 'Контрагент: ' + JSON.stringify(c.rows[0]) + '\n';
          }
          if (tender_id) {
            const t = await db.query('SELECT tender_title, tender_description, tender_sum, customer_name, deadline FROM tenders WHERE id = $1', [tender_id]);
            if (t.rows[0]) dbContext += 'Тендер: ' + JSON.stringify(t.rows[0]) + '\n';
          }
          systemPrompt = 'Ты AI-ассистент CRM-системы АСГАРД. Помоги заполнить форму договора. Верни JSON с полями: number, subject, start_date (YYYY-MM-DD), end_date, amount, responsible, comment. Только те поля, которые можешь уверенно заполнить на основе контекста. Не выдумывай данные.';
          userPrompt = 'Контекст:\n' + dbContext + '\nУже заполнено: ' + JSON.stringify(existing_fields) + '\nЗаполни оставшиеся поля формы договора.';
          break;
        }

        case 'customer': {
          // Контрагент: поиск по ИНН/названию — возвращаем только безопасные поля
          const SAFE_CUSTOMER_FIELDS = ['inn', 'kpp', 'name', 'full_name', 'address', 'contact_person', 'phone', 'email'];
          const pickSafe = (row) => {
            const safe = {};
            SAFE_CUSTOMER_FIELDS.forEach(k => { if (row[k]) safe[k] = row[k]; });
            return safe;
          };
          const { inn, name, search_query, existing_fields = {} } = context;
          if (inn) {
            const c = await db.query('SELECT inn, kpp, name, full_name, address, contact_person, phone, email FROM customers WHERE inn = $1', [inn]);
            if (c.rows[0]) {
              return reply.send({ fields: pickSafe(c.rows[0]), source: 'database' });
            }
          }
          if (name || search_query) {
            const q = name || search_query;
            const c = await db.query('SELECT inn, kpp, name, full_name, address, contact_person, phone, email FROM customers WHERE LOWER(name) LIKE $1 LIMIT 3', ['%' + q.toLowerCase() + '%']);
            if (c.rows[0]) {
              return reply.send({ fields: pickSafe(c.rows[0]), source: 'database' });
            }
          }
          systemPrompt = 'Ты AI-ассистент. Помоги заполнить форму контрагента. Верни JSON с полями: name, full_name, inn, kpp, address, contact_person, phone, email. Только те что можешь уверенно определить.';
          userPrompt = 'Запрос: ' + (search_query || name || inn || '') + '\nУже заполнено: ' + JSON.stringify(existing_fields);
          break;
        }

        case 'correspondence': {
          // Корреспонденция — поля согласованы с фронтендом (subject, note, counterparty)
          const { direction, existing_fields = {} } = context;
          systemPrompt = 'Ты AI-ассистент CRM АСГАРД. Помоги заполнить форму корреспонденции (' + (direction === 'outgoing' ? 'исходящий' : 'входящий') + ' документ). Верни JSON с полями: subject (тема документа), note (примечание/содержание), counterparty (организация-отправитель/получатель), contact_person (контактное лицо). Основывайся на контексте. Только те поля что можешь уверенно заполнить.';
          userPrompt = 'Направление: ' + (direction || 'unknown') + '\nУже заполнено: ' + JSON.stringify(existing_fields) + '\nПредложи значения для оставшихся полей.';
          break;
        }

        case 'proxy': {
          // Доверенность
          const { employee_id, existing_fields = {} } = context;
          if (employee_id) {
            const e = await db.query('SELECT name, position, department FROM employees WHERE id = $1', [employee_id]);
            if (e.rows[0]) dbContext += 'Сотрудник: ' + JSON.stringify(e.rows[0]) + '\n';
          }
          systemPrompt = 'Ты AI-ассистент CRM АСГАРД. Помоги заполнить форму доверенности. Верни JSON с полями которые можешь уверенно заполнить: subject, valid_from (YYYY-MM-DD), valid_to, powers_text.';
          userPrompt = dbContext + '\nУже заполнено: ' + JSON.stringify(existing_fields);
          break;
        }

        case 'pass_request': {
          // Заявка на пропуск
          const { employee_id, work_id, existing_fields = {} } = context;
          if (employee_id) {
            const e = await db.query('SELECT name, position, phone FROM employees WHERE id = $1', [employee_id]);
            if (e.rows[0]) dbContext += 'Сотрудник: ' + JSON.stringify(e.rows[0]) + '\n';
          }
          if (work_id) {
            const w = await db.query('SELECT work_title, customer_name, city, address FROM works WHERE id = $1', [work_id]);
            if (w.rows[0]) dbContext += 'Работа: ' + JSON.stringify(w.rows[0]) + '\n';
          }
          systemPrompt = 'Ты AI-ассистент CRM АСГАРД. Помоги заполнить заявку на пропуск. Верни JSON с полями: object_name, object_address, date_from (YYYY-MM-DD), date_to, purpose.';
          userPrompt = dbContext + '\nУже заполнено: ' + JSON.stringify(existing_fields);
          break;
        }

        default:
          return reply.code(400).send({ error: 'Неизвестный form_type: ' + form_type });
      }

      // Если нет промпта — нечего делать
      if (!systemPrompt) {
        return reply.send({ fields: {}, message: 'Недостаточно контекста' });
      }

      // ── Вызов AI ──
      const aiResult = await aiProvider.complete({
        system: systemPrompt,
        messages: [{ role: 'user', content: userPrompt }],
        maxTokens: 1000,
        temperature: 0.3
      });

      // Парсим JSON из ответа
      let fields = {};
      try {
        const text = aiResult.text || aiResult.content || '';
        const jsonMatch = text.match(/\{[\s\S]*\}/);
        if (jsonMatch) {
          fields = JSON.parse(jsonMatch[0]);
        }
      } catch (_) {
        // Не удалось распарсить — вернём пустое
      }

      // Фильтруем пустые значения
      Object.keys(fields).forEach(k => {
        if (fields[k] === null || fields[k] === undefined || fields[k] === '') {
          delete fields[k];
        }
      });

      return reply.send({ fields, source: 'ai' });

    } catch (error) {
      fastify.log.error({ err: error }, 'Mimir suggest-form error');
      return reply.code(500).send({ error: 'Ошибка AI: ' + error.message });
    }
  });
  // ═══ H1: Мимир-автоответчик для просчётов ═══

  /**
   * POST /api/mimir/auto-respond
   * Внутренний эндпоинт: Мимир анализирует комментарий директора и отвечает в чат.
   * Body: { estimate_id, chat_id, trigger_action, director_comment, director_name }
   */
  fastify.post('/auto-respond', { preHandler: [fastify.authenticate] }, async (request, reply) => {
    const { estimate_id, chat_id, trigger_action, director_comment, director_name } = request.body || {};
    if (!estimate_id || !chat_id || !trigger_action || !director_comment) {
      return reply.code(400).send({ error: 'estimate_id, chat_id, trigger_action, director_comment required' });
    }

    const startTime = Date.now();

    try {
      // 1. Проверить mimir_auto_config
      const configResult = await db.query(
        "SELECT * FROM mimir_auto_config WHERE entity_type = 'estimate' AND trigger_action = $1 AND enabled = true",
        [trigger_action]
      );
      if (!configResult.rows[0]) {
        return reply.send({ skipped: true, reason: 'auto-respond disabled for this action' });
      }
      const config = configResult.rows[0];

      // 2. Получить mimir_bot user id
      const botResult = await db.query("SELECT id FROM users WHERE login = 'mimir_bot' LIMIT 1");
      const botUserId = botResult.rows[0]?.id;
      if (!botUserId) {
        return reply.code(500).send({ error: 'mimir_bot user not found' });
      }

      // 3. Получить контекст: estimate + calculation + аналоги
      const estResult = await db.query('SELECT * FROM estimates WHERE id = $1', [estimate_id]);
      const estimate = estResult.rows[0];
      if (!estimate) return reply.code(404).send({ error: 'Просчёт не найден' });

      let calcData = null;
      try {
        const calcResult = await db.query(
          'SELECT * FROM estimate_calculation_data WHERE estimate_id = $1 ORDER BY version_no DESC LIMIT 1',
          [estimate_id]
        );
        calcData = calcResult.rows[0] || null;
      } catch (e) { /* ok */ }

      let analogs = [];
      try {
        const analogsResult = await db.query(
          "SELECT title, total_cost, total_with_margin, margin_pct, crew_count, work_days FROM estimates WHERE id != $1 AND work_type = $2 AND approval_status = 'approved' ORDER BY created_at DESC LIMIT 3",
          [estimate_id, estimate.work_type]
        );
        analogs = analogsResult.rows;
      } catch (e) { /* ok */ }

      // PM name
      let pmName = 'РП';
      if (estimate.pm_id) {
        const pmResult = await db.query('SELECT name FROM users WHERE id = $1', [estimate.pm_id]);
        pmName = pmResult.rows[0]?.name || 'РП';
      }

      // 4. Собрать расчёт summary с детализацией по блокам
      let calcSummary = 'Расчёт пока не создан.';
      if (calcData) {
        const fmt = v => Math.round(Number(v) || 0).toLocaleString('ru-RU');

        const parseBlock = (json) => {
          try {
            const arr = typeof json === 'string' ? JSON.parse(json) : (json || []);
            return arr.map(r => ({
              name: r.item || r.role || r.description || '—',
              total: Number(r.total || r.amount || 0)
            }));
          } catch { return []; }
        };

        const blockSection = (label, rows) => {
          if (!rows.length) return null;
          const sum = rows.reduce((s, r) => s + r.total, 0);
          const lines = rows.map(r => `  • ${r.name}: ${fmt(r.total)} ₽`).join('\n');
          return `${label} (итого ${fmt(sum)} ₽):\n${lines}`;
        };

        const personnel  = parseBlock(calcData.personnel_json);
        const currCosts  = parseBlock(calcData.current_costs_json);
        const travel     = parseBlock(calcData.travel_json);
        const transport  = parseBlock(calcData.transport_json);
        const chemistry  = parseBlock(calcData.chemistry_json);

        const parts = [
          blockSection('ПЕРСОНАЛ', personnel),
          blockSection('ТЕКУЩИЕ РАСХОДЫ', currCosts),
          blockSection('КОМАНДИРОВОЧНЫЕ', travel),
          blockSection('ТРАНСПОРТ', transport),
          blockSection('ХИМИЯ/МАТЕРИАЛЫ', chemistry),
        ].filter(Boolean);

        const contPct = calcData.contingency_pct || 5;
        const contAmt = Number(calcData.contingency_amount || 0);
        parts.push(`НЕПРЕДВИДЕННЫЕ (${contPct}%): ${fmt(contAmt)} ₽`);
        parts.push(`─────────────────────`);
        parts.push(`ИТОГО себестоимость: ${fmt(calcData.total_cost)} ₽`);
        parts.push(`Клиенту (с маржой): ${fmt(calcData.total_with_margin)} ₽`);
        parts.push(`Маржа: ${calcData.margin_pct || '?'}%`);

        calcSummary = parts.join('\n');
      }

      let analogsSummary = 'Аналогов нет.';
      if (analogs.length > 0) {
        analogsSummary = analogs.map(a =>
          `- ${a.title}: себес ${a.total_cost}₽, клиенту ${a.total_with_margin}₽, маржа ${a.margin_pct}%, бригада ${a.crew_count} чел, ${a.work_days} дней`
        ).join('\n');
      }

      // 5. System prompt
      const systemPrompt = `Ты Мимир — ИИ-ассистент ООО «Асгард-Сервис». Директор ${director_name || 'директор'} оставил комментарий к просчёту.

ПРОСЧЁТ: ${estimate.title || estimate.object_name || 'Без названия'}
Заказчик: ${estimate.customer || '—'}
Объект: ${estimate.object_city || '—'}, ${estimate.object_distance_km || '?'} км
Тип работ: ${estimate.work_type || '—'}
Бригада: ${estimate.crew_count || '?'} чел, ${estimate.work_days || '?'} раб. дней

РАСЧЁТ (себестоимость):
${calcSummary}

КОММЕНТАРИЙ ДИРЕКТОРА (${trigger_action}):
"${director_comment}"

АНАЛОГИЧНЫЕ ПРОЕКТЫ:
${analogsSummary}

ТВОЯ ЗАДАЧА:
1. Начни с фразы "Пока ждём ответа от ${pmName}, я посмотрел информацию и вот что могу сказать:"
2. Проанализируй комментарий директора
3. Если можешь помочь — дай конкретные цифры, сравнения с аналогами, пересчитай если нужно
4. Если не можешь — напиши: "Я хотел помочь, но не смог найти достаточно информации по этому вопросу. Ждём, что скажет ${pmName}."
5. Если видишь риск (маржа падает ниже 15%, себестоимость превышает аналоги на >30%) — предупреди

ПРАВИЛА:
- Отвечай по-русски
- Будь конкретным — цифры, проценты, суммы
- Ссылайся на аналоги если есть
- Не принимай решение за директора или РП — только рекомендуй
- Максимум 200 слов
- Используй тарифы и формулы из расчётного движка (ФОТ 55%, накладные 15%, расходные 3%, непредвиденные 5%)`;

      // 6. Вызвать AI
      const aiResult = await aiProvider.complete({
        system: systemPrompt,
        messages: [{ role: 'user', content: director_comment }],
        maxTokens: config.max_tokens || 8000,
        temperature: 0.4
      });

      const responseText = aiResult.text || '';
      const durationMs = Date.now() - startTime;

      // 7. Определить сценарий
      let scenario = 'can_help';
      if (responseText.includes('не смог найти достаточно информации') || responseText.includes('Ждём, что скажет')) {
        scenario = 'cannot_help';
      }
      if (responseText.includes('предупред') || responseText.includes('риск') || responseText.includes('ниже 15%')) {
        scenario = 'warning';
      }

      // 8. Записать сообщение в чат от mimir_bot
      const msgMetadata = {
        confidence: scenario === 'can_help' ? 'high' : scenario === 'warning' ? 'medium' : 'low',
        trigger_action,
        scenario,
        tokens_input: aiResult.usage?.inputTokens || 0,
        tokens_output: aiResult.usage?.outputTokens || 0
      };
      const { rows: [mimirMsg] } = await db.query(`
        INSERT INTO chat_messages (chat_id, user_id, message, message_type, metadata, is_system, created_at)
        VALUES ($1, $2, $3, 'mimir_response', $4, false, NOW()) RETURNING *
      `, [chat_id, botUserId, responseText, JSON.stringify(msgMetadata)]);

      // Update chat counters
      await db.query(
        'UPDATE chats SET message_count = COALESCE(message_count,0)+1, last_message_at = NOW(), updated_at = NOW() WHERE id = $1',
        [chat_id]
      );

      // 9. SSE notify members
      const { sendToUser: sse } = require('./sse');
      const members = await db.query('SELECT user_id FROM chat_group_members WHERE chat_id = $1', [chat_id]);
      for (const m of members.rows) {
        sse(m.user_id, 'chat:new_message', {
          chat_id,
          message: { ...mimirMsg, user_name: 'Мимир', is_mimir_bot: true }
        });
      }

      // 10. Записать в mimir_auto_log
      await db.query(`
        INSERT INTO mimir_auto_log (chat_id, estimate_id, trigger_action, trigger_comment, response, tokens_input, tokens_output, duration_ms, scenario)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
      `, [chat_id, estimate_id, trigger_action, director_comment, responseText,
          aiResult.usage?.inputTokens || 0, aiResult.usage?.outputTokens || 0, durationMs, scenario]);

      return reply.send({
        message_id: mimirMsg.id,
        scenario,
        duration_ms: durationMs
      });

    } catch (error) {
      fastify.log.error({ err: error }, '[Mimir auto-respond error]');
      return reply.code(500).send({ error: 'Ошибка автоответа Мимира: ' + error.message });
    }
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // Серверный трекер просчётов Мимира — теперь PERSISTENT (БД, не in-memory).
  // mimirJobs.get/set/del работают с таблицей mimir_estimate_jobs (V119).
  // Хранится: done навсегда, error 24ч, running до завершения или sweep таймаута.
  // ═══════════════════════════════════════════════════════════════════════════

  // Запускаем фоновую авточистку (старые error, зависшие running)
  mimirJobs.startSweep();

  // GET /api/mimir/auto-estimate-status — проверить, есть ли активный/готовый просчёт
  fastify.get('/auto-estimate-status', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    const { work_id, tender_id } = request.query || {};
    const key = work_id ? 'w' + work_id : 't' + tender_id;
    if (!key || key === 'wundefined' || key === 'tundefined') return { status: 'none' };

    const job = await mimirJobs.get(key);
    if (!job) return { status: 'none' };

    return {
      status: job.status,  // 'running', 'questions', 'done', 'error'
      result: job.result || null,
      session_id: job.session_id || null,
      questions: job.questions || null,
      error: job.error || null,
      error_code: job.error_code || null,
      provider_message: job.provider_message || null,
      elapsed_ms: Date.now() - job.startedAt
    };
  });

  // GET /api/mimir/auto-estimate-status-batch — статус нескольких тендеров сразу
  // Используется pm_calcs.js для окраски кнопок «⚡ Просчитать»
  fastify.get('/auto-estimate-status-batch', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    const { tender_ids } = request.query || {};
    if (!tender_ids) return {};
    const ids = String(tender_ids).split(',').map(s => parseInt(s.trim())).filter(n => !isNaN(n) && n > 0).slice(0, 50);
    if (!ids.length) return {};
    const { rows } = await db.query(`
      SELECT DISTINCT ON (tender_id) tender_id, status, estimate_id
      FROM mimir_estimate_jobs
      WHERE tender_id = ANY($1::int[])
        AND (
          status IN ('running','questions')
          OR (status = 'done' AND started_at > NOW() - INTERVAL '7 days')
          OR (status = 'error' AND started_at > NOW() - INTERVAL '24 hours')
        )
      ORDER BY tender_id, started_at DESC
    `, [ids]);
    const result = {};
    for (const r of rows) result[r.tender_id] = { status: r.status, estimate_id: r.estimate_id || null };
    return result;
  });

  // GET /api/mimir/auto-estimate-active — вернуть все идущие/недавние просчёты юзера
  fastify.get('/auto-estimate-active', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    const userId = request.user?.id || null;
    const jobs = await mimirJobs.listActive({ user_id: userId });
    const active = jobs.map(j => {
      const key = j.job_key;
      const isWork = key.startsWith('w');
      const id = parseInt(key.slice(1));
      return {
        key, status: j.status,
        work_id: isWork ? id : null,
        tender_id: isWork ? null : id,
        elapsed_ms: Date.now() - j.startedAt,
        estimate_id: j.estimate_id || j.result?.estimate_id || null
      };
    });
    return { active };
  });

  // GET /api/mimir/auto-estimate-history — история ВСЕХ просчётов work/tender (done навсегда)
  fastify.get('/auto-estimate-history', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    const { work_id, tender_id, limit } = request.query || {};
    const wid = work_id ? parseInt(work_id) : null;
    const tid = tender_id ? parseInt(tender_id) : null;
    if (!wid && !tid) return { history: [] };
    const hist = await mimirJobs.historyFor({
      work_id: wid, tender_id: tid,
      limit: Math.min(parseInt(limit) || 10, 50)
    });
    return {
      history: hist.map(j => ({
        id: j._id,
        status: j.status,
        started_at: new Date(j.startedAt).toISOString(),
        completed_at: j.completedAt ? new Date(j.completedAt).toISOString() : null,
        estimate_id: j.estimate_id || j.result?.estimate_id || null,
        error: j.error,
        error_code: j.error_code,
        card: j.result?.card || null
      }))
    };
  });

  // DELETE /api/mimir/auto-estimate-status — сбросить активный джоб (юзер закрыл модалку)
  // Note: реально удаляет только running/questions. done остаётся навсегда.
  fastify.delete('/auto-estimate-status', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    const { work_id, tender_id } = request.query || {};
    const key = work_id ? 'w' + work_id : 't' + tender_id;
    if (key && key !== 'wundefined' && key !== 'tundefined') {
      await mimirJobs.del(key);
    }
    return { ok: true };
  });

  // POST /api/mimir/tender-analysis/:tenderId — принудительный анализ (без сметы)
  fastify.post('/tender-analysis/:tenderId', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    const tenderId = parseInt(request.params.tenderId, 10);
    if (!Number.isFinite(tenderId)) {
      return reply.code(400).send({ success: false, message: 'tenderId некорректен' });
    }
    const body = request.body || {};
    if (body.purpose === 'rp_review_calc' || body.phase === 'calc') {
      return reply.code(400).send({
        success: false,
        message: 'Эндпоинт только для фазы analysis. Для просчёта используйте Quick/auto-estimate с phase=calc.'
      });
    }

    const mimirAutoEstimate = require('../services/mimir-auto-estimate');
    const mimirTkpQuick = require('../services/mimir-tkp-quick');
    const aiProvider = require('../services/ai-provider');

    const tRes = await db.query(
      `SELECT id, customer_name, customer_inn, tender_title, tender_description,
              tender_region, estimated_sum, docs_deadline, status
       FROM tenders WHERE id = $1 AND deleted_at IS NULL`,
      [tenderId]
    );
    if (!tRes.rows[0]) return reply.code(404).send({ success: false, message: 'Тендер не найден' });

    const tender = tRes.rows[0];
    const tzText = [tender.tender_title, tender.tender_description].filter(Boolean).join('\n\n');
    const settings = await mimirTkpQuick._loadSettings(db);
    const ctx = await mimirTkpQuick._buildQuickCtx({
      tz_text: tzText,
      customer_name: tender.customer_name,
      tender_id: tenderId,
      settings,
      purpose: 'rp_review_analysis',
      phase: 'analysis',
      analysisOnly: true
    }, () => {});

    const userMsg = body.tz_text || tzText || 'Проанализируй тендер по контексту.';
    const aiCall = await mimirAutoEstimate.callMimirForEstimate(aiProvider, ctx, userMsg, db);
    const report = aiCall.analysisReport || mimirAutoEstimate.normalizeAnalysisReport(aiCall.ai);

    return {
      success: true,
      tender_id: tenderId,
      purpose: 'rp_review_analysis',
      analysis: report,
      diagnostics: {
        model: aiCall.model,
        provider: aiCall.provider,
        tokens: aiCall.tokens
      }
    };
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // AP1: POST /api/mimir/auto-estimate — Авто-просчёт работы (SSE прогресс)
  // ═══════════════════════════════════════════════════════════════════════════
  // Клиент: fetch streaming (POST с body, читает чанки как SSE).
  fastify.post('/auto-estimate', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    const { work_id, tender_id } = request.body || {};
    const user = request.user;

    let workId = work_id ? parseInt(work_id) : null;
    let tenderId = tender_id ? parseInt(tender_id) : null;

    // If tender_id given without work_id, check if work exists for this tender
    if (!workId && tenderId) {
      if (isNaN(tenderId)) return reply.code(400).send({ success: false, message: 'tender_id некорректен' });
      const workRow = (await db.query('SELECT id FROM works WHERE tender_id = $1 LIMIT 1', [tenderId])).rows[0];
      if (workRow) {
        workId = workRow.id;
        tenderId = null; // work found, use normal flow
      }
    }

    if (!workId && !tenderId) {
      return reply.code(400).send({ success: false, message: 'work_id или tender_id обязателен' });
    }

    // Проверка: уже бежит просчёт?
    const jobKey = workId ? 'w' + workId : 't' + tenderId;
    const existingJob = await mimirJobs.get(jobKey);
    if (existingJob && existingJob.status === 'running') {
      // Если последнее обновление было давно (5+ мин назад) — этот running протух
      // (процесс упал между updated_at и сейчас). Помечаем как error и пускаем новый.
      const stale = (Date.now() - existingJob.updatedAt) > 5 * 60 * 1000;
      if (stale) {
        console.log(`[Mimir] Stale running обнаружен (${Math.round((Date.now()-existingJob.updatedAt)/1000)}s без обновлений) — помечаю как error и запускаю заново`);
        await mimirJobs.set(jobKey, {
          status: 'error',
          error: 'Предыдущий процесс упал во время просчёта (timeout >5 мин)',
          error_code: 'orphaned'
        }, { user_id: request.user?.id || null });
      } else {
        return reply.code(409).send({
          success: false,
          message: 'Просчёт уже запущен',
          status: 'running',
          elapsed_ms: Date.now() - existingJob.startedAt
        });
      }
    }
    // Регистрируем джоб в БД
    await mimirJobs.set(jobKey, { status: 'running', result: null }, { user_id: request.user?.id || null });

    // SSE headers
    reply.hijack(); // ERR_HTTP_HEADERS_SENT: ответом управляем сами
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no'
    });

    const sendEvent = (data) => {
      try {
        reply.raw.write(`data: ${JSON.stringify(data)}\n\n`);
      } catch (e) { /* client disconnected */ }
    };

    const startTime = Date.now();

    try {
      const collector = require('../services/mimir-collector');
      const { getSystemPrompt, serializeContext } = require('../services/mimir-prompt');
      const mimirAutoEstimate = require('../services/mimir-auto-estimate');

      sendEvent({ type: 'start', work_id: workId, tender_id: tenderId, message: '🧠 Мимир приступает к анализу' });

      // ── Фаза 1: Сервер собирает ВСЕ данные (15 типов, ~200мс) ──
      const collectorArg = workId ? workId : { tenderId };
      const ctx = await collector.collectAll(db, collectorArg, (event) => sendEvent(event));

      // ── Фаза 2: OCR документов → Claude анализирует и считает ──
      sendEvent({ type: 'progress', step: 'ocr_documents', message: '📖 Распознаю текст из ТЗ-документов (OCR)...' });

      const dataText = serializeContext(ctx);
      const systemPrompt = getSystemPrompt();

      // KRITICHNO: routerai не передаёт PDF в Claude (возвращает 503 на type:file).
      // Из-за этого Claude угадывал контекст вместо чтения документов.
      // Решение: OCR-ируем PDF на сервере через gemini-2.5-flash, кэшируем
      // результат в documents.ocr_text, отдаём текст обычным user-сообщением.
      const pdfOcr = require('../services/pdf-ocr');
      const ocrTexts = [];
      try {
        const ocrResults = tenderId
          ? await pdfOcr.ocrTenderDocuments(tenderId)
          : await pdfOcr.ocrWorkDocuments(workId);
        for (const r of ocrResults) {
          if (r.text && r.text.length > 50) {
            ocrTexts.push(`═══ ДОКУМЕНТ: ${r.original_name} ═══\n${r.text}`);
            sendEvent({ type: 'progress', step: 'ocr_done',
              message: `📄 Распознан "${r.original_name}" (${(r.text.length/1024).toFixed(1)} KB${r.cached ? ', из кэша' : ''})` });
          } else if (r.error) {
            console.warn(`[AP6 OCR] doc ${r.document_id} (${r.original_name}) failed: ${r.error}`);
          }
        }
        console.log(`[AP6 OCR] Извлечено текста из ${ocrTexts.length} документов`);
      } catch (e) {
        console.error('[AP6 OCR] Pipeline failed:', e.message);
        sendEvent({ type: 'progress', step: 'ocr_failed',
          message: '⚠️ OCR не сработал, Claude получит только метаданные документов' });
      }

      // Текстовое user-сообщение: задача + контекст + ПОЛНЫЙ ТЕКСТ ИЗ ТЗ
      const userContent = [];
      const ocrBlock = ocrTexts.length > 0
        ? `\n\n══════════════════════════════════════════\n📑 ТЕКСТ ИЗ ПРИЛОЖЕННЫХ ДОКУМЕНТОВ (OCR):\n══════════════════════════════════════════\n\n${ocrTexts.join('\n\n')}\n\n══════════════════════════════════════════\nКОНЕЦ ТЕКСТА ДОКУМЕНТОВ\n══════════════════════════════════════════`
        : '';
      userContent.push({
        type: 'text',
        text: `Составь просчёт для ${workId ? 'работы #' + workId : 'тендера #' + tenderId}.\n\n${dataText}${ocrBlock}`
      });

      // Дальше идёт AI-анализ
      sendEvent({ type: 'progress', step: 'ai_thinking', message: '🧠 Мимир глубоко анализирует данные...' });

      // AP6: домены поиска для web search (выполняется в agent loop когда Claude просит)
      const WEB_SEARCH_DOMAINS = [
        'rzd.ru', 'aviasales.ru', 'tutu.ru', 'yandex.ru',
        'pulscen.ru', 'tiu.ru', 'tn.ru',
        'b2b-center.ru', 'etp-ets.ru', 'zakupki.gov.ru',
        'taifun-vakuum.ru', 'practick.ru', 'gidromashservice.ru',
        'wildberries.ru', 'ozon.ru'
      ];

      // Heartbeat каждые 3 сек — UI должен видеть что процесс жив
      let thinkingSec = 0;
      let currentPhase = 'thinking'; // 'thinking', 'searching', 'finalization', 'creating'
      let currentDetail = '🧠 Мимир анализирует ТЗ и собирает требования...';
      let _touchCounter = 0;
      const heartbeat = setInterval(() => {
        thinkingSec += 3;
        try {
          // Меняем подпись каждые 15 сек в "thinking" чтобы было видно живой
          if (currentPhase === 'thinking') {
            const variants = [
              '🧠 Мимир анализирует ТЗ и читает документы...',
              '🔬 Изучаю требования и характеристики работ...',
              '💭 Думаю над командой, маршрутом и оборудованием...',
              '📊 Сопоставляю с аналогичными работами из истории...',
              '🧮 Прикидываю объёмы и ресурсы...'
            ];
            currentDetail = variants[Math.floor(thinkingSec / 15) % variants.length];
          }
          sendEvent({ type: 'heartbeat', seconds: thinkingSec, message: `${currentDetail} (${thinkingSec} сек)` });
          // Каждые 30 сек дотрагиваемся до БД — чтобы stale-детектор не пометил как зомби
          _touchCounter++;
          if (_touchCounter % 10 === 0) {
            mimirJobs.touch(jobKey).catch(()=>{});
          }
        } catch {}
      }, 3000);

      let aiResult;
      try {
        // Agent loop: если Claude вызывает WebSearch tool — мы сами выполняем его
        // через routerai plugin 'web' и возвращаем результаты в следующий запрос.
        // Так Claude может итеративно искать цены/командировки и затем строить просчёт.
        aiResult = await aiProvider.runAgentLoop({
          system: systemPrompt,
          messages: [{ role: 'user', content: userContent }],
          maxTokens: 32000,           // AP6: расширенный output для extended thinking
          temperature: 0.4,            // AP6: глубже анализ в risk/comment
          verbosity: 'max',            // AP6: extended thinking — нужны ТОЧНЫЕ просчёты,
                                       // не примерные. Финал даже с thinking ≤ 2-3 мин
                                       // потому что входной контекст теперь компактный
                                       // (нет PDF base64, есть распознанный текст).
          maxIterations: 5,            // AgentLoop: 5 итераций достаточно когда ТЗ
                                       // действительно есть в контексте.
          webSearchIncludeDomains: WEB_SEARCH_DOMAINS,
          plugins: [
            // Только web-search. file-parser убран — routerai его не передаёт в
            // Anthropic API (возвращает 503). OCR теперь выполняем на сервере
            // через src/services/pdf-ocr.js до отправки контекста.
            {
              id: 'web',
              engine: 'native',
              max_results: 8,
              search_prompt: 'Ищи актуальные цены 2026 года на российских сайтах поставщиков, тендерных площадках и РЖД/Aviasales',
              include_domains: WEB_SEARCH_DOMAINS
            }
          ],
          // SSE прогресс: сообщаем UI о каждой итерации/поиске
          // + обновляем currentPhase/currentDetail чтобы heartbeat жил
          onProgress: (evt) => {
            try {
              if (evt.type === 'iteration_start' && evt.iteration > 0) {
                currentPhase = 'thinking';
                currentDetail = `🔄 Анализирую результаты поиска (итерация ${evt.iteration + 1} из 8)`;
                sendEvent({ type: 'heartbeat', seconds: thinkingSec, message: currentDetail });
              } else if (evt.type === 'tool_calls') {
                currentPhase = 'searching';
                const queries = evt.tool_calls.map(t => t.query).filter(Boolean);
                currentDetail = queries.length > 0
                  ? `🔍 Ищу в интернете: ${queries.slice(0,2).join(' • ').substring(0, 150)}`
                  : `🔧 Запрашиваю ${evt.tool_calls.length} инструмент(ов)`;
                sendEvent({ type: 'heartbeat', seconds: thinkingSec, message: currentDetail });
              } else if (evt.type === 'tool_results') {
                const totalChars = evt.results.reduce((s, r) => s + (r.result_chars || 0), 0);
                currentPhase = 'thinking';
                currentDetail = `✅ Получено ${(totalChars/1024).toFixed(1)} KB фактов, анализирую...`;
                sendEvent({ type: 'heartbeat', seconds: thinkingSec, message: currentDetail });
              } else if (evt.type === 'finalization') {
                currentPhase = 'finalization';
                currentDetail = `🏁 Достаточно поисков. Собираю итоговый просчёт со всеми цифрами (это самый долгий этап — Claude думает 1-5 мин)...`;
                sendEvent({ type: 'heartbeat', seconds: thinkingSec, message: currentDetail });
              }
            } catch {}
          }
        });
      } finally {
        clearInterval(heartbeat);
      }

      if (!aiResult || !aiResult.text) {
        // Структурированная ошибка — caller-обработчик ниже превратит её в понятное сообщение
        throw new aiProvider.AIProviderError({
          code: 'empty_response',
          providerMessage: 'AI вернул пустой content (нет текста и нет tool_calls)',
          requestSummary: {
            model: aiResult?.model,
            finish_reason: aiResult?.stopReason,
            usage: aiResult?.usage
          }
        });
      }

      console.log(`[AP5] Claude responded: ${aiResult.text.length} chars, model=${aiResult.model}, ${aiResult.durationMs}ms`);
      console.log(`[AP5] First 200 chars: ${aiResult.text.substring(0, 200)}`);

      // ── Парсим ответ (может быть questions или estimate) ──
      let parsed;
      try { parsed = mimirAutoEstimate.parseAIResponse(aiResult.text); }
      catch (e) {
        // Не JSON — текстовый ответ. Это бывает когда agent loop упёрся в
        // upstream-таймаут и вернул fallback-сводку из поисков. БД оставлять
        // в running нельзя — пометим как error со специальным кодом, чтобы
        // юзер мог увидеть сводку и решить вручную.
        const isFallbackText = aiResult.agentExceeded || aiResult.stopReason === 'agent_loop_timeout';
        await mimirJobs.set(jobKey, {
          status: 'error',
          error: isFallbackText
            ? 'Финальный запрос Claude упёрся в таймаут (5+ мин). Собранные данные есть в текстовом виде ниже.'
            : 'AI вернул не-JSON ответ. См. текст ниже.',
          error_code: isFallbackText ? 'upstream_timeout' : 'non_json_response',
          provider_message: aiResult.text?.substring(0, 2000) || null
        }, { user_id: request.user?.id || null });
        sendEvent({ type: 'text_response', text: aiResult.text, model: aiResult.model });
        sendEvent({ type: 'done' });
        reply.raw.end();
        return;
      }

      // Фаза вопросов — сохраняем контекст для /auto-estimate-answer
      if (parsed.phase === 'questions' && parsed.questions) {
        const sessionId = `ae_${workId || 't' + tenderId}_${Date.now()}`;
        // Обновить джоб-трекер: фаза вопросов
        await mimirJobs.set(jobKey, {
          status: 'questions',
          session_id: sessionId, questions: parsed.questions, result: null
        }, { user_id: request.user?.id || null });
        // Кэшируем контекст (5 мин TTL)
        if (!fastify._aeQuestionCache) fastify._aeQuestionCache = new Map();
        fastify._aeQuestionCache.set(sessionId, {
          workId, tenderId, dataText, systemPrompt, ctx, user,
          questions: parsed.questions,
          expires: Date.now() + 300000
        });
        // Чистим старые
        for (const [k, v] of fastify._aeQuestionCache) {
          if (v.expires < Date.now()) fastify._aeQuestionCache.delete(k);
        }

        sendEvent({
          type: 'questions',
          session_id: sessionId,
          questions: parsed.questions,
          model: aiResult.model,
          elapsed_ms: Date.now() - startTime
        });
        sendEvent({ type: 'done' });
        reply.raw.end();
        return;
      }

      // Фаза расчёта
      sendEvent({ type: 'progress', step: 'creating_estimate', message: '📝 Создаю просчёт в системе...' });

      const ai = parsed;
      ai._meta = { model: aiResult.model, provider: aiResult.provider };

      // Серверная валидация математики
      const settings = ctx.settings;
      const recomputed = mimirAutoEstimate.validateAndRecomputeMath(ai, settings,
        { work: ctx.work, tender: ctx.tender, warehouse: ctx.warehouse, workType: ai.estimate?.work_type });
      mimirAutoEstimate.normalizeCalcRows(recomputed.calculation);
      mimirAutoEstimate.resolveEquipmentFromWarehouse(ai, { warehouse: ctx.warehouse, workType: ai.estimate?.work_type });

      // Создание estimate в БД
      const created = await mimirAutoEstimate.createDraftEstimate(db, ctx, ai, recomputed, user);

      const totals = recomputed.totals || {};

      sendEvent({
        type: 'result',
        success: true,
        ap_phase: 'AP5',
        estimate_id: created.estimate_id,
        version_no: created.version_no,
        card: {
          title: ai.estimate?.title || ctx.work.work_title,
          customer: ctx.work.customer_name || ctx.tender?.customer_name,
          object: ctx.work.object_name,
          city: ai.estimate?.object_city || ctx.work.city,
          crew_count: ai.estimate?.crew_count,
          work_days: ai.estimate?.work_days,
          road_days: ai.estimate?.road_days,
          markup_multiplier: totals.markup_multiplier,
          total_cost: totals.total_cost,
          total_with_margin: totals.total_with_margin,
          total_with_vat: totals.total_with_vat,
          margin_pct: totals.margin_pct,
          fot_subtotal: totals.personnel_with_tax,
          travel_subtotal: totals.travel_subtotal,
          transport_subtotal: totals.transport_subtotal,
          chemistry_subtotal: totals.chemistry_subtotal,
          current_subtotal: totals.current_subtotal,
          drift_pct: recomputed.drift,
          time_overflow_fix: recomputed.timeOverflowFix
        },
        analysis: {
          markup_reasoning: ai.analysis?.markup_reasoning || null,
          warnings: ai.analysis?.warnings || []
        },
        equipment_status: ai.equipment_status || null,
        permits_status: ai.permits_status || null,
        route_plan: ai.route_plan || null,
        recommended_crew: ai.recommended_crew || null,
        comment: ai.estimate?.comment || null,
        self_check: ai.self_check || null,
        ai_meta: {
          model: aiResult.model,
          provider: aiResult.provider,
          tokens: aiResult.usage,
          duration_ms: aiResult.durationMs
        },
        elapsed_ms: Date.now() - startTime
      });

      // Сохранить результат в БД — полная карточка, чтобы при повторном открытии показать всё
      await mimirJobs.set(jobKey, {
        status: 'done',
        result: {
          estimate_id: created.estimate_id,
          version_no: created.version_no,
          card: {
            title: ai.estimate?.title || ctx.work.work_title,
            customer: ctx.work.customer_name || ctx.tender?.customer_name,
            city: ai.estimate?.object_city || ctx.work.city,
            crew_count: ai.estimate?.crew_count,
            work_days: ai.estimate?.work_days,
            road_days: ai.estimate?.road_days,
            markup_multiplier: totals.markup_multiplier,
            total_cost: totals.total_cost,
            total_with_margin: totals.total_with_margin,
            total_with_vat: totals.total_with_vat,
            margin_pct: totals.margin_pct,
            fot_subtotal: totals.personnel_with_tax,
            travel_subtotal: totals.travel_subtotal,
            transport_subtotal: totals.transport_subtotal,
            chemistry_subtotal: totals.chemistry_subtotal,
            current_subtotal: totals.current_subtotal,
            drift_pct: recomputed.drift
          },
          comment: ai.estimate?.comment || null,
          analysis: {
            markup_reasoning: ai.analysis?.markup_reasoning || null,
            warnings: ai.analysis?.warnings || []
          },
          equipment_status: ai.equipment_status || null,
          route_plan: ai.route_plan || null,
          recommended_crew: ai.recommended_crew || null
        }
      }, { user_id: request.user?.id || null });

      // ── Генерация документов (смета.xlsx + отчёт.docx) ──
      // Сохраняются в works.manual_documents / tenders.manual_documents (JSONB).
      // Ошибки не валят основной пайплайн — auto-estimate уже отработал.
      try {
        const docGen = require('../services/document-generator');
        const project = {
          subject: ai.estimate?.title || ctx.work?.work_title || '',
          object: ctx.work?.object_name || '',
          deadline: ctx.work?.start_plan && ctx.work?.end_plan
            ? `${new Date(ctx.work.start_plan).toLocaleDateString('ru-RU')} – ${new Date(ctx.work.end_plan).toLocaleDateString('ru-RU')}`
            : ''
        };
        const customer = {
          name: ctx.work?.customer_name || ctx.tender?.customer_name || '',
          inn: ctx.tender?.customer_inn || ctx.tender?.inn || '',
          address: ctx.work?.address || ctx.work?.object_address || ''
        };

        // PM-автор для блока «Контакты для уточнений» в смете + подпись отчёта.
        // Берём по приоритету: pm_id работы (тот, кто ведёт проект) → user из запроса.
        let pmUser = null;
        try {
          const pmId = ctx.work?.pm_id || (request.user && request.user.id);
          if (pmId) {
            const u = await db.query(
              `SELECT id, name, phone, email, role FROM users WHERE id = $1`,
              [pmId]
            );
            pmUser = u.rows[0] || null;
          }
        } catch (e) {
          console.warn('[Mimir auto-estimate] не удалось подгрузить pmUser:', e.message);
        }

        const docOpts = {
          author: pmUser ? {
            name: pmUser.name || '—',
            phone: pmUser.phone || '',
            email: pmUser.email || ''
          } : undefined,
          workCategory: recomputed?.estimate?.site_category
            || ctx?.workType
            || 'ground',
          assumptions: Array.isArray(recomputed?.analysis?.assumptions)
            ? recomputed.analysis.assumptions
            : (Array.isArray(ai?.analysis?.assumptions) ? ai.analysis.assumptions : []),
          warnings: Array.isArray(recomputed?.analysis?.warnings)
            ? recomputed.analysis.warnings
            : (Array.isArray(ai?.analysis?.warnings) ? ai.analysis.warnings : [])
        };

        const [xlsxBuf, docxBuf] = await Promise.all([
          docGen.generateSmetaXlsx(recomputed, project, customer, docOpts),
          docGen.generateDirectorReportDocx(recomputed, project, customer, ai.analysis || {}, docOpts)
        ]);
        const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
        const entityKind = workId ? 'work' : 'tender';
        const entityId = workId || tenderId;
        await docGen.saveDocumentsForEntity(entityKind, entityId, [
          { filename: `smeta_${stamp}.xlsx`, buffer: xlsxBuf, mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', kind: 'mimir_smeta' },
          { filename: `director_report_${stamp}.docx`, buffer: docxBuf, mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', kind: 'mimir_director_report' }
        ]);
        sendEvent({ type: 'docs_generated', count: 2, kinds: ['mimir_smeta', 'mimir_director_report'] });
      } catch (e) {
        console.warn('[Mimir auto-estimate] doc-generator failed:', e.message);
        sendEvent({ type: 'docs_error', message: e.message });
      }

      sendEvent({ type: 'done' });

    } catch (error) {
      // Структурированное логирование: понимаем тип ошибки и даём пользователю
      // человеческое сообщение вместо абстрактного "AI не вернул ответ".
      const isAIErr = error && error.name === 'AIProviderError';
      const userMsg = isAIErr ? error.userMessage() : (error?.message || 'Неизвестная ошибка');
      const errCode = isAIErr ? error.code : 'internal';

      console.error('[Mimir auto-estimate ERROR]');
      console.error('  code:', errCode);
      console.error('  status:', isAIErr ? error.status : 'n/a');
      console.error('  user_msg:', userMsg);
      console.error('  provider_msg:', isAIErr ? error.providerMessage : 'n/a');
      if (isAIErr && error.requestSummary) {
        console.error('  request_summary:', JSON.stringify(error.requestSummary));
      }
      if (isAIErr && error.body) {
        console.error('  provider_body (first 1000):', String(error.body).substring(0, 1000));
      }
      console.error('  stack:', error.stack);

      await mimirJobs.set(jobKey, {
        status: 'error',
        error: String(userMsg).substring(0, 500),
        error_code: errCode,
        provider_message: isAIErr ? (error.providerMessage || null) : null
      }, { user_id: request.user?.id || null });
      sendEvent({
        type: 'error',
        message: String(userMsg).substring(0, 500),
        code: errCode,
        elapsed_ms: Date.now() - startTime
      });
    }

    reply.raw.end();
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // ═══════════════════════════════════════════════════════════════════════════
  // AP5.1: POST /api/mimir/auto-estimate-answer — ответ на вопросы Claude
  // ═══════════════════════════════════════════════════════════════════════════
  // Body: { session_id, answers: ["ответ1","ответ2",...] }
  // Загружает кэшированный контекст, отправляет Claude с ответами → возвращает result
  fastify.post('/auto-estimate-answer', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    const { session_id, answers } = request.body || {};
    const user = request.user;

    if (!session_id || !answers) {
      return reply.code(400).send({ success: false, message: 'session_id и answers обязательны' });
    }

    const cache = fastify._aeQuestionCache?.get(session_id);
    if (!cache) {
      return reply.code(404).send({ success: false, message: 'Сессия не найдена или истекла (5 мин)' });
    }

    // SSE ответ
    reply.hijack(); // ERR_HTTP_HEADERS_SENT: ответом управляем сами
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    const sendEvent = (data) => {
      try { reply.raw.write(`data: ${JSON.stringify(data)}\n\n`); } catch {}
    };

    const startTime = Date.now();

    try {
      const collector = require('../services/mimir-collector');
      const { getSystemPrompt, serializeContext } = require('../services/mimir-prompt');
      const mimirAutoEstimate = require('../services/mimir-auto-estimate');

      sendEvent({ type: 'progress', step: 'ai_thinking', message: '🧮 Claude считает с учётом ваших ответов...' });

      // Формируем ответы как текст
      const answersText = cache.questions.map((q, i) =>
        `Вопрос: ${q}\nОтвет: ${answers[i] || 'Без ответа'}`
      ).join('\n\n');

      let thinkingSec = 0;
      const heartbeat = setInterval(() => {
        thinkingSec += 5;
        try { sendEvent({ type: 'heartbeat', seconds: thinkingSec, message: `🧮 Мимир считает... ${thinkingSec} сек` }); } catch {}
      }, 5000);

      let aiResult;
      try {
        // Agent loop тоже здесь — Claude может попросить WebSearch на этапе финального просчёта
        aiResult = await aiProvider.runAgentLoop({
          system: cache.systemPrompt,
          messages: [
            { role: 'user', content: `Составь просчёт для работы #${cache.workId}.\n\n${cache.dataText}` },
            { role: 'assistant', content: JSON.stringify({ phase: 'questions', questions: cache.questions }) },
            { role: 'user', content: `Вот ответы на твои вопросы:\n\n${answersText}\n\nТеперь составь полный просчёт. Верни ТОЛЬКО JSON.` }
          ],
          maxTokens: 16000,
          temperature: 0.2,
          maxIterations: 6,
          onProgress: (evt) => {
            try {
              if (evt.type === 'tool_calls') {
                const queries = evt.tool_calls.map(t => t.query).filter(Boolean);
                const msg = queries.length > 0
                  ? `🔍 Ищу: ${queries.slice(0,2).join('; ').substring(0, 120)}`
                  : `🔧 Запрашиваю инструменты (${evt.tool_calls.length})`;
                sendEvent({ type: 'heartbeat', seconds: thinkingSec, message: msg });
              }
            } catch {}
          }
        });
      } finally {
        clearInterval(heartbeat);
      }

      // Удаляем сессию
      fastify._aeQuestionCache.delete(session_id);

      if (!aiResult?.text) {
        throw new aiProvider.AIProviderError({
          code: 'empty_response',
          providerMessage: 'AI вернул пустой content (нет текста и нет tool_calls)',
          requestSummary: {
            model: aiResult?.model,
            finish_reason: aiResult?.stopReason,
            usage: aiResult?.usage
          }
        });
      }

      console.log(`[AP5-answer] Claude: ${aiResult.text.length} chars, ${aiResult.durationMs}ms`);

      const parsed = mimirAutoEstimate.parseAIResponse(aiResult.text);

      sendEvent({ type: 'progress', step: 'creating_estimate', message: '📝 Создаю просчёт...' });

      const ai = parsed;
      ai._meta = { model: aiResult.model, provider: aiResult.provider };
      const ctx = cache.ctx;
      const recomputed = mimirAutoEstimate.validateAndRecomputeMath(ai, ctx.settings,
        { work: ctx.work, tender: ctx.tender, warehouse: ctx.warehouse, workType: ai.estimate?.work_type });
      mimirAutoEstimate.normalizeCalcRows(recomputed.calculation);
      mimirAutoEstimate.resolveEquipmentFromWarehouse(ai, { warehouse: ctx.warehouse, workType: ai.estimate?.work_type });
      const created = await mimirAutoEstimate.createDraftEstimate(db, ctx, ai, recomputed, user);

      const totals = recomputed.totals || {};
      sendEvent({
        type: 'result',
        success: true,
        estimate_id: created.estimate_id,
        card: {
          title: ai.estimate?.title || ctx.work.work_title,
          customer: ctx.work.customer_name,
          crew_count: ai.estimate?.crew_count,
          work_days: ai.estimate?.work_days,
          road_days: ai.estimate?.road_days,
          markup_multiplier: totals.markup_multiplier,
          total_cost: totals.total_cost,
          total_with_margin: totals.total_with_margin,
          total_with_vat: totals.total_with_vat,
          margin_pct: totals.margin_pct
        },
        analysis: ai.analysis || {},
        equipment_status: ai.equipment_status || null,
        permits_status: ai.permits_status || null,
        route_plan: ai.route_plan || null,
        recommended_crew: ai.recommended_crew || null,
        comment: ai.estimate?.comment || null,
        ai_meta: { model: aiResult.model, tokens: aiResult.usage, duration_ms: aiResult.durationMs },
        elapsed_ms: Date.now() - startTime
      });

      // Обновить серверный кэш джобов (БД — done навсегда)
      const ansJobKey = cache.workId ? 'w' + cache.workId : 't' + cache.tenderId;
      await mimirJobs.set(ansJobKey, {
        status: 'done',
        result: { estimate_id: created.estimate_id, card: {
          title: ai.estimate?.title || ctx.work.work_title,
          total_with_margin: totals.total_with_margin
        }}
      }, { user_id: request.user?.id || null });

      sendEvent({ type: 'done' });
    } catch (err) {
      const isAIErr = err && err.name === 'AIProviderError';
      const userMsg = isAIErr ? err.userMessage() : (err?.message || 'Неизвестная ошибка');
      const errCode = isAIErr ? err.code : 'internal';

      console.error('[auto-estimate-answer ERROR]');
      console.error('  code:', errCode);
      console.error('  status:', isAIErr ? err.status : 'n/a');
      console.error('  user_msg:', userMsg);
      console.error('  provider_msg:', isAIErr ? err.providerMessage : 'n/a');
      if (isAIErr && err.requestSummary) {
        console.error('  request_summary:', JSON.stringify(err.requestSummary));
      }
      if (isAIErr && err.body) {
        console.error('  provider_body (first 1000):', String(err.body).substring(0, 1000));
      }
      console.error('  stack:', err.stack);

      sendEvent({
        type: 'error',
        message: String(userMsg).substring(0, 500),
        code: errCode,
        elapsed_ms: Date.now() - startTime
      });
    }
    reply.raw.end();
  });

  // AP2: POST /api/mimir/auto-estimate-chat — диалог с пересчётом
  // ═══════════════════════════════════════════════════════════════════════════
  // Body: { work_id, estimate_id, message, history? }
  // Возвращает JSON: { success, response (текст ответа Мимира),
  //                    updated_card?, updated_analysis?, recomputed? }
  //
  // Логика:
  //   1. Загружаем контекст работы (тот же что использовался для создания)
  //   2. Вызываем Claude с сообщением РП → AI возвращает обновлённый JSON расчёта
  //   3. Пересчитываем математику на сервере
  //   4. UPDATE estimate_calculation_data
  //   5. Возвращаем новые цифры + текстовый ответ
  fastify.post('/auto-estimate-chat', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    const { work_id, tender_id, estimate_id, message, history, model: requestedModel } = request.body || {};
    const user = request.user;

    if (!estimate_id || !message?.trim()) {
      return reply.code(400).send({ success: false, message: 'estimate_id и message обязательны' });
    }

    // Резолв модели из реестра /api/mimir/chat/models. light-режим тут пересчёт
    // не делает корректно (короткий prompt без контекста просчёта), поэтому
    // если выбрана light — мягко предупреждаем и всё равно гоним через выбранную
    // модель, но без UPDATE в БД.
    const chatModels = require('../services/chat-models');
    const modelCfg = chatModels.getModel(requestedModel) || chatModels.getDefault();

    // work_id может прийти напрямую или через estimate
    let workId = work_id ? parseInt(work_id) : null;
    const estimateId = parseInt(estimate_id);

    // Если work_id не передан — достаём из estimate
    if (!workId) {
      const estRow = await db.query('SELECT work_id FROM estimates WHERE id = $1', [estimateId]);
      workId = estRow.rows[0]?.work_id || null;
    }
    if (!workId) {
      return reply.code(400).send({ success: false, message: 'Не удалось определить work_id для просчёта' });
    }

    try {
      const mimirAutoEstimate = require('../services/mimir-auto-estimate');
      const collector = require('../services/mimir-collector');
      const { getSystemPrompt, serializeContext } = require('../services/mimir-prompt');

      // 1. Полный контекст (15 типов данных, realtime)
      const ctx = await collector.collectAll(db, workId, null);
      const dataText = serializeContext(ctx);

      // Проверяем комментарий директора (для доработки)
      let directorContext = '';
      try {
        const estInfo = await db.query('SELECT approval_status, last_director_comment, director_id FROM estimates WHERE id = $1', [estimateId]);
        const est = estInfo.rows[0];
        if (est && ['rework', 'question'].includes(est.approval_status) && est.last_director_comment) {
          const dirName = est.director_id
            ? (await db.query('SELECT name FROM users WHERE id = $1', [est.director_id])).rows[0]?.name || 'Директор'
            : 'Директор';
          directorContext = `\n\nЗАМЕЧАНИЕ ДИРЕКТОРА (${dirName}):\n"${est.last_director_comment}"\nСтатус просчёта: ${est.approval_status === 'question' ? 'Вопрос от директора' : 'Отправлено на доработку'}.\nУчти замечание директора при пересчёте.\n`;
        }
      } catch (e) { /* ok */ }

      // 2. AI вызов через Claude с полным контекстом + сообщение РП
      const userTurn = `Данные просчёта:\n${dataText}${directorContext}\n\n---\nРУКОВОДИТЕЛЬ ПРОЕКТА (${user.name || user.login}) ПИШЕТ:
"${message.trim()}"

${history && history.length > 0 ? `\nКОНТЕКСТ ДИАЛОГА:\n${history.slice(-6).map(h => `${h.role === 'user' ? 'РП' : 'Мимир'}: ${h.text}`).join('\n')}` : ''}

ЗАДАЧА: Учти просьбу РП и верни ОБНОВЛЁННЫЙ JSON с пересчитанным просчётом.
Пиши в estimate.comment объяснение что изменилось (1-2 предложения).
В analysis.markup_reasoning — обновлённое обоснование.
ВЕРНИ ТОЛЬКО JSON, без пояснений.`;

      // light-модель не умеет в пересчёт сметы (нет ни prompt'а, ни JSON-выхода).
      // Возвращаем безопасный текст без UPDATE — пусть юзер переключит на full.
      if (modelCfg.system_mode === 'light') {
        return reply.send({
          success: true,
          response: 'Я сейчас в быстром режиме (' + modelCfg.label + ') — не могу пересчитать смету. ' +
            'Переключи модель в шапке чата на «🧠 С данными CRM», и я учту твоё замечание.',
          ai_meta: { model: modelCfg.id, provider: 'routerai', light_mode: true }
        });
      }

      const aiResult = await aiProvider.complete({
        system: getSystemPrompt(),
        messages: [{ role: 'user', content: userTurn }],
        maxTokens: 16000,
        temperature: 0.2,
        model: modelCfg.id
      });

      if (!aiResult?.text) throw new Error('AI не ответил');
      const ai = mimirAutoEstimate.parseAIResponse(aiResult.text);
      ai._meta = { model: aiResult.model, provider: aiResult.provider };
      const recomputed = mimirAutoEstimate.validateAndRecomputeMath(ai, ctx.settings,
        { work: ctx.work, tender: ctx.tender, warehouse: ctx.warehouse, workType: ai.estimate?.work_type });
      mimirAutoEstimate.normalizeCalcRows(recomputed.calculation);
      mimirAutoEstimate.resolveEquipmentFromWarehouse(ai, { warehouse: ctx.warehouse, workType: ai.estimate?.work_type });

      // 3. UPDATE в БД
      await mimirAutoEstimate.updateDraftEstimate(db, estimateId, ai, recomputed, user, {
        user_message: message.trim(),
        mimir_response: ai.estimate?.comment || ai.analysis?.markup_reasoning || ''
      });

      const totals = recomputed.totals;

      return reply.send({
        success: true,
        response: ai.estimate?.comment || ai.analysis?.markup_reasoning || 'Готово, пересчитал.',
        updated_card: {
          crew_count: ai.estimate?.crew_count,
          work_days: ai.estimate?.work_days,
          markup_multiplier: totals.markup_multiplier,
          total_cost: totals.total_cost,
          total_with_margin: totals.total_with_margin,
          total_with_vat: totals.total_with_vat,
          margin_pct: totals.margin_pct,
          fot_subtotal: totals.personnel_with_tax,
          travel_subtotal: totals.travel_subtotal,
          transport_subtotal: totals.transport_subtotal,
          chemistry_subtotal: totals.chemistry_subtotal,
          current_subtotal: totals.current_subtotal
        },
        updated_analysis: {
          markup_reasoning: ai.analysis?.markup_reasoning || null,
          warnings: ai.analysis?.warnings || [],
          warehouse_status: ai.analysis?.warehouse_status || null,
          workers_status: ai.analysis?.workers_status || null,
          purchases_needed: ai.analysis?.purchases_needed || []
        },
        ai_meta: {
          // ── Было `aiBundle`, которого не существует (18.11.2026) ──────
          // Поля остались от прежней версии, где ответ модели собирался в
          // объект `aiBundle`. Сейчас метаданные лежат в `aiResult` и
          // `ai._meta`. Из-за ReferenceError этот ответ падал целиком:
          // смета пересчитывалась и записывалась в БД, а РП получал ошибку.
          model: ai._meta?.model || aiResult.model || null,
          provider: ai._meta?.provider || aiResult.provider || null,
          tokens: aiResult.usage || aiResult.tokens || null,
          duration_ms: aiResult.duration_ms != null ? aiResult.duration_ms : null
        }
      });
    } catch (err) {
      fastify.log.error({ err }, '[Mimir auto-estimate-chat]');
      return reply.code(500).send({ success: false, message: err.message });
    }
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // AP1: POST /api/mimir/auto-estimate-context — JSON версия (без SSE)
  // ═══════════════════════════════════════════════════════════════════════════
  // Тот же сбор контекста но без стриминга — для быстрой отладки и тестов.
  // Возвращает только summary + ключевые метрики (без сырых данных).
  fastify.post('/auto-estimate-context', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    const { work_id } = request.body || {};
    if (!work_id || isNaN(parseInt(work_id))) {
      return reply.code(400).send({ success: false, message: 'work_id обязателен' });
    }
    try {
      const mimirAutoEstimate = require('../services/mimir-auto-estimate');
      const context = await mimirAutoEstimate.buildAutoEstimateContext(
        db, parseInt(work_id), request.user, null
      );
      return reply.send({
        success: true,
        summary: context.summary,
        documents_preview: context.documents.map(d => ({
          name: d.original_name,
          size_kb: d.size_kb,
          content_chars: d.content_chars,
          content_head: (d.content || '').substring(0, 200)
        })),
        analogs_preview: context.analogs.map(a => ({
          id: a.id, title: a.title,
          total_cost: a.total_cost, total_with_margin: a.total_with_margin,
          markup_multiplier: a.markup_multiplier,
          approval_status: a.approval_status
        })),
        customer_history_preview: context.customer_history.map(t => ({
          id: t.id, title: t.tender_title,
          status: t.status || t.tender_status,
          markup: t.markup_multiplier
        })),
        warehouse_categories: [...new Set(context.warehouse.map(w => w.category_name))],
        warehouse_count: context.warehouse.length,
        workers_available: (context.workers.itr_available?.length || 0) + (context.workers.field_available?.length || 0),
        itr_available: context.workers.itr_available?.length || 0,
        field_available: context.workers.field_available?.length || 0,
        permits_total: context.permits?.total_active || 0,
        tariff_categories: Object.keys(context.tariffs.grouped || {}),
        settings: context.settings
      });
    } catch (error) {
      fastify.log.error({ err: error }, '[Mimir auto-estimate-context]');
      return reply.code(500).send({ success: false, message: error.message });
    }
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // AP3: GET /api/mimir/auto-estimate/check?work_id=N
  // ═══════════════════════════════════════════════════════════════════════════
  // Проверяет существует ли уже draft estimate для work. Используется
  // фронтом перед запуском SSE pipeline чтобы предложить пользователю выбор:
  // "У вас уже есть просчёт #N — открыть или пересчитать новый?"
  fastify.get('/auto-estimate/check', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    const workId = parseInt(request.query.work_id);
    if (!workId) return reply.code(400).send({ success: false, message: 'work_id обязателен' });
    try {
      const mimirAutoEstimate = require('../services/mimir-auto-estimate');
      const existing = await mimirAutoEstimate.loadExistingDraftForWork(db, workId);
      if (!existing) return reply.send({ exists: false });

      // Парсим mimir_suggestions для UI
      let suggestions = null;
      if (existing.calc?.mimir_suggestions) {
        try {
          suggestions = typeof existing.calc.mimir_suggestions === 'string'
            ? JSON.parse(existing.calc.mimir_suggestions)
            : existing.calc.mimir_suggestions;
        } catch (e) { /* ok */ }
      }

      return reply.send({
        exists: true,
        estimate: {
          id: existing.estimate.id,
          title: existing.estimate.title,
          crew_count: existing.estimate.crew_count,
          work_days: existing.estimate.work_days,
          markup_multiplier: existing.estimate.markup_multiplier,
          cost_plan: existing.estimate.cost_plan,
          price_tkp: existing.estimate.price_tkp,
          margin_pct: existing.estimate.margin_pct,
          created_at: existing.estimate.created_at,
          updated_at: existing.estimate.updated_at
        },
        calc: existing.calc ? {
          total_cost: existing.calc.total_cost,
          total_with_margin: existing.calc.total_with_margin,
          margin_pct: existing.calc.margin_pct
        } : null,
        chat_history: existing.chat_history || [],
        suggestions
      });
    } catch (err) {
      fastify.log.error({ err }, '[Mimir auto-estimate/check]');
      return reply.code(500).send({ success: false, message: err.message });
    }
  });
  // ═══════════════════════════════════════════════════════════════════════════
  // EXPENSE WALLET: Мимир распознаёт расходы (QR/фото/файл/текст)
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * POST /api/mimir/expense-recognize
   * Body: { work_id, type: "qr"|"image"|"text", data: "..." }
   *   - qr: data = содержимое QR-кода
   *   - image: data = base64, mime_type = "image/jpeg"
   *   - text: data = "заплатил за такси 3500"
   *
   * Ответ: { success, preview: { amount, date, category, supplier, ... }, financials }
   */
  const EXPENSE_ROLES = ['PM', 'HEAD_PM'];

  fastify.post('/expense-recognize', {
    preHandler: [fastify.requireRoles(EXPENSE_ROLES)]
  }, async (request, reply) => {
    const { work_id, type, data, mime_type } = request.body || {};

    if (!work_id) return reply.code(400).send({ error: 'work_id обязателен' });
    if (!type || !data) return reply.code(400).send({ error: 'type и data обязательны' });

    const expRecognize = require('../services/expense-recognize');
    const startTime = Date.now();

    try {
      // Данные работы
      const wRes = await db.query('SELECT * FROM works WHERE id = $1', [work_id]);
      const work = wRes.rows[0];
      if (!work) return reply.code(404).send({ error: 'Работа не найдена' });

      let recognized;

      if (type === 'qr') {
        // QR фискального чека → ФНС API
        const fiscal = expRecognize.parseFiscalQR(data);
        if (!fiscal) {
          return reply.send({
            success: false,
            error: 'Не удалось распознать QR-код фискального чека. Формат: t=...&s=...&fn=...&i=...&fp=...'
          });
        }
        recognized = await expRecognize.fetchFromFNS(fiscal);
        // Автоопределение категории по позициям
        if (recognized.items && recognized.items.length > 0 && !recognized.category) {
          recognized.category = guessCategory(recognized);
        }
        if (!recognized.description && recognized.items && recognized.items.length > 0) {
          recognized.description = recognized.items.slice(0, 3).map(i => i.name).join(', ');
          if (recognized.items.length > 3) recognized.description += ` и ещё ${recognized.items.length - 3}`;
        }
      } else if (type === 'image') {
        // Фото → Claude Vision
        recognized = await expRecognize.recognizeImage(aiProvider, data, mime_type || 'image/jpeg');
      } else if (type === 'text') {
        // Текст → Claude
        recognized = await expRecognize.recognizeText(aiProvider, data);
      } else {
        return reply.code(400).send({ error: 'Неизвестный type. Допустимо: qr, image, text' });
      }

      if (recognized.error) {
        return reply.send({ success: false, error: recognized.error });
      }

      // Строим карточку-превью
      const preview = expRecognize.buildPreviewCard(recognized, work);
      // Текущая финансовая сводка
      const financials = await expRecognize.getWorkFinancials(db, work_id);

      return reply.send({
        success: true,
        preview,
        financials,
        elapsed_ms: Date.now() - startTime
      });
    } catch (err) {
      console.error('[expense-recognize ERROR]:', err.message, err.stack);
      return reply.code(500).send({ error: err.message });
    }
  });

  /**
   * POST /api/mimir/expense-confirm
   * Body: { work_id, amount, date, category, supplier, description, document_id?,
   *         doc_number?, vat_rate?, vat_amount?, amount_ex_vat?, inn?, items?[] }
   *
   * Вносит расход + позиции items → триггер пересчитывает cost_fact → возвращает новую сводку.
   */
  fastify.post('/expense-confirm', {
    preHandler: [fastify.requireRoles(EXPENSE_ROLES)]
  }, async (request, reply) => {
    const {
      work_id, amount, date, category, subcategory, supplier, description, notes, document_id,
      doc_number, vat_rate, vat_amount, amount_ex_vat, inn, items, receipt_url,
      payment_method
    } = request.body || {};
    const user = request.user;

    if (!work_id || !amount) {
      return reply.code(400).send({ error: 'work_id и amount обязательны' });
    }

    const expRecognize = require('../services/expense-recognize');

    try {
      // Сводка ДО
      const before = await expRecognize.getWorkFinancials(db, work_id);
      if (!before) return reply.code(404).send({ error: 'Работа не найдена' });

      // INSERT через единую точку записи (см. src/services/work-expense-writer.js).
      // Мимир-Кошелёк — это распознавание чеков (QR/фото/текст), все его расходы
      // по умолчанию payment_method='cash' (получают 55% налог). Если безнал/самозанятый —
      // клиент должен явно прислать payment_method в body.
      const { insertWorkExpense } = require('../services/work-expense-writer');
      const expense = await insertWorkExpense(db, {
        work_id,
        category: category || 'other',
        subcategory: subcategory || null,
        description,
        amount,
        date,
        supplier,
        notes,
        doc_number,
        vat_rate,
        vat_amount,
        amount_ex_vat,
        receipt_url,
        payment_method: payment_method || 'cash',
        source_table: 'mimir_expense',
        status: 'confirmed',
        created_by: user.id,
      });

      // Сохранить позиции (items) в work_expense_items
      if (Array.isArray(items) && items.length > 0) {
        for (let i = 0; i < items.length; i++) {
          const it = items[i];
          await db.query(
            `INSERT INTO work_expense_items (expense_id, position, name, unit, quantity, price, amount, vat_rate, vat_amount, note)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
            [
              expense.id, i + 1,
              String(it.name || it.description || '').substring(0, 500),
              it.unit || 'шт',
              it.quantity || 1,
              it.price != null ? Number(it.price) : null,
              it.sum != null ? Number(it.sum) : (it.amount != null ? Number(it.amount) : null),
              it.vat_rate != null ? Number(it.vat_rate) : null,
              it.vat_amount != null ? Number(it.vat_amount) : null,
              it.note || null
            ]
          );
        }
      }

      // Привязка документа (если загружен)
      if (document_id) {
        await db.query(
          'UPDATE documents SET work_id = $1 WHERE id = $2',
          [work_id, document_id]
        ).catch(() => {});
        // Привязать preview к расходу
        const { rows: [doc] } = await db.query('SELECT filename FROM documents WHERE id = $1', [document_id]).catch(() => ({ rows: [] }));
        if (doc && !receipt_url) {
          await db.query('UPDATE work_expenses SET receipt_url = $1 WHERE id = $2',
            [`/api/files/preview/${doc.filename}`, expense.id]).catch(() => {});
        }
      }

      // Сводка ПОСЛЕ (триггер уже обновил cost_fact)
      const after = await expRecognize.getWorkFinancials(db, work_id);

      return reply.send({
        success: true,
        expense,
        items_count: Array.isArray(items) ? items.length : 0,
        before,
        after,
        delta: {
          cost_fact: after.cost_fact - before.cost_fact,
          profit: after.profit - before.profit,
          margin_pct: Math.round((after.margin_pct - before.margin_pct) * 10) / 10
        }
      });
    } catch (err) {
      console.error('[expense-confirm ERROR]:', err.message, err.stack);
      return reply.code(500).send({ error: err.message });
    }
  });

  /**
   * GET /api/mimir/expense-works — список работ РП для выбора в Кошельке
   * Возвращает работы с финансовой сводкой.
   */
  fastify.get('/expense-works', {
    preHandler: [fastify.requireRoles(EXPENSE_ROLES)]
  }, async (request, reply) => {
    const user = request.user;
    const isAdmin = ['ADMIN', 'DIRECTOR_GEN', 'DIRECTOR_COMM'].includes(user.role);

    let sql = `SELECT id, work_title, work_number, contract_value, cost_fact, cost_plan, work_status, customer_name, city
               FROM works WHERE deleted_at IS NULL`;
    const params = [];

    if (!isAdmin) {
      sql += ' AND pm_id = $1';
      params.push(user.id);
    }
    sql += ` ORDER BY
      CASE WHEN btrim(lower(work_status)) IN ('в работе', 'мобилизация') THEN 0 ELSE 1 END,
      updated_at DESC NULLS LAST
      LIMIT 50`;

    const result = await db.query(sql, params);

    const works = result.rows.map(w => {
      const costFact = Number(w.cost_fact) || 0;
      const contractValue = Number(w.contract_value) || 0;
      const profit = contractValue - costFact;
      return {
        ...w,
        cost_fact: costFact,
        contract_value: contractValue,
        profit: Math.round(profit),
        margin_pct: contractValue > 0 ? Math.round(((profit / contractValue) * 100) * 10) / 10 : 0
      };
    });

    return { works };
  });

  /**
   * GET /api/mimir/expense-history?work_id=N — последние расходы работы
   */
  fastify.get('/expense-history', {
    preHandler: [fastify.requireRoles(EXPENSE_ROLES)]
  }, async (request, reply) => {
    const { work_id, limit = 20 } = request.query;
    if (!work_id) return reply.code(400).send({ error: 'work_id обязателен' });

    const result = await db.query(
      `SELECT e.*, u.name as created_by_name
       FROM work_expenses e
       LEFT JOIN users u ON e.created_by = u.id
       WHERE e.work_id = $1
       ORDER BY e.created_at DESC
       LIMIT $2`,
      [work_id, limit]
    );

    const expRecognize = require('../services/expense-recognize');
    const financials = await expRecognize.getWorkFinancials(db, work_id);

    return { expenses: result.rows, financials };
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // Прогоны Мимира (трассы L1/L2/L3) — экран «Прогоны Мимира» / SystemPanel
  // ═══════════════════════════════════════════════════════════════════════════
  const tracesSvc = require('../services/mimir-chat-traces');

  fastify.get('/chat-runs', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    const user = request.user;
    const q = request.query || {};
    const seeAll = mimirData.hasFullAccess(user && user.role);
    const filterUserId = seeAll && q.user_id ? Number(q.user_id) : (seeAll ? null : user.id);
    try {
      const rows = await tracesSvc.listTraces(db, {
        userId: filterUserId || (seeAll ? null : user.id),
        seeAll,
        level: q.level || null,
        since: q.since || null,
        limit: q.limit || 30,
      });
      return {
        ok: true,
        runs: rows.map((r) => ({
          id: r.id,
          run_id: r.run_id,
          conversation_id: r.conversation_id,
          user_id: r.user_id,
          user_name: r.user_name || null,
          level: r.level,
          question: String(r.question || '').slice(0, 200),
          status: r.status,
          iterations: r.iterations,
          tools_count: Number(r.tools_count) || 0,
          duration_ms: r.duration_ms,
          started_at: r.started_at,
          finished_at: r.finished_at,
        })),
      };
    } catch (e) {
      request.log.warn({ err: e.message }, '[mimir] chat-runs list');
      return reply.code(500).send({ ok: false, error: e.message });
    }
  });

  fastify.get('/chat-runs/:id', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    const user = request.user;
    const seeAll = mimirData.hasFullAccess(user && user.role);
    try {
      const row = await tracesSvc.getTrace(db, request.params.id, {
        userId: user.id,
        seeAll,
      });
      if (!row) return reply.code(404).send({ ok: false, error: 'прогон не найден' });
      return {
        ok: true,
        run: {
          id: row.id,
          run_id: row.run_id,
          conversation_id: row.conversation_id,
          user_id: row.user_id,
          user_name: row.user_name || null,
          level: row.level,
          question: row.question,
          status: row.status,
          iterations: row.iterations,
          tool_calls: row.tool_calls || [],
          checklist: row.checklist || [],
          notes: row.notes || [],
          findings: row.findings || [],
          answer_excerpt: row.answer_excerpt || '',
          tokens_in: row.tokens_in,
          tokens_out: row.tokens_out,
          duration_ms: row.duration_ms,
          error_text: row.error_text,
          started_at: row.started_at,
          finished_at: row.finished_at,
        },
      };
    } catch (e) {
      request.log.warn({ err: e.message }, '[mimir] chat-runs get');
      return reply.code(500).send({ ok: false, error: e.message });
    }
  });
}

/**
 * Автоопределение категории по позициям чека.
 */
function guessCategory(recognized) {
  const text = (recognized.items || []).map(i => (i.name || '').toLowerCase()).join(' ')
    + ' ' + ((recognized.seller || '') + ' ' + (recognized.address || '')).toLowerCase();

  if (/такси|uber|яндекс.такси|ситимобил/i.test(text)) return 'tickets';
  if (/отел|гостиниц|booking|hostel|квартир|аренда жил/i.test(text)) return 'accommodation';
  if (/кафе|ресторан|столов|буфет|обед|ужин|завтрак|продукт|магнит|пятёрочк|перекрёсто/i.test(text)) return 'per_diem';
  if (/билет|ржд|аэрофлот|s7|победа|авиа|жд|поезд|электричк/i.test(text)) return 'tickets';
  if (/леруа|строй|крепёж|гермети|инструмент|болт|гайк|труб|кабел|провод/i.test(text)) return 'materials';
  if (/бензин|азс|топлив|лукойл|газпром|роснефт|shell/i.test(text)) return 'other';

  return 'other';
}

module.exports = mimirRoutes;
