import type { DatabaseSync } from 'node:sqlite';
import { CommerceError, type ErrorCode } from '@commerceworker/util';

// SQLite primary result codes (the low byte of an extended code).
const busy = 5,
  locked = 6,
  full = 13,
  tooBig = 18;

/**
 * Maps a thrown value to a CommerceError. CommerceErrors, including subclasses, pass through
 * unchanged. Writer-lock contention is `transient` and a full database or oversized value is
 * `capacity`, so the caller can retry. Any other failure is `internal`. The original error is
 * reduced to its code and retry class; SQLite messages never leave the adapter.
 */
export function sqliteFailure(error: unknown): CommerceError {
  if (error instanceof CommerceError) return error;
  return new CommerceError(sqliteCode(error), { cause: error });
}

function sqliteCode(error: unknown): ErrorCode {
  if (
    error === null ||
    typeof error !== 'object' ||
    !('errcode' in error) ||
    typeof error.errcode !== 'number'
  )
    return 'internal';
  switch (error.errcode & 255) {
    case busy:
    case locked:
      return 'transient';
    case full:
    case tooBig:
      return 'capacity';
    default:
      return 'internal';
  }
}

/** Runs synchronous database work and maps anything it throws with `sqliteFailure`. */
export function sqliteGuarded<T>(work: () => T): T {
  try {
    return work();
  } catch (error) {
    throw sqliteFailure(error);
  }
}

/**
 * Runs `work` inside `BEGIN IMMEDIATE`. The writer lock is taken before any read, so a competing
 * writer fails fast with `transient` instead of committing against stale data. Any failure rolls
 * the transaction back and is mapped with `sqliteFailure`.
 */
export function sqliteTransaction<T>(db: DatabaseSync, work: () => T): T {
  return sqliteGuarded(() => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const value = work();
      db.exec('COMMIT');
      return value;
    } catch (error) {
      try {
        if (db.isTransaction) db.exec('ROLLBACK');
      } catch {
        // The original failure is reported; SQLite rolls back on its own if ROLLBACK fails.
      }
      throw error;
    }
  });
}
