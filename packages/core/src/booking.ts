import { HOUR_MS } from './clock';

/**
 * The coach's booking rules (Settings > Booking rules). Capacity is not decided here: DynamoDB
 * enforces it inside the booking transaction (condition `booked < capacity`). These checks decide
 * whether a student may try at all.
 */
export interface BookingRules {
  /** Students may cancel up to this many hours before the session starts. */
  cancelCutoffHours: number;
  /** Bookings close this many minutes before the start. */
  bookingClosesMinutesBefore: number;
  /**
   * When the coach turned on "approve new students" (UTC ISO), or null when it is off. Students
   * who joined after it need the coach's approval before they can book; earlier ones don't.
   */
  approveStudentsSince: string | null;
}

export const defaultBookingRules: BookingRules = {
  cancelCutoffHours: 24,
  bookingClosesMinutesBefore: 0,
  approveStudentsSince: null,
};

/** What the coach sends from the settings form. */
export interface BookingRulesForm {
  cancelCutoffHours: number;
  bookingClosesMinutesBefore: number;
  approveNewStudents: boolean;
}

export type BookingRulesResult =
  | { kind: 'valid'; value: BookingRulesForm }
  | { kind: 'invalid'; fields: string[] };

const wholeIn = (v: unknown, min: number, max: number) =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;

export function parseBookingRules(input: unknown): BookingRulesResult {
  const i = (input ?? {}) as Record<string, unknown>;
  const fields: string[] = [];
  if (!wholeIn(i.cancelCutoffHours, 0, 168)) fields.push('cancelCutoffHours');
  if (!wholeIn(i.bookingClosesMinutesBefore, 0, 1440)) fields.push('bookingClosesMinutesBefore');
  if (typeof i.approveNewStudents !== 'boolean') fields.push('approveNewStudents');
  if (fields.length) return { kind: 'invalid', fields };
  return { kind: 'valid', value: i as unknown as BookingRulesForm };
}

/** The rules to save from the form; turning approval on keeps its first date. */
export function applyBookingRules(
  current: BookingRules,
  form: BookingRulesForm,
  now: Date,
): BookingRules {
  return {
    cancelCutoffHours: form.cancelCutoffHours,
    bookingClosesMinutesBefore: form.bookingClosesMinutesBefore,
    approveStudentsSince: form.approveNewStudents
      ? (current.approveStudentsSince ?? now.toISOString())
      : null,
  };
}

/** Whether this student must wait for the coach's approval before booking. */
export function awaitsApproval(
  student: { createdAt: string; approvedAt: string | null },
  rules: BookingRules,
): boolean {
  return (
    rules.approveStudentsSince !== null &&
    student.approvedAt === null &&
    student.createdAt > rules.approveStudentsSince
  );
}

export type BookingCheck = { kind: 'open' } | { kind: 'rejected'; reason: 'closed' | 'cancelled' };

/** Whether a session can still be booked: not cancelled, and before bookings close. */
export function checkBooking(
  session: { startsAt: string; cancelled: boolean },
  now: Date,
  rules: BookingRules,
): BookingCheck {
  if (session.cancelled) return { kind: 'rejected', reason: 'cancelled' };
  const closesAt = Date.parse(session.startsAt) - rules.bookingClosesMinutesBefore * 60_000;
  return now.getTime() < closesAt ? { kind: 'open' } : { kind: 'rejected', reason: 'closed' };
}

export type CancelCheck = { kind: 'allowed' } | { kind: 'rejected'; reason: 'past-cutoff' };

/** Whether a student may still cancel: up to `cancelCutoffHours` before the start. */
export function checkCancel(
  session: { startsAt: string },
  now: Date,
  rules: BookingRules,
): CancelCheck {
  const cutoff = Date.parse(session.startsAt) - rules.cancelCutoffHours * HOUR_MS;
  return now.getTime() < cutoff ? { kind: 'allowed' } : { kind: 'rejected', reason: 'past-cutoff' };
}

export function spotsLeft(session: { capacity: number; booked: number }): number {
  return Math.max(0, session.capacity - session.booked);
}
