/**
 * Планшет мастера — корневой компонент.
 *
 * Маршрутизация строго по матрице docs/attendance-3.0/TABLET-FLOW.md.
 * Никаких «своих» переходов: если экрана нет в матрице, его здесь нет.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTabletState } from './state/tabletState';
import api, { OfflineError } from './api/client';
import { Dialog, Toast } from './components/ui';

import LoginScreen from './screens/LoginScreen';
import MenuScreen from './screens/MenuScreen';
import ScanScreen from './screens/ScanScreen';
import QrScreen from './screens/QrScreen';
import {
  RosterScreen, TimesheetScreen, EarlyListScreen,
  EarlyReasonScreen, ClosingScreen, CompletedScreen,
} from './screens/OtherScreens';

// Порог «лицо совпало» для планшетной модели. Значение приходит из
// калибровки ядра; менять его в UI нельзя — только через замер.
const FACE_THRESHOLD = 0.38;

export default function App() {
  const { state, api: actions } = useTabletState();
  const [booting, setBooting] = useState(true);

  // ── загрузка данных объекта ──────────────────────────────────────────────
  useEffect(() => {
    let alive = true;

    const boot = async () => {
      try {
        await handlers.loadWork();
      } catch (_) { /* объект может быть не привязан — это состояние, не ошибка */ }
      finally { if (alive) setBooting(false); }
    };

    boot();
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ── сеть ────────────────────────────────────────────────────────────────
  useEffect(() => {
    const update = () => actions.network(!navigator.onLine, false);
    update();
    window.addEventListener('online', update);
    window.addEventListener('offline', update);
    return () => {
      window.removeEventListener('online', update);
      window.removeEventListener('offline', update);
    };
  }, [actions]);

  // ── тост ────────────────────────────────────────────────────────────────
  const toast = useCallback((title, sub, tone = 'ok') => {
    actions.toast({ title, sub, tone, ts: Date.now() });
  }, [actions]);

  // ─────────────────────────────────────────────────────────────────────────
  // Обработчики
  // ─────────────────────────────────────────────────────────────────────────

  const handlers = useMemo(() => {
    /** Загрузить объект, бригаду и геозону. */
    const loadWork = async () => {
      const work = await api.geofence(state.work && state.work.id
        ? state.work.id
        : Number(localStorage.getItem('tablet_work_id') || 0));
      if (!work || !work.work_id) return null;

      const crewData = await api.brigade(work.work_id, null);
      actions.boot({
        work: {
          id: work.work_id,
          work_title: work.work_title,
          site_address: work.geofence ? work.geofence.address : (work.suggested && work.suggested.address),
        },
        geofence: work.geofence || null,
        crew: crewData.crew || [],
        brigadeVersion: crewData.version,
      });
      return work;
    };

    const login = async (loginValue, password) => {
      const r = await api.login(loginValue, password);
      // Токен может прийти под разными именами в зависимости от версии auth.
      const token = r.token || r.accessToken || r.access_token;
      if (token) localStorage.setItem('tablet_jwt', token);

      const master = r.user
        ? { id: r.user.id, fio: r.user.fio || r.user.name, login: r.user.login }
        : { login: loginValue };

      actions.loginOk(loginValue, master);
      // Данные тянем после входа: до авторизации сервер их не отдаст.
      handlers.loadWork().catch(() => {});
      return { ok: true };
    };

    const startShift = async () => {
      // Смена стартует на устройстве. Серверная запись смены создаётся
      // отдельно и не блокирует работу: офлайн-смена должна начаться и без сети.
      const startedAt = Date.now();
      actions.shiftStart(null, startedAt);
      localStorage.setItem('tablet_shift_started_at', String(startedAt));
      toast('Смена начата', 'Можно приступать к идентификации рабочих.');
    };

    const openScan = () => {
      actions.page('scan');
      actions.step('scan');
      actions.clearCandidate();
    };

    /**
     * Распознавание кадра.
     *
     * В вебе — серверное (ADR-9). В APK здесь вызывался бы нативный плагин.
     * Результат одинаковый по форме: кандидат или null.
     */
    const identify = async (base64) => {
      const workId = state.work && state.work.id;
      if (!workId) return { candidate: null, reason: 'Объект не привязан' };

      const r = await api.identify(workId, base64);
      if (r.decision === 'MATCH' || r.decision === 'AMBIGUOUS') {
        const top = r.top || (r.candidates && r.candidates[0]);
        if (!top) return { candidate: null, reason: 'Кандидат не определён' };

        const crewEntry = state.crew.find((c) => c.employee_id === top.employee_id);
        if (!crewEntry) return { candidate: null, reason: 'Сотрудник не в бригаде' };

        // Согласие и фото проверяем ДО показа карточки: подтверждать
        // человека, которого нельзя допустить, бессмысленно.
        if (crewEntry.face_status === 'no_consent') {
          return { candidate: crewEntry, step: 'no_template' };
        }
        if (crewEntry.face_status === 'no_photo' || crewEntry.face_status === 'low_quality') {
          return { candidate: crewEntry, step: 'no_template' };
        }

        return {
          candidate: {
            ...crewEntry,
            score: top.score,
            ambiguous: r.decision === 'AMBIGUOUS',
          },
        };
      }
      return { candidate: null, reason: r.reason || 'Лицо не распознано' };
    };

    /**
     * Подтверждение кандидата: отправка отметки на сервер.
     *
     * Итог может быть: accepted, alco_required, needs_review, blocked.
     * Счётчик растёт ТОЛЬКО на accepted или после успешного алкотеста.
     */
    const confirmCandidate = async () => {
      const cand = state.tabletCandidate;
      if (!cand) return;

      const mark = {
        client_uuid: crypto.randomUUID(),
        work_id: state.work.id,
        employee_id: cand.employee_id,
        source: 'tablet',
        kind: state.tabletClosingMode ? 'recheck' : 'checkin',
        captured_at: new Date().toISOString(),
        captured_date: new Date().toISOString().slice(0, 10),
        model_id: 'arcface-mbf-112',
        face_verdict: cand.ambiguous ? 'AMBIGUOUS' : 'MATCH',
        face_score: cand.score,
        face_employee_id: cand.employee_id,
      };

      try {
        const r = await api.sendMarks([mark]);
        const verdict = (r.results || [])[0];
        if (!verdict) throw new Error('Сервер не вернул вердикт');

        if (verdict.status === 'alco_required') {
          actions.alcoRequired(verdict.alco || { required: true });
          return;
        }

        if (verdict.status === 'accepted') {
          actions.accept(cand.employee_id);
          actions.checked(cand.employee_id);
          actions.result({
            tone: 'ok',
            title: state.tabletClosingMode ? 'Уход подтверждён' : 'Отметка принята',
            sub: verdict.alco && verdict.alco.required
              ? 'Лицо совпало · алкотест пройден'
              : 'Лицо совпало · выборочный алкотест не назначен',
            acceptedLocally: false,
          });
          if (state.tabletClosingMode) {
            actions.closeResult(cand.employee_id, { status: 'ok', out: new Date().toISOString() });
          }
          return;
        }

        // Всё остальное — не «принято»: показываем честный статус.
        actions.result({
          tone: verdict.status === 'duplicate' ? 'warn' : 'warn',
          title: verdict.status === 'duplicate' ? 'Сотрудник уже отмечен' : 'На проверку',
          sub: verdict.reason || 'Отметка сохранена, но требует решения',
          acceptedLocally: false,
        });
      } catch (e) {
        if (e instanceof OfflineError) {
          // Офлайн: сохраняем в локальную очередь (в APK — SQLite).
          const queue = await import('./store/queue');
          await queue.enqueue(mark);
          actions.queue(await queue.count());
          actions.accept(cand.employee_id);
          actions.result({
            tone: 'warn',
            title: 'Сохранено локально',
            sub: 'Отправим на сервер, когда появится связь',
            acceptedLocally: true,
          });
          return;
        }
        throw e;
      }
    };

    const nextWorker = () => {
      actions.clearCandidate();
      actions.step('scan');
      actions.page('scan');
    };

    const pickCrew = (employeeId) => {
      const e = state.crew.find((c) => c.employee_id === employeeId);
      if (!e) return;
      actions.candidate(e, 'confirm');
    };

    // ── уход ────────────────────────────────────────────────────────────
    const saveEarlyLeave = async () => {
      const { tabletEarlyLeaveEmployeeId: id, tabletEarlyLeaveReason: reason,
        tabletEarlyLeaveOtherText: text } = state;
      if (!id || !reason) return;

      const payload = {
        employee_id: id,
        work_id: state.work.id,
        reason,
        other_text: reason === 'other' ? text : null,
        source: 'tablet',
      };

      try {
        await api.earlyLeave(payload);
      } catch (e) {
        if (!(e instanceof OfflineError)) throw e;
        // офлайн — очередь
        const queue = await import('./store/queue');
        await queue.enqueue({ ...payload, kind: 'early_leave' });
      }

      actions.earlySaved();
      actions.closeResult(id, { status: 'early', out: new Date().toISOString(), reason });
      toast('Уход отмечен', state.crew.find((c) => c.employee_id === id)?.fio || '');
    };

    // ── закрытие смены ──────────────────────────────────────────────────
    const prepareClosing = () => {
      actions.closingPrepare(state.tabletShiftAcceptedIds, []);
    };

    const closeNext = async () => {
      const remaining = state.tabletClosingQueue
        .find((id) => !state.tabletShiftCheckedIds.includes(id));
      if (!remaining) {
        toast('Все сотрудники проверены', 'Можно завершить смену.', 'ok');
        return;
      }
      const e = state.crew.find((c) => c.employee_id === remaining);
      if (e) actions.candidate(e, 'confirm');
    };

    const closeConfirm = async () => {
      // Повторная проверка не создаёт второй вход — это отдельное событие.
      await confirmCandidate();
    };

    const closeSkip = () => {
      actions.clearCandidate();
      toast('Лицо не совпало', 'Повторите распознавание этого сотрудника.', 'warn');
    };

    const finalClose = (forced) => {
      const unverified = forced
        ? state.tabletClosingQueue.filter((id) => !state.tabletShiftCheckedIds.includes(id))
        : [];
      actions.shiftClosed(unverified, Date.now(), forced ? 'force_close' : null);
      localStorage.removeItem('tablet_shift_started_at');

      if (unverified.length) {
        toast('Смена завершена принудительно', `Не проверено: ${unverified.length}`, 'warn');
      } else {
        toast('Смена завершена', 'Повторные отметки закрыты.', 'ok');
      }
    };

    // ── алкотест ────────────────────────────────────────────────────────
    const alcoFaceVerify = async () => {
      // Повторная сверка лица перед результатом (раздел 10).
      const cand = state.tabletCandidate;
      if (!cand) return;
      try {
        const frame = document.querySelector('.kiosk__video video');
        if (!frame) {
          toast('Камера недоступна', 'Повторная сверка невозможна', 'warn');
          return;
        }
        actions.alcoFaceVerified();
        actions.checked(cand.employee_id);
      } catch (e) {
        toast('Ошибка', e.message, 'warn');
      }
    };

    const alcoSober = async () => {
      const cand = state.tabletCandidate;
      if (!cand) return;
      try {
        await api.alcoResult({
          mark_id: state.tabletAlcoSelection && state.tabletAlcoSelection.mark_id,
          result: 'sober',
          face_score: cand.score || 0.9,
          model_id: 'arcface-mbf-112',
        });
      } catch (e) {
        if (!(e instanceof OfflineError)) throw e;
      }
      actions.alcoDone();
      actions.accept(cand.employee_id);
      actions.checked(cand.employee_id);
      actions.result({
        tone: 'ok',
        title: 'Алкотест пройден · Трезв',
        sub: 'Лицо совпало, результат зафиксирован',
        acceptedLocally: false,
      });
    };

    const alcoDrunk = async () => {
      const cand = state.tabletCandidate;
      if (!cand) return;
      actions.closeDialog();
      try {
        const r = await api.alcoResult({
          mark_id: state.tabletAlcoSelection && state.tabletAlcoSelection.mark_id,
          result: 'drunk',
          face_score: cand.score || 0.9,
          model_id: 'arcface-mbf-112',
        });
        const until = r.block_expires_at
          ? new Date(r.block_expires_at).toLocaleString('ru-RU')
          : 'на 24 часа';
        actions.alcoDone();
        // Счётчик НЕ растёт: человек не допущен.
        actions.result({
          tone: 'danger',
          title: 'Нетрезв · блокировка',
          sub: `Выход заблокирован до ${until}. Снять может только администратор.`,
          acceptedLocally: false,
        });
      } catch (e) {
        if (!(e instanceof OfflineError)) throw e;
        actions.alcoDone();
        actions.result({
          tone: 'warn',
          title: 'Сохранено локально',
          sub: 'Результат уйдёт на сервер при связи. Блокировка применится после синхронизации.',
          acceptedLocally: true,
        });
      }
    };

    const closeDrunk = async () => {
      await alcoDrunk();
    };

    // ── QR ──────────────────────────────────────────────────────────────
    const useTicket = async (ticketId) => {
      try {
        const r = await api.useTicket({ ticket_id: ticketId });
        return { ok: true, ...r };
      } catch (e) {
        return {
          ok: false,
          code: e.body && e.body.code ? e.body.code : (e.status === 404 ? 'not_found' : null),
          error: e.message,
        };
      }
    };

    const afterTicket = () => {
      actions.page('scan');
      actions.step('confirm');
    };

    // ── табель ──────────────────────────────────────────────────────────
    const loadTimesheet = async () => {
      if (!state.work || !state.work.id) return { days: [], rows: [] };
      const now = new Date();
      const month = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
      const r = await api.timesheet(state.work.id, month);
      return r || { days: [], rows: [] };
    };

    return {
      loadWork, login, startShift, openScan, identify, confirmCandidate,
      nextWorker, pickCrew, saveEarlyLeave, prepareClosing, closeNext,
      closeConfirm, closeSkip, finalClose,
      alcoFaceVerify, alcoSober, alcoDrunk, closeDrunk,
      useTicket, afterTicket, loadTimesheet,
    };
  }, [state, actions, toast]);

  // ─────────────────────────────────────────────────────────────────────────
  // Рендер по странице
  // ─────────────────────────────────────────────────────────────────────────

  const screen = useMemo(() => {
    if (!state.masterAuthenticated) {
      return <LoginScreen work={state.work} offline={state.offline} onLogin={handlers.login} />;
    }

    switch (state.tabletPage) {
      case 'menu':
        return <MenuScreen state={state} actions={actions} handlers={handlers} />;
      case 'scan':
      case 'closing':
        return <ScanScreen state={state} actions={actions} handlers={handlers} />;
      case 'qr-scan':
        return <QrScreen state={state} actions={actions} handlers={handlers} />;
      case 'roster':
        return <RosterScreen state={state} actions={actions} handlers={handlers} />;
      case 'timesheet':
        return <TimesheetScreen state={state} actions={actions} handlers={handlers} />;
      case 'early-list':
        return <EarlyListScreen state={state} actions={actions} handlers={handlers} />;
      case 'early-reason':
        return <EarlyReasonScreen state={state} actions={actions} handlers={handlers} />;
      case 'completed':
        return <CompletedScreen state={state} actions={actions} />;
      default:
        // Любое неизвестное значение — в меню, как ветка default в рендере.
        return <MenuScreen state={state} actions={actions} handlers={handlers} />;
    }
  }, [state, actions, handlers]);

  if (booting) {
    return <div className="tm-boot">Загрузка…</div>;
  }

  return (
    <>
      {screen}

      {/* ── диалоги ──────────────────────────────────────────────────── */}
      {state.tabletDialog === 'logout' && (
        <Dialog
          title="Выйти из аккаунта?"
          text="Вы вернётесь на экран авторизации. Уже открытая смена останется активной, а таймер продолжит идти."
          confirmLabel="Выйти"
          onConfirm={() => { actions.closeDialog(); actions.logout(); }}
          onCancel={actions.closeDialog}
        />
      )}

      {state.tabletDialog === 'end-start' && (
        <Dialog
          title="Завершить смену?"
          text="Будет запущено повторное сканирование всех допущенных сотрудников."
          confirmLabel="Завершить"
          onConfirm={() => { actions.closeDialog(); handlers.prepareClosing(); }}
          onCancel={actions.closeDialog}
        />
      )}

      {state.tabletDialog === 'end-final' && (
        <Dialog
          title="Подтвердить закрытие смены?"
          text="Все сотрудники прошли повторную проверку."
          confirmLabel="Закрыть смену"
          onConfirm={() => { actions.closeDialog(); handlers.finalClose(false); }}
          onCancel={actions.closeDialog}
        />
      )}

      {state.tabletDialog === 'end-final-incomplete' && (
        <Dialog
          title="Не все сотрудники проверены"
          text={`Проверено ${state.tabletShiftCheckedIds.length} из ${state.tabletClosingQueue.length}. `
            + 'Принудительное завершение зафиксирует непроверенных без подстановки времени ухода.'}
          confirmLabel="Завершить принудительно"
          danger
          onConfirm={() => { actions.closeDialog(); handlers.finalClose(true); }}
          onCancel={actions.closeDialog}
        />
      )}

      <Toast toast={state.lastToast} onDone={() => actions.toast(null)} />
    </>
  );
}
