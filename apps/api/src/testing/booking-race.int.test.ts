import { ScanCommand } from '@aws-sdk/lib-dynamodb';
import { describe, expect, it } from 'vitest';
import { createDb } from '../data/client';
import { localNames } from '../local-aws';
import { runBookingRace } from './booking-race';

describe('runBookingRace (the sandbox race, here on the emulator)', () => {
  it('passes, and cleans up after itself', async () => {
    const report = await runBookingRace(localNames.table, { rounds: 1 });
    expect(report.rounds.map((r) => [r.kind, r.booked, r.full, r.counted, r.roster])).toEqual([
      ['last-seat', 1, 19, 5, 5],
      ['empty-session', 5, 15, 5, 5],
    ]);
    expect(report.ok).toBe(true);

    const { client } = createDb(localNames.table);
    const left = await client.send(new ScanCommand({ TableName: localNames.table }));
    expect((left.Items ?? []).filter((i) => JSON.stringify(i).includes(report.tenantId))).toEqual(
      [],
    );
  });
});
