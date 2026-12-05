import type { StoreWrite } from './types';

/** Most writes one `PluginStore.transact` call takes (DynamoDB's limit). */
export const MAX_TRANSACT_WRITES = 100;

/** The limits DynamoDB puts on a transaction, checked up front so every store fails alike. */
export function checkWrites(writes: StoreWrite[]): void {
  if (writes.length === 0 || writes.length > MAX_TRANSACT_WRITES) {
    throw new Error(`A transaction takes 1 to ${MAX_TRANSACT_WRITES} writes`);
  }
  const keys = new Set<string>();
  for (const w of writes) {
    if (!w.key) throw new Error('Plugin store keys must not be empty');
    if (keys.has(w.key)) throw new Error(`"${w.key}" appears twice in one transaction`);
    keys.add(w.key);
  }
}
