import { formatLocalDate } from './schedule';
import { toLocal } from './time';

/**
 * Spreadsheet export. Excel opens it directly: UTF-8 with a byte order mark (so Vietnamese
 * names survive), CRLF line ends, and money as plain decimal dollars ("25.00", "-5.00") that
 * Excel reads as numbers, never floats on the way.
 */

/** Integer cents as dollars and cents, e.g. 2350 gives "23.50" and -500 gives "-5.00". */
export function centsToDecimal(cents: number): string {
  if (!Number.isInteger(cents)) throw new Error(`Not whole cents: ${cents}`);
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

/** A number cell is written as is; text is quoted when it must be, and kept from being a formula. */
export type CsvCell = string | number | { decimal: string };

const text = (value: string) => {
  // A cell starting like a formula would run as one when opened (CSV injection): make it text.
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

const cell = (c: CsvCell) => {
  if (typeof c === 'number') return String(c);
  if (typeof c === 'string') return text(c);
  return c.decimal;
};

export function toCsv(rows: CsvCell[][]): string {
  return `\uFEFF${rows.map((r) => r.map(cell).join(',')).join('\r\n')}\r\n`;
}

/** One invoice as the export lists it, with its student. */
export interface InvoiceExportRow {
  reference: string;
  studentName: string;
  studentEmail: string;
  createdAt: string;
  dueAt: string;
  status: string;
  totalCents: number;
  paidCents: number;
  currency: string;
}

/** `YYYY-MM-DD HH:MM` in the coach's timezone: Excel reads it as a date and time. */
const localStamp = (iso: string, timeZone: string) => {
  const d = toLocal(new Date(iso), timeZone);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${formatLocalDate(d)} ${pad(d.hour)}:${pad(d.minute)}`;
};

/** The invoices export: one row each, money in dollars, what is owed worked out. */
export function invoicesCsv(rows: InvoiceExportRow[], timeZone: string): string {
  return toCsv([
    [
      'Reference',
      'Student',
      'Email',
      'Issued',
      'Due',
      'Status',
      'Total',
      'Paid',
      'Owing',
      'Currency',
    ],
    ...rows.map((r) => [
      r.reference,
      r.studentName,
      r.studentEmail,
      localStamp(r.createdAt, timeZone),
      localStamp(r.dueAt, timeZone),
      r.status,
      { decimal: centsToDecimal(r.totalCents) },
      { decimal: centsToDecimal(r.paidCents) },
      {
        decimal: centsToDecimal(r.status === 'void' ? 0 : Math.max(0, r.totalCents - r.paidCents)),
      },
      r.currency,
    ]),
  ]);
}
