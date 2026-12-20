import { Injectable } from '@angular/core';
import { UnauthorizedError, keyHeader } from './access.service';
import { putBlob, readJson } from './http';

/** Mirrors MAX_STORED_FILE_BYTES in netlify/lib/files.mts. */
export const MAX_STORED_FILE_BYTES = 250 * 1024 * 1024;

export interface StoredFile {
  /** Opaque reference, sent back to download or delete. */
  id: string;
  name: string;
  size: number;
  contentType: string;
  /** ISO timestamp. */
  uploadedAt: string;
}

/**
 * Lists, uploads, downloads and deletes stored files.
 *
 * As with translations and notes, file contents go straight between the
 * browser and Blob Storage on short-lived SAS URLs. The functions check the
 * password on every call and only then hand those URLs out.
 */
@Injectable({ providedIn: 'root' })
export class FilesService {
  async list(key: string): Promise<StoredFile[]> {
    const res = await this.call(key, '/api/files');
    return (await readJson<{ files: StoredFile[] }>(res, 'Could not load your files')).files;
  }

  /** Uploads `file` under `name` and returns the new entry. */
  async upload(
    key: string,
    file: Blob,
    name: string,
    onProgress: (pct: number) => void,
    signal?: AbortSignal
  ): Promise<StoredFile> {
    const res = await this.call(key, '/api/files-upload-url', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filename: name, size: file.size }),
      signal,
    });
    const ticket = await readJson<{ id: string; name: string; uploadUrl: string }>(
      res,
      'Could not prepare the upload'
    );

    await putBlob(ticket.uploadUrl, file, onProgress, signal);

    return {
      id: ticket.id,
      name: ticket.name,
      size: file.size,
      contentType: file.type,
      uploadedAt: new Date().toISOString(),
    };
  }

  /** A link that downloads the file under its own name. Valid for 5 minutes. */
  async downloadUrl(key: string, id: string): Promise<string> {
    const res = await this.call(key, `/api/files-download-url?id=${encodeURIComponent(id)}`);
    return (await readJson<{ downloadUrl: string }>(res, 'Could not create a download link')).downloadUrl;
  }

  async remove(key: string, id: string): Promise<void> {
    const res = await this.call(key, `/api/files?id=${encodeURIComponent(id)}`, { method: 'DELETE' });
    await readJson(res, 'Could not delete the file');
  }

  private async call(key: string, url: string, init: RequestInit = {}): Promise<Response> {
    const res = await fetch(url, {
      cache: 'no-store',
      ...init,
      headers: { ...(init.headers as Record<string, string> | undefined), ...keyHeader(key) },
    });
    if (res.status === 401) throw new UnauthorizedError('Incorrect password.');
    return res;
  }
}
