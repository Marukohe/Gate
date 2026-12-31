import { SessionDirectoryRequired, SignedOutError } from './agents/backend.js';
import { SshError } from './ssh-error.js';

export function httpErrorBody(error: Error) {
  if (error instanceof SshError) return { error: error.message, errorCode: error.errorCode, ...error.platform };
  if (error instanceof SignedOutError) return { error: error.message, errorCode: error.errorCode };
  // JSON parser messages can quote request data, including credentials.
  if ('type' in error && error.type === 'entity.parse.failed') return { error: 'Invalid JSON request.' };
  return { error: error.message };
}

export class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'HttpError';
  }
}

export function httpStatus(error: unknown): number {
  if (error instanceof HttpError) return error.status;
  if (error instanceof SessionDirectoryRequired) return 409;
  return 400;
}
