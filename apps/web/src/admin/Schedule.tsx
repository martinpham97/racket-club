import { formatMoney, formatMoneyInput, parseMoneyInput } from '@racket-club/core';
import { type FormEvent, type ReactNode, useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { ApiError, api } from '../api';
import { className, formatDate, formatWhen, localInputs, useLang, weekdayName } from '../format';
import type { ClassView, SessionView } from './schedule-api';

const LEVELS = ['beginner', 'improver', 'intermediate', 'advanced'] as const;

/** The message for a refused request: field paths come back separately as `fields`. */
function errorKey(err: unknown): string {
  if (!(err instanceof ApiError)) return 'schedule.errors.failed';
  const known: Record<string, string> = {
    'slot-taken': 'schedule.errors.slotTaken',
    cancelled: 'schedule.errors.cancelled',
    'already-cancelled': 'schedule.errors.cancelled',
  };
  return known[err.body.error ?? ''] ?? 'schedule.errors.failed';
}

// ---- List ------------------------------------------------------------------------

export function ScheduleList({ canEdit }: { canEdit: boolean }) {
  const { t, lang, locale } = useLang();
  const [classes, setClasses] = useState<ClassView[] | 'failed' | null>(null);

  useEffect(() => {
    api<ClassView[]>('/admin/classes')
      .then(setClasses)
      .catch(() => setClasses('failed'));
  }, []);

  return (
    <section className="rc-card" data-testid="schedule">
      <h2>{t('schedule.title')}</h2>
      {canEdit ? (
        <span className="rc-actions">
          <Link to="/admin/schedule/new" className="rc-button">
            {t('schedule.newClass')}
          </Link>
          <Link to="/admin/packs" className="rc-button rc-button-secondary">
            {t('packs.admin.open')}
          </Link>
        </span>
      ) : (
        <p className="rc-muted">{t('schedule.readOnly')}</p>
      )}
      <Link to="/admin/invoices">{t('owed.open')}</Link>
      {classes === null && <p>{t('schedule.loading')}</p>}
      {classes === 'failed' && <p className="rc-error">{t('schedule.loadFailed')}</p>}
      {Array.isArray(classes) && classes.length === 0 && <p>{t('schedule.empty')}</p>}
      {Array.isArray(classes) && classes.length > 0 && (
        <ul className="rc-list">
          {classes.map((c) => (
            <li key={c.classId}>
              <Link to={`/admin/schedule/${c.classId}`}>{className(c, lang)}</Link>
              <span className="rc-muted">
                {weekdayName(c.weekday, locale)} {c.startTime} · {c.venue}
              </span>
              <span className="rc-muted">
                {t('schedule.term', {
                  start: formatDate(c.term.start, locale),
                  end: formatDate(c.term.end, locale),
                })}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

// ---- Class form (new and edit) -----------------------------------------------------

interface FormValues {
  nameEn: string;
  nameVi: string;
  level: string;
  venue: string;
  weekday: string;
  startTime: string;
  durationMinutes: string;
  capacity: string;
  price: string;
  per: 'session' | 'term';
  termStart: string;
  termEnd: string;
}

const emptyForm: FormValues = {
  nameEn: '',
  nameVi: '',
  level: '',
  venue: '',
  weekday: '1',
  startTime: '18:00',
  durationMinutes: '90',
  capacity: '12',
  price: '',
  per: 'session',
  termStart: '',
  termEnd: '',
};

const formFrom = (c: ClassView): FormValues => ({
  nameEn: c.name.en,
  nameVi: c.name.vi ?? '',
  level: c.level ?? '',
  venue: c.venue,
  weekday: String(c.weekday),
  startTime: c.startTime,
  durationMinutes: String(c.durationMinutes),
  capacity: String(c.capacity),
  price: formatMoneyInput(c.price.cents),
  per: c.price.per,
  termStart: c.term.start,
  termEnd: c.term.end,
});

/** The request body the API checks with parseClassTemplate; null cents if the price is unreadable. */
const bodyFrom = (v: FormValues) => ({
  name: { en: v.nameEn, vi: v.nameVi },
  level: v.level,
  venue: v.venue,
  weekday: Number(v.weekday),
  startTime: v.startTime,
  durationMinutes: Number(v.durationMinutes),
  capacity: Number(v.capacity),
  price: { cents: parseMoneyInput(v.price), per: v.per },
  term: { start: v.termStart, end: v.termEnd },
});

function ClassForm({
  initial,
  editing,
  saving,
  invalid,
  onSubmit,
}: {
  initial: FormValues;
  editing: boolean;
  saving: boolean;
  invalid: string[];
  onSubmit: (values: FormValues, overrideMoved: boolean) => void;
}) {
  const { t, locale } = useLang();
  const [v, setV] = useState(initial);
  const [overrideMoved, setOverrideMoved] = useState(false);
  const set = (k: keyof FormValues) => (e: { target: { value: string } }) =>
    setV({ ...v, [k]: e.target.value });

  const fieldError = (path: string) => {
    if (!invalid.includes(path)) return null;
    const specific: Record<string, string> = {
      'term.end': 'schedule.errors.termEnd',
      weekday: 'schedule.errors.weekdayNotInTerm',
    };
    return <span className="rc-error">{t(specific[path] ?? 'schedule.errors.field')}</span>;
  };
  const field = (
    path: string,
    label: string,
    input: (props: { 'aria-invalid': boolean }) => ReactNode,
  ) => (
    // biome-ignore lint/a11y/noLabelWithoutControl: every caller passes its input, rendered inside this label
    <label className="rc-field">
      <span>{label}</span>
      {input({ 'aria-invalid': invalid.includes(path) })}
      {fieldError(path)}
    </label>
  );

  function submit(e: FormEvent) {
    e.preventDefault();
    onSubmit(v, overrideMoved);
  }

  return (
    <form onSubmit={submit} noValidate className="rc-stack" data-testid="class-form">
      {field('name.en', t('schedule.form.nameEn'), (p) => (
        <input {...p} value={v.nameEn} onChange={set('nameEn')} />
      ))}
      {field('name.vi', t('schedule.form.nameVi'), (p) => (
        <input {...p} lang="vi" value={v.nameVi} onChange={set('nameVi')} />
      ))}
      {field('level', t('schedule.form.level'), (p) => (
        <select {...p} value={v.level} onChange={set('level')}>
          <option value="">{t('schedule.form.anyLevel')}</option>
          {LEVELS.map((l) => (
            <option key={l} value={l}>
              {t(`onboarding.level.${l}`)}
            </option>
          ))}
        </select>
      ))}
      {field('venue', t('schedule.form.venue'), (p) => (
        <input {...p} value={v.venue} onChange={set('venue')} />
      ))}
      {field('weekday', t('schedule.form.weekday'), (p) => (
        <select {...p} value={v.weekday} onChange={set('weekday')}>
          {[1, 2, 3, 4, 5, 6, 0].map((d) => (
            <option key={d} value={d}>
              {weekdayName(d, locale)}
            </option>
          ))}
        </select>
      ))}
      {field('startTime', t('schedule.form.startTime'), (p) => (
        <input {...p} type="time" value={v.startTime} onChange={set('startTime')} />
      ))}
      {field('durationMinutes', t('schedule.form.duration'), (p) => (
        <input
          {...p}
          type="number"
          inputMode="numeric"
          min={15}
          step={15}
          value={v.durationMinutes}
          onChange={set('durationMinutes')}
        />
      ))}
      {field('capacity', t('schedule.form.capacity'), (p) => (
        <input
          {...p}
          type="number"
          inputMode="numeric"
          min={1}
          value={v.capacity}
          onChange={set('capacity')}
        />
      ))}
      {field('price.cents', t('schedule.form.price'), (p) => (
        <input {...p} inputMode="decimal" value={v.price} onChange={set('price')} />
      ))}
      {field('price.per', t('schedule.form.per'), (p) => (
        <select {...p} value={v.per} onChange={set('per')}>
          <option value="session">{t('schedule.form.perSession')}</option>
          <option value="term">{t('schedule.form.perTerm')}</option>
        </select>
      ))}
      {field('term.start', t('schedule.form.termStart'), (p) => (
        <input {...p} type="date" value={v.termStart} onChange={set('termStart')} />
      ))}
      {field('term.end', t('schedule.form.termEnd'), (p) => (
        <input {...p} type="date" value={v.termEnd} onChange={set('termEnd')} />
      ))}
      {editing && (
        <label className="rc-check">
          <input
            type="checkbox"
            checked={overrideMoved}
            onChange={(e) => setOverrideMoved(e.target.checked)}
          />
          <span>{t('schedule.form.overrideMoved')}</span>
        </label>
      )}
      <button type="submit" className="rc-button" disabled={saving}>
        {editing
          ? t(saving ? 'schedule.form.saving' : 'schedule.form.save')
          : t(saving ? 'schedule.form.creating' : 'schedule.form.create')}
      </button>
    </form>
  );
}

export function NewClass() {
  const { t } = useLang();
  const navigate = useNavigate();
  const [saving, setSaving] = useState(false);
  const [invalid, setInvalid] = useState<string[]>([]);
  const [failure, setFailure] = useState<string | null>(null);

  async function create(values: FormValues) {
    setSaving(true);
    setFailure(null);
    try {
      const created = await api<{ class: ClassView }>('/admin/classes', {
        method: 'POST',
        body: JSON.stringify(bodyFrom(values)),
      });
      navigate(`/admin/schedule/${created.class.classId}`);
    } catch (err) {
      if (err instanceof ApiError && err.body.fields) setInvalid(err.body.fields);
      else setFailure(errorKey(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="rc-card" data-testid="new-class">
      <Link to="/admin/schedule">{t('schedule.back')}</Link>
      <h2>{t('schedule.newClass')}</h2>
      <ClassForm
        initial={emptyForm}
        editing={false}
        saving={saving}
        invalid={invalid}
        onSubmit={(v) => void create(v)}
      />
      {failure && <p className="rc-error">{t(failure)}</p>}
    </section>
  );
}

// ---- One class: details and sessions -----------------------------------------------

export function ClassPage({ canEdit }: { canEdit: boolean }) {
  const { t, lang, locale } = useLang();
  const { classId = '' } = useParams();
  const [view, setView] = useState<{ class: ClassView; sessions: SessionView[] } | 'failed'>();
  const [saving, setSaving] = useState(false);
  const [invalid, setInvalid] = useState<string[]>([]);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const [formKey, setFormKey] = useState(0);

  const load = useCallback(async () => {
    try {
      setView(await api(`/admin/classes/${classId}`));
    } catch {
      setView('failed');
    }
  }, [classId]);
  useEffect(() => void load(), [load]);

  async function save(values: FormValues, overrideMoved: boolean) {
    setSaving(true);
    setMessage(null);
    setInvalid([]);
    try {
      const done = await api<{ sessions: { updated: number; added: number; cancelled: number } }>(
        `/admin/classes/${classId}`,
        { method: 'PATCH', body: JSON.stringify({ ...bodyFrom(values), overrideMoved }) },
      );
      setMessage({ text: t('schedule.saved', done.sessions), error: false });
      await load();
      setFormKey((k) => k + 1);
    } catch (err) {
      if (err instanceof ApiError && err.body.fields) setInvalid(err.body.fields);
      else if (err instanceof ApiError && err.body.error === 'over-capacity') {
        const full = (err.body as { sessions?: Array<{ slot: string; booked: number }> }).sessions;
        const tz = typeof view === 'object' ? view.class.timeZone : 'UTC';
        const sessions = (full ?? [])
          .map((s) => `${formatWhen(s.slot, tz, locale)} (${s.booked})`)
          .join(', ');
        setMessage({ text: t('schedule.errors.overCapacity', { sessions }), error: true });
      } else setMessage({ text: t(errorKey(err)), error: true });
    } finally {
      setSaving(false);
    }
  }

  if (view === undefined) return <p>{t('schedule.loading')}</p>;
  if (view === 'failed') return <p className="rc-error">{t('schedule.loadFailed')}</p>;
  const cls = view.class;
  const now = Date.now();

  return (
    <>
      <section className="rc-card" data-testid="class-page">
        <Link to="/admin/schedule">{t('schedule.back')}</Link>
        <h2>{className(cls, lang)}</h2>
        <p className="rc-muted">
          {weekdayName(cls.weekday, locale)} {cls.startTime} · {cls.venue} ·{' '}
          {t(cls.price.per === 'term' ? 'schedule.pricePerTerm' : 'schedule.pricePerSession', {
            price: formatMoney({ cents: cls.price.cents, currency: cls.price.currency }, locale),
          })}
        </p>
        {message && (
          <p className={message.error ? 'rc-error' : 'rc-success'} role="status">
            {message.text}
          </p>
        )}
        {!canEdit && <p className="rc-muted">{t('schedule.readOnly')}</p>}
      </section>

      <section className="rc-card" data-testid="sessions">
        <h2>{t('schedule.sessions.title')}</h2>
        <ul className="rc-list">
          {view.sessions.map((s) => (
            <SessionRow
              key={s.slot}
              session={s}
              cls={cls}
              canChange={canEdit && !s.cancelled && Date.parse(s.startsAt) > now}
              onChanged={load}
            />
          ))}
        </ul>
        {canEdit && <AddSession cls={cls} onAdded={load} />}
      </section>

      {canEdit && (
        // Folded away: at the court the coach mostly needs the sessions above.
        <details className="rc-card" open={invalid.length > 0}>
          <summary>{t('schedule.editTitle')}</summary>
          <ClassForm
            key={formKey}
            initial={formFrom(cls)}
            editing
            saving={saving}
            invalid={invalid}
            onSubmit={(v, o) => void save(v, o)}
          />
        </details>
      )}
    </>
  );
}

function SessionRow({
  session: s,
  cls,
  canChange,
  onChanged,
}: {
  session: SessionView;
  cls: ClassView;
  canChange: boolean;
  onChanged: () => Promise<void>;
}) {
  const { t, locale } = useLang();
  const [mode, setMode] = useState<'view' | 'move' | 'cancel'>('view');
  const [when, setWhen] = useState(() => localInputs(s.startsAt, cls.timeZone));
  const [error, setError] = useState<string | null>(null);
  const path = `/admin/classes/${cls.classId}/sessions/${encodeURIComponent(s.slot)}`;

  async function run(request: () => Promise<unknown>) {
    setError(null);
    try {
      await request();
      setMode('view');
      await onChanged();
    } catch (err) {
      setError(errorKey(err));
    }
  }

  return (
    <li data-testid="session" className={s.cancelled ? 'rc-cancelled' : undefined}>
      <span>{formatWhen(s.startsAt, cls.timeZone, locale)}</span>
      <span className="rc-muted">
        {s.venue} · {t('schedule.sessions.booked', { booked: s.booked, capacity: s.capacity })}
      </span>
      {!s.cancelled && (
        <Link to={`/admin/schedule/${cls.classId}/sessions/${encodeURIComponent(s.slot)}`}>
          {t('schedule.roster.open')}
        </Link>
      )}
      <span className="rc-badges">
        {s.cancelled && <span className="rc-badge">{t('schedule.sessions.cancelledBadge')}</span>}
        {s.movedByHand && <span className="rc-badge">{t('schedule.sessions.movedBadge')}</span>}
        {s.oneOff && <span className="rc-badge">{t('schedule.sessions.oneOffBadge')}</span>}
      </span>
      {canChange && mode === 'view' && (
        <span className="rc-actions">
          <button
            type="button"
            className="rc-button rc-button-secondary"
            onClick={() => setMode('move')}
          >
            {t('schedule.sessions.move')}
          </button>
          <button
            type="button"
            className="rc-button rc-button-secondary"
            onClick={() => setMode('cancel')}
          >
            {t('schedule.sessions.cancel')}
          </button>
        </span>
      )}
      {mode === 'move' && (
        <form
          className="rc-actions"
          onSubmit={(e) => {
            e.preventDefault();
            void run(() =>
              api(path, {
                method: 'PATCH',
                body: JSON.stringify({ date: when.date, startTime: when.time }),
              }),
            );
          }}
        >
          <label className="rc-field">
            <span>{t('schedule.sessions.date')}</span>
            <input
              type="date"
              value={when.date}
              onChange={(e) => setWhen({ ...when, date: e.target.value })}
            />
          </label>
          <label className="rc-field">
            <span>{t('schedule.sessions.time')}</span>
            <input
              type="time"
              value={when.time}
              onChange={(e) => setWhen({ ...when, time: e.target.value })}
            />
          </label>
          <button type="submit" className="rc-button">
            {t('schedule.sessions.moveSave')}
          </button>
          <button
            type="button"
            className="rc-button rc-button-secondary"
            onClick={() => setMode('view')}
          >
            {t('schedule.sessions.keep')}
          </button>
        </form>
      )}
      {mode === 'cancel' && (
        <span className="rc-actions">
          <button
            type="button"
            className="rc-button"
            onClick={() => void run(() => api(`${path}/cancel`, { method: 'POST' }))}
          >
            {t('schedule.sessions.confirmCancel', { count: s.booked })}
          </button>
          <button
            type="button"
            className="rc-button rc-button-secondary"
            onClick={() => setMode('view')}
          >
            {t('schedule.sessions.keep')}
          </button>
        </span>
      )}
      {error && <span className="rc-error">{t(error)}</span>}
    </li>
  );
}

function AddSession({ cls, onAdded }: { cls: ClassView; onAdded: () => Promise<void> }) {
  const { t } = useLang();
  const [date, setDate] = useState('');
  const [time, setTime] = useState(cls.startTime);
  const [error, setError] = useState<string | null>(null);

  async function add(e: FormEvent) {
    e.preventDefault();
    setError(null);
    try {
      await api(`/admin/classes/${cls.classId}/sessions`, {
        method: 'POST',
        body: JSON.stringify({ date, startTime: time }),
      });
      setDate('');
      await onAdded();
    } catch (err) {
      setError(
        err instanceof ApiError && err.body.fields ? 'schedule.errors.field' : errorKey(err),
      );
    }
  }

  return (
    <form onSubmit={add} className="rc-stack" data-testid="add-session">
      <h3>{t('schedule.sessions.addTitle')}</h3>
      <label className="rc-field">
        <span>{t('schedule.sessions.date')}</span>
        <input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
      </label>
      <label className="rc-field">
        <span>{t('schedule.sessions.time')}</span>
        <input type="time" value={time} onChange={(e) => setTime(e.target.value)} />
      </label>
      {error && <span className="rc-error">{t(error)}</span>}
      <button type="submit" className="rc-button">
        {t('schedule.sessions.add')}
      </button>
    </form>
  );
}
