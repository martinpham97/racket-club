import { toLocal } from '@racket-club/core';
import { useTranslation } from 'react-i18next';

/** The language the reader chose, and the Intl locale for dates and money in it. */
export function useLang() {
  const { t, i18n } = useTranslation();
  const lang: 'en' | 'vi' = i18n.language === 'vi' ? 'vi' : 'en';
  return { t, lang, locale: lang === 'vi' ? 'vi-VN' : 'en-AU' };
}

/** What the coach typed for a class, in the reader's language when there is one. */
export const className = (c: { name: { en: string; vi: string | null } }, lang: 'en' | 'vi') =>
  lang === 'vi' && c.name.vi ? c.name.vi : c.name.en;

/** The weekday's name in the reader's language; 0 is Sunday. 1 Jan 2023 was a Sunday. */
export const weekdayName = (weekday: number, locale: string) =>
  new Intl.DateTimeFormat(locale, { weekday: 'long', timeZone: 'UTC' }).format(
    new Date(Date.UTC(2023, 0, 1 + weekday)),
  );

/** A local `YYYY-MM-DD` as the reader writes dates. */
export const formatDate = (date: string, locale: string) =>
  new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone: 'UTC' }).format(
    new Date(`${date}T00:00:00Z`),
  );

/** When a session happens, in the class's timezone (where the coach coaches). */
export const formatWhen = (iso: string, timeZone: string, locale: string) =>
  new Intl.DateTimeFormat(locale, {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: 'numeric',
    minute: '2-digit',
    timeZone,
  }).format(new Date(iso));

/** A session's start as the date and time inputs want it, in the class's timezone. */
export function localInputs(iso: string, timeZone: string) {
  const l = toLocal(new Date(iso), timeZone);
  const two = (n: number) => String(n).padStart(2, '0');
  return {
    date: `${l.year}-${two(l.month)}-${two(l.day)}`,
    time: `${two(l.hour)}:${two(l.minute)}`,
  };
}
