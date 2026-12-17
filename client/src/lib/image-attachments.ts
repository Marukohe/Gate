import { IMAGE_LIMITS, IMAGE_TYPES } from '@shared/images';

export interface ImageAttachment { id: string; name: string; url: string; size: number }
export interface FileAttachment { id: string; name: string; size: number; file: File }

export const FILE_LIMITS = { count: 4, fileBytes: 10 * 1024 * 1024, totalBytes: 20 * 1024 * 1024 };

export function clipboardImages(data: DataTransfer): File[] {
  // Some browsers expose pasted images as items without populating the files list.
  const images = Array.from(data.items ?? []).filter((item) => item.kind === 'file')
    .map((item) => item.getAsFile()).filter((file): file is File => !!file?.type.startsWith('image/'));
  // These are two representations of the same clipboard, not two sets of attachments.
  return images.length ? images : Array.from(data.files ?? []).filter((file) => file.type.startsWith('image/'));
}

export function clipboardFiles(data: DataTransfer): File[] {
  const fromItems = Array.from(data.items ?? []).filter((item) => item.kind === 'file')
    .map((item) => item.getAsFile()).filter((file): file is File => !!file);
  return fromItems.length ? fromItems : Array.from(data.files ?? []);
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function stageFiles(files: File[], current: FileAttachment[]): FileAttachment[] {
  if (current.length + files.length > FILE_LIMITS.count) throw new Error(`Attach up to ${FILE_LIMITS.count} files.`);
  let total = current.reduce((sum, entry) => sum + entry.size, 0);
  for (const file of files) {
    if (!file.size) throw new Error(`Empty file "${file.name}" cannot be uploaded.`);
    if (file.size > FILE_LIMITS.fileBytes) throw new Error('Each file must be 10 MB or smaller.');
    total += file.size;
  }
  if (total > FILE_LIMITS.totalBytes) throw new Error('Uploaded files must total 20 MB or less.');
  return files.map((file) => ({
    id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
    name: file.name || 'file',
    size: file.size,
    file,
  }));
}

export function readFileBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result ?? '');
      const comma = result.indexOf(',');
      if (comma === -1) reject(new Error(`Cannot read ${file.name}.`));
      else resolve(result.slice(comma + 1));
    };
    reader.onerror = () => reject(new Error(`Cannot read ${file.name}.`));
    reader.readAsDataURL(file);
  });
}

export async function readImages(files: File[], current: ImageAttachment[]): Promise<ImageAttachment[]> {
  if (current.length + files.length > IMAGE_LIMITS.count) throw new Error('Attach up to 4 images.');
  let total = current.reduce((sum, image) => sum + image.size, 0);
  for (const file of files) {
    if (!IMAGE_TYPES.includes(file.type)) throw new Error('Use PNG, JPEG, WebP or GIF images.');
    if (!file.size || file.size > IMAGE_LIMITS.fileBytes) throw new Error('Each image must be 5 MB or smaller.');
    total += file.size;
  }
  if (total > IMAGE_LIMITS.totalBytes) throw new Error('Attachments must total 10 MB or less.');
  return Promise.all(files.map(async (file) => {
    const url = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(new Error(`Cannot read ${file.name}.`));
      reader.readAsDataURL(file);
    });
    // Decode before adding a preview so corrupt files never look ready to send.
    await new Promise<void>((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve();
      image.onerror = () => reject(new Error(`Cannot open ${file.name} as an image.`));
      image.src = url;
    });
    return { id: `${Date.now()}-${Math.random().toString(36).slice(2)}`, name: file.name, url, size: file.size };
  }));
}
