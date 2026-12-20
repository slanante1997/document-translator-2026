/**
 * GET /api/files-download-url?id=<id>   (header x-notes-key: <password>)
 *   -> { downloadUrl }
 *
 * Mints a short-lived read SAS for one stored file, with a Content-Disposition
 * override so it saves under its own name rather than the blob name.
 */
import type { Config } from '@netlify/functions';
import { HttpError, handle, json } from '../lib/azure.mts';
import {
  assertFileId,
  attachmentDisposition,
  displayName,
  fileSasUrl,
  filesContainerClient,
} from '../lib/files.mts';
import { assertNotesKey } from '../lib/notes.mts';

export default async (req: Request): Promise<Response> =>
  handle(async () => {
    if (req.method !== 'GET') throw new HttpError(405, 'Use GET.');
    await assertNotesKey(req);

    const id = new URL(req.url).searchParams.get('id') ?? '';
    assertFileId(id);

    // Checked here so a file deleted on another device produces a clear
    // message instead of an Azure XML error page in the browser.
    if (!(await filesContainerClient().getBlobClient(id).exists())) {
      throw new HttpError(404, 'That file no longer exists. It may have been deleted on another device.');
    }

    // 5 minutes: the browser starts the download immediately.
    const downloadUrl = await fileSasUrl(id, 'r', 5, attachmentDisposition(displayName(id)));
    return json({ downloadUrl }, 200, { 'cache-control': 'no-store' });
  });

export const config: Config = { path: '/api/files-download-url' };
