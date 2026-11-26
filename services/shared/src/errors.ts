/** A business error with an HTTP status and a stable machine-readable code. */
export class AppError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
    /** Safe for the client to retry the same request. */
    public readonly retryable = false,
  ) {
    super(message);
    this.name = 'AppError';
  }
}
