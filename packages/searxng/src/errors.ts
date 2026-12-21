/** Wraps an unknown thrown value in an Error. */
export function asError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

/** Returns the message from an unknown thrown value. */
export function errMessage(err: unknown): string {
  return asError(err).message;
}
