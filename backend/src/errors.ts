export class AppError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message?: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message ?? code);
  }
}

export const notFound = (what = 'resource') => new AppError(404, 'NOT_FOUND', `${what} not found`);
export const forbidden = (code = 'FORBIDDEN', msg?: string) => new AppError(403, code, msg);
export const badRequest = (msg: string, details?: Record<string, unknown>) => new AppError(400, 'BAD_REQUEST', msg, details);
export const unavailable = (code: string, msg: string, retryAfterSec = 30) =>
  new AppError(503, code, msg, { retryAfterSec, retryable: true });

/** Translate the SQL functions' RAISE codes into stable API errors. */
export function mapPgError(e: any): AppError | null {
  if (!e || typeof e !== 'object' || typeof e.code !== 'string') return null;
  const detail: string | undefined = e.detail;
  switch (e.code) {
    case 'P0001':
      switch (detail) {
        case 'ENTITLEMENT_REQUIRED': return new AppError(402, 'ENTITLEMENT_REQUIRED', 'This feature needs a higher plan');
        case 'LIKE_LIMIT_REACHED':   return new AppError(429, 'LIKE_LIMIT_REACHED', 'Daily like limit reached');
        case 'SUPER_LIKE_BALANCE':   return new AppError(402, 'SUPER_LIKE_BALANCE', 'No Super Likes left');
        case 'BOOST_BALANCE':        return new AppError(402, 'BOOST_BALANCE', 'No boosts left');
        case 'BOOST_ACTIVE':         return new AppError(409, 'BOOST_ACTIVE', 'A boost is already active');
        case 'ALREADY_SWIPED':       return new AppError(409, 'ALREADY_SWIPED', 'Already swiped on this profile');
        case 'EDIT_WINDOW_ELAPSED':  return new AppError(409, 'EDIT_WINDOW_ELAPSED', 'Message can no longer be edited');
        default: return new AppError(409, 'CONFLICT', e.message);
      }
    case 'P0002': return new AppError(404, 'NOT_FOUND', 'Not found');
    case '42501': return new AppError(403, 'FORBIDDEN', 'Not permitted');
    case '22023': return new AppError(400, 'BAD_REQUEST', e.message);
    case '23505': return new AppError(409, 'DUPLICATE', 'Already exists');
    case '23514': return new AppError(400, 'VALIDATION_FAILED', 'A value is not allowed');       // CHECK constraint
    case '23503': return new AppError(409, 'CONFLICT', 'Related record is missing');            // FOREIGN KEY
    default: return null;
  }
}
