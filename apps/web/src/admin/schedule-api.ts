/** A class as `/api/admin/classes` returns it. */
export interface ClassView {
  classId: string;
  name: { en: string; vi: string | null };
  level: 'beginner' | 'improver' | 'intermediate' | 'advanced' | null;
  venue: string;
  capacity: number;
  price: { cents: number; currency: string; per: 'session' | 'term' };
  weekday: number;
  startTime: string;
  durationMinutes: number;
  term: { start: string; end: string };
  timeZone: string;
}

export interface SessionView {
  slot: string;
  startsAt: string;
  endsAt: string;
  venue: string;
  capacity: number;
  booked: number;
  cancelled: boolean;
  oneOff: boolean;
  movedByHand: boolean;
}
