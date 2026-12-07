// DynamoDB store for the publish ledger. No AWS SDK here: the caller injects a client with two methods.
//   client.get(key) -> item | null | undefined   (key = { PK, SK }; must be a strongly consistent read)
//   client.put(item, condition) -> true when written, false when the condition failed (conflict)
//     condition is { notExists: true } for a new item, or { version, owner } for an update.
//     Any other failure must reject. A rejected put is never treated as a success.
// Item: { PK: 'USER#<sub>', SK: 'PUB#<identity>', owner: 'remote', version: number, state: string }
// Single source of truth: owner 'remote' is required to read or write. Moving a ledger from local is out of scope.
const MAX_ATTEMPTS = 3;

export function createDynamoLedgerStore({ client, sub }) {
  if (typeof sub !== 'string' || sub.trim() === '' || sub !== sub.trim()) throw Error('Expected a non-empty sub');
  const keyOf = identity => ({ PK: 'USER#' + sub, SK: 'PUB#' + identity });
  return {
    // fn(currentState | null) -> { state, result }. Optimistic concurrency: retried on conflict, up to 3 attempts.
    // fn is re-run on each attempt, so any ticket it issues is fresh for that attempt.
    async update(identity, fn) {
      const key = keyOf(identity);
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
        const item = (await client.get(key)) ?? null;
        if (item !== null && item.owner !== 'remote') throw Error('Ledger is not owned by remote');
        const { state, result } = fn(item === null ? null : item.state);
        if (item !== null && state === item.state) return result; // read-only: nothing to save
        const next = { ...key, owner: 'remote', version: item === null ? 1 : item.version + 1, state };
        const condition = item === null ? { notExists: true } : { version: item.version, owner: 'remote' };
        if (await client.put(next, condition)) return result;
      }
      throw Error('Ledger update lost the write race 3 times; nothing was saved. Retry the command.');
    },
  };
}
