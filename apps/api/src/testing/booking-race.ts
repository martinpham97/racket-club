import { randomUUID } from 'node:crypto';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { bookSeat } from '../data/bookings';
import { createEntities, sessionIdOf } from '../data/entities';

export interface RaceRound {
  kind: 'last-seat' | 'empty-session';
  capacity: number;
  racers: number;
  booked: number;
  full: number;
  /** The session's `booked` count and its roster, read back after the race. */
  counted: number | undefined;
  roster: number;
  /** Unexpected outcomes: thrown errors, or rejections other than 'full'. */
  errors: string[];
}

export interface RaceReport {
  /** The throwaway tenant the race wrote under (and deleted). */
  tenantId: string;
  rounds: RaceRound[];
  /** Cancellation reason codes DynamoDB returned, as the SDK saw them before bookSeat retried. */
  cancellations: Record<string, number>;
  ok: boolean;
}

/**
 * Races students for seats with `bookSeat` against a real table: rounds where 20 students go for
 * the last of 5 seats, and rounds where 20 rush an empty 5-seat session. A round passes when
 * exactly the free seats are booked, every other racer is told 'full', nothing throws, and the
 * session's count matches its roster. Uses its own tenant and deletes what it wrote.
 */
export async function runBookingRace(
  table: string,
  opts: { rounds?: number; racers?: number; capacity?: number; dynamo?: DynamoDBClient } = {},
): Promise<RaceReport> {
  const { rounds = 5, racers = 20, capacity = 5 } = opts;
  const cancellations: Record<string, number> = {};
  const dynamo = opts.dynamo ?? new DynamoDBClient({});
  // Sees every TransactWriteItems cancellation, including the TransactionConflicts that
  // bookSeat retries and which never reach its result.
  dynamo.middlewareStack.add(
    (next) => async (args) => {
      try {
        return await next(args);
      } catch (err) {
        const reasons = (err as { CancellationReasons?: Array<{ Code?: string }> })
          .CancellationReasons;
        for (const r of reasons ?? []) {
          const code = r.Code ?? 'None';
          cancellations[code] = (cancellations[code] ?? 0) + 1;
        }
        throw err;
      }
    },
    { step: 'initialize', name: 'countCancellations' },
  );
  const data = createEntities(
    DynamoDBDocumentClient.from(dynamo, { marshallOptions: { removeUndefinedValues: true } }),
    table,
  );
  const tenantId = `race-${randomUUID()}`;
  const startsAt = '2030-01-06T07:00:00.000Z';
  const createdAt = new Date().toISOString();
  const classIds: string[] = [];

  const book = (classId: string, userId: string) =>
    bookSeat(data, {
      tenantId,
      classId,
      slot: startsAt,
      startsAt,
      venue: 'Race court',
      userId,
      bookingId: randomUUID(),
      createdAt,
    });

  async function round(kind: RaceRound['kind']): Promise<RaceRound> {
    const classId = `race-${randomUUID()}`;
    classIds.push(classId);
    await data.entities.session
      .create({
        tenantId,
        classId,
        slot: startsAt,
        startsAt,
        endsAt: '2030-01-06T08:30:00.000Z',
        coachId: 'race',
        capacity,
      })
      .go();
    const errors: string[] = [];
    if (kind === 'last-seat') {
      for (let i = 0; i < capacity - 1; i++) {
        const r = await book(classId, `early-${i}`);
        if (r.kind !== 'booked') errors.push(`early booking ${i}: ${JSON.stringify(r)}`);
      }
    }
    const results = await Promise.allSettled(
      Array.from({ length: racers }, (_, i) => book(classId, `racer-${i}`)),
    );
    let booked = 0;
    let full = 0;
    for (const r of results) {
      if (r.status === 'rejected') errors.push(`threw: ${(r.reason as Error).message}`);
      else if (r.value.kind === 'booked') booked++;
      else if (r.value.reason === 'full') full++;
      else errors.push(`rejected: ${r.value.reason}`);
    }
    const session = await data.entities.session.get({ tenantId, classId, slot: startsAt }).go();
    const roster = await data.entities.booking.query
      .roster({ tenantId, sessionId: sessionIdOf(classId, startsAt) })
      .go({ pages: 'all' });
    return {
      kind,
      capacity,
      racers,
      booked,
      full,
      counted: session.data?.booked,
      roster: roster.data.length,
      errors,
    };
  }

  const results: RaceRound[] = [];
  try {
    for (let i = 0; i < rounds; i++) results.push(await round('last-seat'));
    for (let i = 0; i < rounds; i++) results.push(await round('empty-session'));
  } finally {
    for (const classId of classIds) {
      const sessionId = sessionIdOf(classId, startsAt);
      const roster = await data.entities.booking.query
        .roster({ tenantId, sessionId })
        .go({ pages: 'all' });
      for (const b of roster.data) await data.entities.booking.delete(b).go();
      await data.entities.session.delete({ tenantId, classId, slot: startsAt }).go();
    }
  }

  const ok = results.every((r) => {
    const seats = r.kind === 'last-seat' ? 1 : Math.min(r.capacity, r.racers);
    return (
      r.errors.length === 0 &&
      r.booked === seats &&
      r.full === r.racers - seats &&
      r.counted === r.capacity &&
      r.roster === r.capacity
    );
  });
  return { tenantId, rounds: results, cancellations, ok };
}
