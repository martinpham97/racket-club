import { describe, expect, it } from 'vitest';
import {
  applyBookingRules,
  awaitsApproval,
  type BookingRules,
  checkBooking,
  checkCancel,
  defaultBookingRules,
  parseBookingRules,
  spotsLeft,
} from './booking';

const startsAt = '2026-12-07T07:00:00.000Z';
const at = (iso: string) => new Date(iso);

describe('checkBooking', () => {
  it('is open until the start, or until bookings close', () => {
    const session = { startsAt, cancelled: false };
    expect(checkBooking(session, at('2026-12-07T06:59:00.000Z'), defaultBookingRules)).toEqual({
      kind: 'open',
    });
    expect(checkBooking(session, at(startsAt), defaultBookingRules)).toEqual({
      kind: 'rejected',
      reason: 'closed',
    });
    const closes30 = { ...defaultBookingRules, bookingClosesMinutesBefore: 30 };
    expect(checkBooking(session, at('2026-12-07T06:31:00.000Z'), closes30).kind).toBe('rejected');
    expect(checkBooking(session, at('2026-12-07T06:29:00.000Z'), closes30).kind).toBe('open');
  });

  it('refuses a cancelled session', () => {
    expect(
      checkBooking(
        { startsAt, cancelled: true },
        at('2026-12-01T00:00:00.000Z'),
        defaultBookingRules,
      ),
    ).toEqual({ kind: 'rejected', reason: 'cancelled' });
  });
});

describe('checkCancel', () => {
  it('allows cancelling up to the cut-off and refuses after it', () => {
    // Default cut-off: 24 hours before 07:00Z on 7 December.
    expect(checkCancel({ startsAt }, at('2026-12-06T06:59:00.000Z'), defaultBookingRules)).toEqual({
      kind: 'allowed',
    });
    expect(checkCancel({ startsAt }, at('2026-12-06T07:00:00.000Z'), defaultBookingRules)).toEqual({
      kind: 'rejected',
      reason: 'past-cutoff',
    });
    const noCutoff = { ...defaultBookingRules, cancelCutoffHours: 0 };
    expect(checkCancel({ startsAt }, at('2026-12-07T06:59:00.000Z'), noCutoff).kind).toBe(
      'allowed',
    );
  });
});

describe('approval', () => {
  const since = '2026-12-01T00:00:00.000Z';
  const rules: BookingRules = { ...defaultBookingRules, approveStudentsSince: since };

  it('holds back students who joined after approval was turned on, until approved', () => {
    expect(awaitsApproval({ createdAt: '2026-12-02T00:00:00.000Z', approvedAt: null }, rules)).toBe(
      true,
    );
    expect(
      awaitsApproval({ createdAt: '2026-12-02T00:00:00.000Z', approvedAt: since }, rules),
    ).toBe(false);
  });

  it("doesn't hold back students who joined before, or anyone when it is off", () => {
    expect(awaitsApproval({ createdAt: '2026-11-30T00:00:00.000Z', approvedAt: null }, rules)).toBe(
      false,
    );
    expect(
      awaitsApproval(
        { createdAt: '2026-12-02T00:00:00.000Z', approvedAt: null },
        defaultBookingRules,
      ),
    ).toBe(false);
    // Joined at the very moment approval was turned on: not after it.
    expect(awaitsApproval({ createdAt: since, approvedAt: null }, rules)).toBe(false);
  });

  it('keeps the first date approval was turned on, and clears it when turned off', () => {
    const form = { cancelCutoffHours: 12, bookingClosesMinutesBefore: 0, approveNewStudents: true };
    const now = at('2026-12-05T00:00:00.000Z');
    expect(applyBookingRules(defaultBookingRules, form, now).approveStudentsSince).toBe(
      now.toISOString(),
    );
    expect(applyBookingRules(rules, form, now)).toEqual({
      cancelCutoffHours: 12,
      bookingClosesMinutesBefore: 0,
      approveStudentsSince: since,
    });
    expect(
      applyBookingRules(rules, { ...form, approveNewStudents: false }, now).approveStudentsSince,
    ).toBeNull();
  });
});

describe('parseBookingRules', () => {
  it('accepts whole numbers in range and a yes/no for approval', () => {
    const form = {
      cancelCutoffHours: 24,
      bookingClosesMinutesBefore: 60,
      approveNewStudents: false,
    };
    expect(parseBookingRules(form)).toEqual({ kind: 'valid', value: form });
  });

  it('names every field that is wrong', () => {
    expect(parseBookingRules({ cancelCutoffHours: -1, bookingClosesMinutesBefore: 1.5 })).toEqual({
      kind: 'invalid',
      fields: ['cancelCutoffHours', 'bookingClosesMinutesBefore', 'approveNewStudents'],
    });
  });
});

describe('spotsLeft', () => {
  it('never goes below zero', () => {
    expect(spotsLeft({ capacity: 12, booked: 5 })).toBe(7);
    expect(spotsLeft({ capacity: 12, booked: 12 })).toBe(0);
  });
});
