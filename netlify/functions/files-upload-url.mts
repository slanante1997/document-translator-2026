/**
 * POST /api/files-upload-url   (header x-notes-key: <password>)
 *   { filename, size } -> { id, name, uploadUrl }
 *
 * Mints a short-lived write SAS for exactly one new blob in the files
 * container. The browser PUTs the file straight to Azure with it, so large
 * spreadsheets never hit the function payload limit.
 */
import type { Config } from '@netlify/functions';
import { HttpError, handle, json } from '../lib/azure.mts';
import {
  MAX_STORED_FILE_BYTES,
  displayName,
  ensureFilesContainer,
  fileSasUrl,
  newFileId,
} from '../lib/files.mts';
import { assertNotesKey } from '../lib/notes.mts';

interface Body {
  filename?: unknown;
  size?: unknown;
}

export default async (req: Request): Promise<Response> =>
  handle(async () => {
    if (req.method !== 'POST') throw new HttpError(405, 'Use POST.');
    await assertNotesKey(req);

    const body = (await req.json().catch(() => ({}))) as Body;
    const filename = typeof body.filename === 'string' ? body.filename.trim() : '';
    const size = typeof body.size === 'number' ? body.size : NaN;

    if (!filename) throw new HttpError(400, 'A filename is required.');
    // Zero is allowed: an empty file is still a file.
    if (!Number.isFinite(size) || size < 0) {
      throw new HttpError(400, 'A file size is required.');
    }
    if (size > MAX_STORED_FILE_BYTES) {
      const mb = Math.round(MAX_STORED_FILE_BYTES / 1024 / 1024);
      throw new HttpError(413, `File is too large. The limit is ${mb} MB.`);
    }

    await ensureFilesContainer();
    const id = newFileId(filename);

    // Create + write only, and only on this one blob. 30 minutes covers a slow
    // upload without leaving a usable credential lying around afterwards.
    const uploadUrl = await fileSasUrl(id, 'cw', 30);

    return json({ id, name: displayName(id), uploadUrl }, 200, { 'cache-control': 'no-store' });
  });

export const config: Config = { path: '/api/files-upload-url' };
