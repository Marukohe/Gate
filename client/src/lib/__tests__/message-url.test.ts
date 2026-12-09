import { describe, expect, it } from 'vitest';
import { messageUrl } from '../message-url';

describe('messageUrl', () => {
  const endpoint = '/api/servers/s1/sessions/t1/file';

  it('rewrites relative, absolute, file://, and sandbox:/ links with line anchors', () => {
    const rel = new URL(messageUrl('src/app.ts:42:5', endpoint, '/repo'), 'http://gate');
    expect(rel.pathname).toBe(endpoint);
    expect(rel.searchParams.get('path')).toBe('/repo/src/app.ts');
    expect(rel.hash).toBe('#L42');

    const range = new URL(messageUrl('./docs/a%20b.md#L10-L20', endpoint, '/repo'), 'http://gate');
    expect(range.searchParams.get('path')).toBe('/repo/./docs/a b.md');
    expect(range.hash).toBe('#L10');

    const local = new URL(messageUrl('file:///tmp/chart.png', endpoint), 'http://gate');
    expect(local.searchParams.get('path')).toBe('/tmp/chart.png');

    const sandbox = new URL(messageUrl('sandbox:/mnt/out.png', endpoint), 'http://gate');
    expect(sandbox.searchParams.get('path')).toBe('/mnt/out.png');
  });

  it('preserves safe web/data links and rejects dangerous schemes or remote file hosts', () => {
    expect(messageUrl('https://example.com/a', endpoint)).toBe('https://example.com/a');
    expect(messageUrl('#section-1', endpoint)).toBe('#section-1');
    expect(messageUrl('data:image/png;base64,QUJD', endpoint)).toBe('data:image/png;base64,QUJD');
    expect(messageUrl('javascript:alert(1)', endpoint)).toBe('');
    expect(messageUrl('data:text/html,<script>alert(1)</script>', endpoint)).toBe('');
    expect(messageUrl('file://evil.example/etc/passwd', endpoint)).toBe('');
    expect(messageUrl('/repo/bad\0name', endpoint)).toBe('');
  });
});
