/**
 * GET    /api/files           -> { files: StoredFile[] }
 * DELETE /api/files?id=<id>   -> { deleted: true }
 *   (header x-notes-key: <password> on both)
 *
 * Lists or deletes stored files. The contents never pass through here: the
 * browser fetches them separately via /api/files-upload-url and
 * /api/files-download-url.
 */
import type { Config } from '@netlify/functions';
import { HttpError, handle, json } from '../lib/azure.mts';
import { assertFileId, filesContainerClient, listFiles } from '../lib/files.mts';
import { assertNotesKey } from '../lib/notes.mts';

export default async (req: Request): Promise<Response> =>
  handle(async () => {
    if (req.method !== 'GET' && req.method !== 'DELETE') throw new HttpError(405, 'Use GET or DELETE.');
    await assertNotesKey(req);

    if (req.method === 'GET') {
      return json({ files: await listFiles() }, 200, { 'cache-control': 'no-store' });
    }

    const id = new URL(req.url).searchParams.get('id') ?? '';
    assertFileId(id);
    // Already gone counts as success, so a double click or a second device is harmless.
    await filesContainerClient().getBlobClient(id).deleteIfExists({ deleteSnapshots: 'include' });
    return json({ deleted: true }, 200, { 'cache-control': 'no-store' });
  });

export const config: Config = { path: '/api/files' };
