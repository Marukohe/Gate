import { randomBytes } from 'node:crypto';
import { posix } from 'node:path';
import type { Response } from 'express';
import type { Client, FileEntryWithStats, SFTPWrapper, Stats } from 'ssh2';
import type { DirectoryListing, FilePreview, FolderListing } from './types.js';
import { renderFileSource } from './file-source.js';

export const MAX_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_UPLOAD_BYTES = MAX_FILE_BYTES;

// Each operation closes only its own SFTP channel, never the shared SSH/tool connection.
function withSftp<T>(ssh: Client, operation: (sftp: SFTPWrapper) => Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    let channel: SFTPWrapper | undefined;
    let settled = false;
    const finish = (error?: Error, data?: T) => {
      if (settled) return;
      settled = true; clearTimeout(timer); ssh.off('close', lost); channel?.end();
      if (error) reject(error); else resolve(data!);
    };
    const lost = () => finish(new Error('SSH connection closed'));
    const timer = setTimeout(() => finish(new Error('File access timed out')), 20_000);
    ssh.once('close', lost);
    ssh.sftp((error, sftp) => {
      if (error) return finish(error);
      if (settled) { sftp.end(); return; }
      channel = sftp;
      sftp.on('error', finish);
      sftp.on('close', () => finish(new Error('File connection closed')));
      void operation(sftp).then((data) => finish(undefined, data), finish);
    });
  });
}

export function remoteFileStamp(ssh: Client, path: string): Promise<string | null> {
  return withSftp(ssh, (sftp) => new Promise((resolve, reject) => {
    sftp.stat(path, (error, stat) => {
      if (error && (error as Error & { code?: number }).code === 2) resolve(null);
      else if (error) reject(error);
      else resolve(`${stat.mtime}:${stat.size}`);
    });
  }));
}

export function readRemoteFile(ssh: Client, path: string, maxBytes = MAX_FILE_BYTES): Promise<Buffer> {
  const sizeError = () => new Error(maxBytes === MAX_FILE_BYTES
    ? 'Files larger than 10 MB cannot be opened in Gate' : 'File exceeds the requested size limit');
  return withSftp(ssh, (sftp) => new Promise((resolve, reject) => {
    sftp.stat(path, (error, stat) => {
      if (error) return reject(new Error(`Cannot read file: ${error.message}`));
      if (!stat.isFile()) return reject(new Error('This path is not a regular file'));
      if (stat.size > maxBytes) return reject(sizeError());
      const chunks: Buffer[] = [];
      let size = 0;
      const stream = sftp.createReadStream(path);
      stream.on('error', reject);
      stream.on('data', (data: Buffer) => {
        size += data.length;
        if (size > maxBytes) { stream.destroy(); reject(sizeError()); }
        else chunks.push(data);
      });
      stream.on('end', () => resolve(Buffer.concat(chunks)));
    });
  }));
}

export function sanitizeUploadFilename(value: unknown): string {
  if (typeof value !== 'string') throw new Error('Invalid file name.');
  const base = value.replace(/\\/g, '/').split('/').pop() ?? '';
  const cleaned = base
    .replace(/\p{Cc}/gu, '')
    .replace(/^\.+/, '')
    .replace(/[^A-Za-z0-9._\-\u00a0-\uffff ]+/g, '_')
    .trim()
    .replace(/\s+/g, ' ');
  if (!cleaned) return 'file';
  if (cleaned.length <= 120) return cleaned;
  const dot = cleaned.lastIndexOf('.');
  if (dot > 0 && cleaned.length - dot <= 16) {
    const ext = cleaned.slice(dot);
    return cleaned.slice(0, 120 - ext.length) + ext;
  }
  return cleaned.slice(0, 120);
}

function ensureRemoteDir(sftp: SFTPWrapper, dir: string): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.stat(dir, (statErr, stat) => {
      if (!statErr) {
        if (stat.isDirectory()) resolve();
        else reject(new Error(`Upload path is not a directory: ${dir}`));
        return;
      }
      sftp.mkdir(dir, { mode: 0o700 }, (mkdirErr) => {
        if (!mkdirErr) { resolve(); return; }
        sftp.stat(dir, (retryErr, retryStat) => {
          if (!retryErr && retryStat.isDirectory()) resolve();
          else reject(mkdirErr);
        });
      });
    });
  });
}

export function writeRemoteUpload(ssh: Client, rawName: string, data: Buffer): Promise<{ path: string; name: string; size: number }> {
  if (!data.length) return Promise.reject(new Error('Empty files cannot be uploaded.'));
  if (data.length > MAX_UPLOAD_BYTES) return Promise.reject(new Error('Each file must be 10 MB or smaller.'));
  const name = sanitizeUploadFilename(rawName);
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const storedName = `${stamp}-${randomBytes(3).toString('hex')}-${name}`;
  return withSftp(ssh, async (sftp) => {
    const home = await new Promise<string>((resolve, reject) =>
      sftp.realpath('.', (error, resolved) => error ? reject(error) : resolve(resolved)));
    const gateDir = posix.join(home, '.gate');
    const uploadsDir = posix.join(gateDir, 'uploads');
    await ensureRemoteDir(sftp, gateDir);
    await ensureRemoteDir(sftp, uploadsDir);
    const targetPath = posix.join(uploadsDir, storedName);
    await new Promise<void>((resolve, reject) => {
      sftp.writeFile(targetPath, data, { mode: 0o600, flag: 'wx' }, (error) => error ? reject(error) : resolve());
    });
    return { path: targetPath, name, size: data.length };
  });
}

const MAX_DIRECTORY_ENTRIES = 1000;
export function listRemoteDirectory(ssh: Client, path: string): Promise<Pick<DirectoryListing, 'entries' | 'truncated'>> {
  return withSftp(ssh, (sftp) => readDirectory(sftp, path));
}

export function sanitizeFolderName(raw: unknown): string {
  if (typeof raw !== 'string') throw new Error('Folder name is required.');
  const name = raw.trim();
  if (!name || name.length > 255) throw new Error('Enter a valid folder name.');
  if (name === '.' || name === '..' || /[/\\\0\r\n]/.test(name)) {
    throw new Error('Folder name cannot contain slashes or special path characters.');
  }
  return name;
}

export async function createRemoteFolder(ssh: Client, parent: string, rawName: string): Promise<{ path: string; name: string }> {
  const name = sanitizeFolderName(rawName);
  return withSftp(ssh, async (sftp) => {
    const resolvedParent = await new Promise<string>((resolve, reject) =>
      sftp.realpath(parent, (error, resolved) => error ? reject(error) : resolve(resolved)));
    const parentStat = await new Promise<Stats>((resolve, reject) =>
      sftp.stat(resolvedParent, (error, stats) => error ? reject(error) : resolve(stats)));
    if (!parentStat.isDirectory()) throw new Error('Parent path is not a directory.');
    const target = posix.join(resolvedParent, name);
    const exists = await new Promise<boolean>((resolve) =>
      sftp.stat(target, (error) => resolve(!error)));
    if (exists) throw new Error('A file or folder with that name already exists.');
    await new Promise<void>((resolve, reject) =>
      sftp.mkdir(target, { mode: 0o755 }, (error) => error ? reject(error) : resolve()));
    return { path: target, name };
  });
}

export function listRemoteFolders(ssh: Client, directory: string): Promise<FolderListing> {
  return withSftp(ssh, async (sftp) => {
    const path = await new Promise<string>((resolve, reject) =>
      sftp.realpath(directory, (error, path) => error ? reject(error) : resolve(path)));
    const { entries, truncated } = await readDirectory(sftp, path);
    return { path, folders: entries.filter((entry) => entry.kind === 'directory').map((entry) => entry.name), truncated };
  });
}

async function readDirectory(sftp: SFTPWrapper, path: string): Promise<Pick<DirectoryListing, 'entries' | 'truncated'>> {
  const handle = await new Promise<Buffer>((resolve, reject) => sftp.opendir(path, (error, handle) => error ? reject(error) : resolve(handle)));
  const files: FileEntryWithStats[] = [];
  try {
    // Read bounded batches through a handle; readdir(path) would collect an unbounded directory in memory.
    while (files.length <= MAX_DIRECTORY_ENTRIES) {
      const batch = await new Promise<FileEntryWithStats[] | null>((resolve, reject) => sftp.readdir(handle, (error, files) => {
        if (error && (error as Error & { code?: number }).code === 1) resolve(null); // SFTP EOF
        else if (error) reject(error); else resolve(files);
      }));
      if (!batch) break;
      for (const file of batch) {
        if (!file.filename || file.filename === '.' || file.filename === '..' || /[/\0\r\n]/.test(file.filename)) continue;
        files.push(file);
        if (files.length > MAX_DIRECTORY_ENTRIES) break;
      }
    }
  } finally {
    await new Promise<void>((resolve) => sftp.close(handle, () => resolve()));
  }
  const count = Math.min(files.length, MAX_DIRECTORY_ENTRIES);
  const entries: DirectoryListing['entries'] = new Array(count);
  const symlinkIndices: number[] = [];
  for (let i = 0; i < count; i++) {
    const { filename, attrs } = files[i];
    if (attrs.isSymbolicLink()) {
      symlinkIndices.push(i);
    } else {
      entries[i] = {
        name: filename,
        kind: attrs.isDirectory() ? 'directory' : attrs.isFile() ? 'file' : 'other',
        symlink: false,
        size: attrs.size ?? 0,
      };
    }
  }
  for (let i = 0; i < symlinkIndices.length; i += 8) {
    await Promise.all(symlinkIndices.slice(i, i + 8).map(async (idx) => {
      const { filename } = files[idx];
      const stat = await new Promise<FileEntryWithStats['attrs'] | undefined>((resolve) =>
        sftp.stat(posix.join(path, filename), (error, stat) => resolve(error ? undefined : stat)));
      entries[idx] = {
        name: filename,
        kind: stat?.isDirectory() ? 'directory' : stat?.isFile() ? 'file' : 'other',
        symlink: true,
        size: stat?.size ?? 0,
      };
    }));
  }
  entries.sort((a, b) => Number(b.kind === 'directory') - Number(a.kind === 'directory') || a.name.localeCompare(b.name, undefined, { numeric: true }));
  return { entries, truncated: files.length > MAX_DIRECTORY_ENTRIES };
}

export function sessionFilePath(cwd: string, path: string) {
  if (!path || path.length > 4096 || /[\0\r\n]/.test(path)) throw new Error('Invalid file path');
  if (!cwd?.startsWith('/')) throw new Error('Session working directory is unavailable');
  return posix.resolve(cwd, path);
}

const imageTypes: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.avif': 'image/avif', '.svg': 'image/svg+xml', '.bmp': 'image/bmp', '.ico': 'image/x-icon',
};

export function previewSessionFile(path: string, data: Buffer): FilePreview {
  if (imageTypes[posix.extname(path).toLowerCase()]) return { path, size: data.length, kind: 'image' };
  if (data.length <= 1024 * 1024 && !data.includes(0)) {
    try { return { path, size: data.length, kind: 'text', text: new TextDecoder('utf-8', { fatal: true }).decode(data) }; }
    catch { /* Binary files download instead. */ }
  }
  return { path, size: data.length, kind: 'download' };
}

export async function sendSessionFile(res: Response, path: string, data: Buffer, download = false) {
  // Even SVG/HTML artifacts must never execute code on Gate's origin.
  res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "sandbox; default-src 'none'; style-src 'unsafe-inline'", 'Referrer-Policy': 'no-referrer' });
  if (download) return res.attachment(posix.basename(path)).type('application/octet-stream').send(data);
  const mime = imageTypes[posix.extname(path).toLowerCase()];
  if (mime) return res.type(mime).send(data);
  const preview = previewSessionFile(path, data);
  if (preview.kind !== 'text') return res.attachment(posix.basename(path)).type('application/octet-stream').send(data);
  return res.type('html').send(await renderFileSource(path, preview.text));
}
