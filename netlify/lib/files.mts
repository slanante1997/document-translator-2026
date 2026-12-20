/**
 * Server-side helpers for stored files.
 *
 * Files live in their own container, kept apart from the translation
 * containers so a lifecycle rule that expires old documents can never take
 * them with it. They sit behind the same password as the notes.
 */
import { randomUUID } from 'node:crypto';
import { BlobSASPermissions, ContainerClient, RestError, SASProtocol } from '@azure/storage-blob';
import { HttpError, containerClient, encodeRfc5987 } from './azure.mts';

/**
 * Mirrors MAX_STORED_FILE_BYTES in src/app/files.service.ts. Uploads go
 * straight to Blob Storage in one PUT, so this is a sanity limit for a browser
 * upload, not a platform one.
 */
export const MAX_STORED_FILE_BYTES = 250 * 1024 * 1024;

/** Longest file name kept, in characters. Azure allows far more. */
const MAX_NAME_LENGTH = 200;

/** Blob names this app mints: `<uuid>/<original name>`. */
const MINTED_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/(.+)$/;

export interface StoredFile {
  /** The blob name. Opaque to the browser; sent back to download or delete. */
  id: string;
  name: string;
  size: number;
  contentType: string;
  uploadedAt: string;
}

export function filesContainer(): string {
  return process.env['AZURE_FILES_CONTAINER'] || 'files';
}

export function filesContainerClient(): ContainerClient {
  return containerClient(filesContainer());
}

/**
 * Builds the blob name for an upload. The UUID keeps two uploads of the same
 * name apart, and the name after it keeps the file recognisable in the Azure
 * portal and in the list.
 */
export function newFileId(originalName: string): string {
  return `${randomUUID()}/${cleanFileName(originalName)}`;
}

/** The name to show for a blob, minus the UUID prefix this app adds. */
export function displayName(id: string): string {
  return MINTED_NAME.exec(id)?.[1] ?? id.split('/').pop() ?? id;
}

/**
 * Any blob in the container is fair game, including ones added through the
 * Azure portal, so this only rejects references that cannot be a blob name.
 */
export function assertFileId(id: string): void {
  if (!id || id.length > 1024 || id.startsWith('/')) {
    throw new HttpError(400, 'Malformed file reference.');
  }
}

/**
 * Drops any path and control characters, and trims the trailing dots and
 * spaces Azure refuses. Long names are shortened but keep their extension.
 */
function cleanFileName(raw: string): string {
  const name = (raw.split(/[\\/]/).pop() ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .replace(/[. ]+$/, '');

  // Count code points, not UTF-16 units, so an emoji is never cut in half.
  const chars = Array.from(name);
  if (chars.length <= MAX_NAME_LENGTH) return name || 'file';

  const dot = name.lastIndexOf('.');
  const ext = dot > 0 && name.length - dot <= 16 ? name.slice(dot) : '';
  return chars.slice(0, MAX_NAME_LENGTH - ext.length).join('').trimEnd() + ext;
}

/** Every file in the container, newest first. */
export async function listFiles(): Promise<StoredFile[]> {
  const files: StoredFile[] = [];
  try {
    for await (const blob of filesContainerClient().listBlobsFlat()) {
      const { contentLength, contentType, createdOn, lastModified } = blob.properties;
      files.push({
        id: blob.name,
        name: displayName(blob.name),
        size: contentLength ?? 0,
        contentType: contentType ?? '',
        uploadedAt: (createdOn ?? lastModified).toISOString(),
      });
    }
  } catch (err) {
    // The container is only created on the first upload.
    if (err instanceof RestError && err.statusCode === 404) return [];
    throw err;
  }
  return files.sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt));
}

/**
 * Mints a SAS URL for one stored file. Built through the SDK rather than
 * `blobSasUrl`, because these names contain a `/` that must stay a path
 * separator instead of being percent-encoded.
 */
export function fileSasUrl(
  id: string,
  permissions: string,
  minutes: number,
  contentDisposition?: string
): Promise<string> {
  return filesContainerClient()
    .getBlobClient(id)
    .generateSasUrl({
      permissions: BlobSASPermissions.parse(permissions),
      // Small backdate absorbs clock skew between Netlify and Azure.
      startsOn: new Date(Date.now() - 5 * 60_000),
      expiresOn: new Date(Date.now() + minutes * 60_000),
      protocol: SASProtocol.Https,
      ...(contentDisposition ? { contentDisposition } : {}),
    });
}

/**
 * A `Content-Disposition` that saves the file under its own name. The plain
 * `filename` is an ASCII fallback; browsers prefer the RFC 5987 `filename*`.
 */
export function attachmentDisposition(name: string): string {
  const ascii =
    name
      .replace(/[^A-Za-z0-9 ._-]/g, '')
      .replace(/ {2,}/g, ' ')
      .trim() || 'file';
  let disposition = `attachment; filename="${ascii}"`;
  if (ascii !== name) disposition += `; filename*=UTF-8''${encodeRfc5987(name)}`;
  return disposition;
}

let containerReady = false;

/** Creates the files container on first upload, so there is no manual setup step. */
export async function ensureFilesContainer(): Promise<void> {
  if (containerReady) return;
  await filesContainerClient().createIfNotExists();
  containerReady = true;
}
