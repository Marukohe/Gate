import { describe, expect, it } from 'vitest';
import { SessionDirectoryRequired } from '../agents/backend.js';
import { HttpError, httpStatus } from '../http-error.js';

describe('HttpError and httpStatus', () => {
  it('maps HttpError, SessionDirectoryRequired, and generic errors to expected HTTP statuses', () => {
    expect(httpStatus(new HttpError(404, 'Missing'))).toBe(404);
    expect(httpStatus(new HttpError(502, 'Upstream unavailable'))).toBe(502);
    expect(httpStatus(new SessionDirectoryRequired('Need cwd'))).toBe(409);
    expect(httpStatus(new Error('Invalid input'))).toBe(400);
    expect(httpStatus('unexpected')).toBe(400);
  });
});
