import { SessionDirectoryRequired } from './agents/backend.js';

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
