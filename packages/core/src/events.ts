/**
 * Domain events published on the EventBridge bus (and the in-process bus locally).
 * Plugins subscribe to these through `hooks` in definePlugin().
 */
export interface CoreEventMap {
  'user.registered': { userId: string; locale: 'en' | 'vi' };
  /** Every new booking, including a seat given from the waitlist (then booking.promoted too). */
  'booking.created': { bookingId: string; sessionId: string; userId: string };
  'booking.cancelled': { bookingId: string; sessionId: string; userId: string };
  /** The student joined a full session's waitlist. */
  'booking.waitlisted': { sessionId: string; userId: string };
  /** A waiting student got a seat when one freed up or the coach added seats. */
  'booking.promoted': { bookingId: string; sessionId: string; userId: string };
  'session.attended': { sessionId: string; userId: string };
  /** One per booked student, so each can be told. */
  'session.cancelled': { sessionId: string; bookingId: string; userId: string };
  /** One per booked student; times are UTC ISO strings. */
  'session.moved': {
    sessionId: string;
    bookingId: string;
    userId: string;
    from: string;
    to: string;
  };
  /** One per booked student, when the session's venue changes. */
  'session.venue_changed': {
    sessionId: string;
    bookingId: string;
    userId: string;
    from: string;
    to: string;
  };
  'invoice.created': { invoiceId: string; userId: string; totalCents: number };
  'payment.marked_paid': {
    invoiceId: string;
    userId: string;
    amountCents: number;
    onTime: boolean;
  };
}

export type CoreEventName = keyof CoreEventMap;

export interface DomainEvent<N extends string = string, P = unknown> {
  /** Unique id; handlers use it for idempotency (an event retried never pays twice). */
  id: string;
  name: N;
  tenantId: string;
  occurredAt: string;
  payload: P;
}
