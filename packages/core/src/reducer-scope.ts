/**
 * Module-private reducer-execution flag. What runs in reducer scope (signal reducers, rows of outcomes, a keyed set's
 * key function and handlers' argument builders) runs synchronously, so a boolean save/restore around those calls
 * cannot leak (a reducer cannot `await`).
 */
let inReducer = false;

export const isInReducer = (): boolean => inReducer;

export function runInReducer<T>(fn: () => T): T {
  const prev = inReducer; // save/restore, not bare true/false
  inReducer = true;
  try {
    return fn();
  } finally {
    inReducer = prev;
  }
}
