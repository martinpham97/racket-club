/**
 * Domain events published on the EventBridge bus (and the in-process bus locally).
 * Plugins subscribe to these through `hooks` in definePlugin().
 */
export interface CoreEventMap {
  'user.registered': { userId: string; locale: 'en' | 'vi' };
  'booking.created': { bookingId: string; sessionId: string; userId: string };
  'booking.cancelled': {
    bookingId: string;
    sessionId: string;
    userId: string;
    promotedUserId: string | null;
  };
  'booking.waitlisted': { sessionId: string; userId: string; position: number };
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
