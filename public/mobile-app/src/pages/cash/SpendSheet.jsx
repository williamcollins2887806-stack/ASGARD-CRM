import { useState, useEffect, useMemo } from 'react';
import { Search, X as XIcon } from 'lucide-react';
import { api } from '@/api/client';
import { BottomSheet } from '@/components/shared/BottomSheet';
import { formatMoney } from '@/lib/utils';
import { useHaptic } from '@/hooks/useHaptic';

/**
 * SpendSheet — единая форма списания (D-457).
 *
 * Одна форма для всех ролей вместо трёх разных кнопок:
 *   personal → курьер / офис / свои          → cash_expenses
 *   work     → трата на объект (+ работа)     → work_expenses (попадёт в себестоимость)
 *   per_diem → суточные сотруднику            → worker_payments (получатель увидит)
 *
 * Минус разрешён: нет нала компании — запись всё равно сохраняется, баланс
 * уходит в минус = «потратил свои». Это не ошибка, а учёт.
 */

const KINDS = [
  { code: 'personal', icon: '📦', label: 'Курьер / офис', hint: 'Без объекта' },
  { code: 'work',     icon: '🧱', label: 'На объект',     hint: 'В себестоимость' },
  { code: 'per_diem', icon: '🍽', label: 'Суточные',      hint: 'Сотруднику' },
];

function extractList(res) {
  if (Array.isArray(res)) return res;
  if (Array.isArray(res?.employees)) return res.employees;
  if (Array.isArray(res?.works)) return res.works;
  if (Array.isArray(res?.items)) return res.items;
  return [];
}

export default function SpendSheet({ open, onClose, onSaved, balance = 0 }) {
  const haptic = useHaptic();
  const [kind, setKind] = useState('personal');
  const [amount, setAmount] = useState('');
  const [description, setDescription] = useState('');
  const [employee, setEmployee] = useState(null);
  const [empQuery, setEmpQuery] = useState('');
  const [employees, setEmployees] = useState([]);
  const [workId, setWorkId] = useState('');
  const [works, setWorks] = useState([]);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    setKind('personal');
    setAmount('');
    setDescription('');
    setEmployee(null);
    setEmpQuery('');
    setWorkId('');
    setSaving(false);
    (async () => {
      try {
        const [wRes, eRes] = await Promise.all([
          api.get('/works?limit=2000').catch(() => null),
          api.get('/employees?limit=2000').catch(() => null),
        ]);
        setWorks(extractList(wRes));
        setEmployees(extractList(eRes));
      } catch {
        setWorks([]);
        setEmployees([]);
      }
    })();
  }, [open]);

  const empCandidates = useMemo(() => {
    if (employee || empQuery.trim().length < 2) return [];
    const q = empQuery.trim().toLowerCase();
    return employees.filter((e) => {
      const name = String(e.fio || e.full_name || e.name || '').toLowerCase();
      return name.includes(q);
    }).slice(0, 8);
  }, [employee, empQuery, employees]);

  const amt = Number(String(amount).replace(',', '.')) || 0;
  const after = Number(balance || 0) - amt;
  const willBeOwn = after < 0;

  const canSubmit = amt > 0
    && description.trim().length > 0
    && (kind !== 'work' || !!workId)
    && (kind !== 'per_diem' || !!employee)
    && !saving;

  const submit = async () => {
    if (!canSubmit) return;
    haptic.light();
    setSaving(true);
    try {
      const body = { kind, amount: amt, description: description.trim() };
      if (kind === 'work') body.work_id = Number(workId);
      if (kind === 'per_diem') body.employee_id = Number(employee.id);

      const res = await api.post('/cash/spend', body);
      haptic.success();
      const afterVal = Number(res?.balance_after ?? after);
      if (Number(res?.spending_own) || afterVal < 0) {
        window.alert(
          `Записано. Баланс ${formatMoney(afterVal)} — в минусе ${formatMoney(Math.abs(afterVal))} это ваши деньги.`
        );
      }
      onClose();
      onSaved?.();
    } catch (e) {
      haptic.error();
      window.alert('Ошибка: ' + (e.body?.message || e.message || 'не удалось записать'));
      setSaving(false);
    }
  };

  return (
    <BottomSheet open={open} onClose={onClose} title="Списать деньги" maxHeight="92vh">
      <div className="flex flex-col gap-3 pb-4">
        <p className="text-[12px] leading-snug" style={{ color: 'var(--text-secondary)' }}>
          Сумма и на что. Если трата на объект — выберите работу, чтобы она попала в себестоимость.
        </p>

        <div>
          <label className="input-label">Куда отнести</label>
          <div className="flex gap-1.5 mt-1">
            {KINDS.map((k) => (
              <button
                key={k.code}
                type="button"
                onClick={() => { haptic.light(); setKind(k.code); }}
                className="flex-1 spring-tap"
                style={{
                  padding: '8px 4px',
                  borderRadius: 12,
                  background: kind === k.code
                    ? 'color-mix(in srgb, var(--gold) 15%, transparent)'
                    : 'var(--bg-surface)',
                  color: kind === k.code ? 'var(--gold)' : 'var(--text-secondary)',
                  border: kind === k.code
                    ? '0.5px solid color-mix(in srgb, var(--gold) 30%, var(--border-norse))'
                    : '0.5px solid var(--border-norse)',
                  fontWeight: 600,
                  fontSize: 11,
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'center',
                  gap: 2,
                }}
              >
                <span style={{ fontSize: 18 }}>{k.icon}</span>
                {k.label}
              </button>
            ))}
          </div>
        </div>

        <div>
          <label className="input-label">Сумма (₽) *</label>
          <input
            type="number"
            inputMode="decimal"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            placeholder="0"
            className="input-field"
            style={{ fontSize: 20, fontWeight: 700 }}
          />
        </div>

        <div>
          <label className="input-label">На что *</label>
          <input
            type="text"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder={kind === 'per_diem' ? 'Суточные за смену' : 'Курьеру за доставку документов'}
            className="input-field"
          />
          <p className="text-[11px] mt-1" style={{ color: 'var(--text-tertiary)' }}>
            Это увидят бухгалтерия и директор в выписке.
          </p>
        </div>

        {kind === 'work' && (
          <div>
            <label className="input-label">Работа *</label>
            <select value={workId} onChange={(e) => setWorkId(e.target.value)} className="input-field">
              <option value="">Выберите работу</option>
              {works.slice(0, 400).map((w) => (
                <option key={w.id} value={w.id}>
                  {w.work_title || w.title || `Работа #${w.id}`}
                </option>
              ))}
            </select>
            <p className="text-[11px] mt-1" style={{ color: 'var(--text-tertiary)' }}>
              Без работы трата не попадёт в расходы объекта.
            </p>
          </div>
        )}

        {kind === 'per_diem' && (
          <div>
            <label className="input-label">Сотрудник *</label>
            {employee ? (
              <div
                className="flex items-center justify-between gap-2 mt-1 rounded-xl px-3 py-2"
                style={{ background: 'var(--bg-surface)', border: '0.5px solid var(--border-norse)' }}
              >
                <span className="text-[14px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                  {employee.fio || employee.full_name || employee.name || `#${employee.id}`}
                </span>
                <button type="button" className="spring-tap p-1" onClick={() => { setEmployee(null); setEmpQuery(''); }}>
                  <XIcon size={16} style={{ color: 'var(--text-tertiary)' }} />
                </button>
              </div>
            ) : (
              <>
                <div className="relative mt-1">
                  <Search size={14} style={{ position: 'absolute', left: 10, top: 14, color: 'var(--text-tertiary)' }} />
                  <input
                    type="text"
                    value={empQuery}
                    onChange={(e) => setEmpQuery(e.target.value)}
                    placeholder="ФИО сотрудника…"
                    className="input-field"
                    style={{ paddingLeft: 32 }}
                  />
                </div>
                {empCandidates.length > 0 && (
                  <div className="mt-1 rounded-xl overflow-hidden" style={{ border: '0.5px solid var(--border-norse)' }}>
                    {empCandidates.map((emp) => (
                      <button
                        key={emp.id}
                        type="button"
                        className="w-full text-left spring-tap px-3 py-2 text-[13px]"
                        style={{ background: 'var(--bg-surface)', color: 'var(--text-primary)', borderBottom: '0.5px solid var(--border-norse)' }}
                        onClick={() => { haptic.light(); setEmployee(emp); setEmpQuery(''); }}
                      >
                        {emp.fio || emp.full_name || emp.name || `#${emp.id}`}
                      </button>
                    ))}
                  </div>
                )}
              </>
            )}
          </div>
        )}

        <div
          className="rounded-xl px-3 py-2.5"
          style={{
            background: 'var(--bg-surface)',
            border: `0.5px solid ${willBeOwn ? 'var(--danger-ink)' : 'var(--border-norse)'}`,
          }}
        >
          <div className="flex items-center justify-between text-[12px]" style={{ color: 'var(--text-secondary)' }}>
            <span>На руках сейчас</span>
            <strong style={{ color: 'var(--text-primary)' }}>{formatMoney(balance)}</strong>
          </div>
          <div className="flex items-center justify-between text-[12px] mt-1">
            <span style={{ color: 'var(--text-secondary)' }}>После списания</span>
            <strong style={{ color: willBeOwn ? 'var(--danger-ink)' : 'var(--text-primary)' }}>
              {formatMoney(after)}
            </strong>
          </div>
          {willBeOwn && (
            <p className="text-[11px] leading-snug mt-2" style={{ color: 'var(--danger-ink)' }}>
              Выйдете в минус на {formatMoney(Math.abs(after))} — это ваши деньги. Запись сохранится, чтобы расход был учтён.
            </p>
          )}
        </div>

        <button
          type="button"
          onClick={submit}
          disabled={!canSubmit}
          className="btn-primary spring-tap mt-1"
          style={{ opacity: canSubmit ? 1 : 0.5 }}
        >
          {saving ? 'Сохраняем…' : 'Списать'}
        </button>
      </div>
    </BottomSheet>
  );
}
