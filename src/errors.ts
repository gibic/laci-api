import { SQLiteError } from "bun:sqlite";
import { DrizzleQueryError } from "drizzle-orm/errors";
import { HTTPException } from "hono/http-exception";

export const ErrorStatus = {
  validation_failed: 400,
  url_not_allowed: 400,
  unauthorized: 401,
  not_found: 404,
  email_taken: 409,
  bookmark_exists: 409,
  payload_too_large: 413,
  metadata_unavailable: 422,
  rate_limited: 429,
  internal_error: 500,
} as const;

export type ErrorCode = keyof typeof ErrorStatus;

export type ErrorBody = { error: string; code: ErrorCode; requestId: string };

type AppErrorOptions = ErrorOptions & { headers?: Record<string, string> };

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly status: (typeof ErrorStatus)[ErrorCode];
  readonly headers: Record<string, string> | undefined;

  constructor(code: ErrorCode, message?: string, options?: AppErrorOptions) {
    super(message, options);
    this.code = code;
    this.status = ErrorStatus[code];
    this.headers = options?.headers;
  }
}

function findSqliteError(err: unknown): SQLiteError | undefined {
  if (err instanceof SQLiteError) return err;
  if (err instanceof DrizzleQueryError && err.cause instanceof SQLiteError)
    return err.cause;
  return undefined;
}

export function safeMessage(err: unknown): string {
  const sqlite = findSqliteError(err);
  if (sqlite) return `${sqlite.code}: ${sqlite.message}`;
  if (err instanceof DrizzleQueryError) return "DrizzleQueryError";
  if (err instanceof Error) return `${err.name}: ${err.message}`;
  return "Non-Error value thrown";
}

export function toAppError(err: unknown): AppError {
  if (err instanceof AppError) return err;

  if (err instanceof HTTPException) {
    if (err.status === 401)
      return new AppError("unauthorized", "Unauthorized", { cause: err });
    if (err.status === 413)
      return new AppError("payload_too_large", "Payload too large", {
        cause: err,
      });
    if (err.status === 400)
      return new AppError("validation_failed", "Invalid request", {
        cause: err,
      });
  }

  const sqlite = findSqliteError(err);
  if (sqlite?.code === "SQLITE_CONSTRAINT_UNIQUE") {
    if (sqlite.message.includes("bookmarks.url")) {
      return new AppError("bookmark_exists", "Bookmark already saved", {
        cause: err,
      });
    }
    if (sqlite.message.includes("users.email")) {
      return new AppError("email_taken", "Email already registered", {
        cause: err,
      });
    }
  }
  // The only foreign key a request can break is user_id: every other write
  // checks its rows in the same synchronous transaction. So the user was
  // deleted (DELETE /auth/me) while this request waited on a fetch or a body.
  if (sqlite?.code === "SQLITE_CONSTRAINT_FOREIGNKEY") {
    return new AppError("unauthorized", "Unauthorized", { cause: err });
  }
  return new AppError("internal_error", "Internal server error", {
    cause: err,
  });
}
