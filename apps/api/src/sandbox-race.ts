/**
 * `pnpm sandbox race`: races bookings for the last seat on the sandbox's real DynamoDB table
 * (see testing/booking-race.ts). The emulator can't show TransactionConflict under contention;
 * this does. Run through `pnpm sandbox race`, which finds the table in your sandbox stack.
 */
import { runBookingRace } from './testing/booking-race';

const table = process.argv[2];
if (!table) {
  console.error('usage: tsx src/sandbox-race.ts <table name>');
  process.exit(2);
}
if (process.env.AWS_ENDPOINT_URL) {
  console.error('AWS_ENDPOINT_URL is set: this race is for real DynamoDB in the sandbox.');
  process.exit(2);
}

const report = await runBookingRace(table);
for (const r of report.rounds) {
  console.log(
    `${r.kind.padEnd(13)} capacity ${r.capacity}, ${r.racers} racers: ${r.booked} booked, ` +
      `${r.full} full; count ${r.counted}, roster ${r.roster}` +
      (r.errors.length ? `; errors: ${r.errors.join(' | ')}` : ''),
  );
}
console.log(`Transaction cancellations seen by the SDK: ${JSON.stringify(report.cancellations)}`);
console.log(report.ok ? 'PASS' : 'FAIL');
process.exit(report.ok ? 0 : 1);
