// Errors that carry an HTTP status. The error handler in http/app.ts turns them into { error: "<sentence>" }.

export class HttpError extends Error {
  readonly status: number;
  /** Extra fields sent alongside `error`, e.g. the result of a failed connection test. */
  readonly extra: Record<string, unknown>;

  constructor(status: number, message: string, extra: Record<string, unknown> = {}) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.extra = extra;
  }
}

/** A lookup by id that found nothing (or found someone else's row): 404 naming what was looked for. */
export function notFound(what: string, id: string): HttpError {
  return new HttpError(404, `There is no ${what} with id ${id}.`);
}
