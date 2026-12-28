import { api, post } from './api';
import type { FolderListing } from '@shared/types';

export const absoluteDirectory = (path: string) => path.startsWith('/') && path.length <= 4096 && !/[\0\r\n]/.test(path);

export function readFolders(serverId: string, path: string, signal: AbortSignal) {
  return api<FolderListing>(`/servers/${encodeURIComponent(serverId)}/folders?${new URLSearchParams({ path })}`, { signal });
}

export function createFolder(serverId: string, parent: string, name: string) {
  return post<{ path: string; name: string }>(`/servers/${encodeURIComponent(serverId)}/folders`, { parent, name });
}
