import { describe, expect, it } from 'vitest';
import { clipboardFiles, FILE_LIMITS, formatFileSize, stageFiles } from '../image-attachments';

function makeFile(name: string, bytes: number, type = 'text/plain'): File {
  return new File([new Uint8Array(bytes)], name, { type });
}

describe('general file attachments', () => {
  it('formats byte, kilobyte and megabyte sizes cleanly', () => {
    expect(formatFileSize(512)).toBe('512 B');
    expect(formatFileSize(1024)).toBe('1 KB');
    expect(formatFileSize(1536)).toBe('2 KB');
    expect(formatFileSize(2.5 * 1024 * 1024)).toBe('2.5 MB');
  });

  it('stages valid files and enforces empty, count, per-file and total size limits', () => {
    const first = stageFiles([makeFile('notes.md', 120)], []);
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ name: 'notes.md', size: 120 });

    expect(() => stageFiles([makeFile('empty.txt', 0)], [])).toThrow('Empty file "empty.txt"');
    expect(() => stageFiles([makeFile('big.bin', FILE_LIMITS.fileBytes + 1)], [])).toThrow('10 MB');
    expect(() => stageFiles(Array.from({ length: FILE_LIMITS.count }, (_, i) => makeFile(`f${i}.txt`, 10)), first))
      .toThrow(`Attach up to ${FILE_LIMITS.count} files.`);

    const existing = [
      ...stageFiles([makeFile('a.bin', 8 * 1024 * 1024), makeFile('b.bin', 8 * 1024 * 1024)], []),
    ];
    expect(() => stageFiles([makeFile('c.bin', 5 * 1024 * 1024)], existing)).toThrow('20 MB');
  });

  it('extracts clipboard files without duplicating items and files lists', () => {
    const image = makeFile('shot.png', 16, 'image/png');
    const doc = makeFile('spec.pdf', 32, 'application/pdf');
    const fromBoth = clipboardFiles({
      items: [{ kind: 'file', getAsFile: () => image }, { kind: 'string', getAsFile: () => null }],
      files: [image, doc],
    } as unknown as DataTransfer);
    expect(fromBoth).toEqual([image]);

    const fromFilesOnly = clipboardFiles({
      items: [],
      files: [doc],
    } as unknown as DataTransfer);
    expect(fromFilesOnly).toEqual([doc]);
  });
});
