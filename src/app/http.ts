/** Unwraps a function response, preferring the server's error text over a status code. */
export async function readJson<T>(res: Response, fallback: string): Promise<T> {
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    throw new Error(`${fallback} (HTTP ${res.status}).`);
  }
  if (!res.ok) {
    const message = (body as { error?: string })?.error;
    throw new Error(message || `${fallback} (HTTP ${res.status}).`);
  }
  return body as T;
}

/** The upload was cancelled through its AbortSignal. */
export class UploadCancelledError extends Error {}

/**
 * PUTs a file to a Blob Storage SAS URL.
 *
 * Uses XMLHttpRequest rather than fetch: fetch cannot report upload progress,
 * and for a 30 MB document a progress bar is the difference between "working"
 * and "frozen".
 */
export function putBlob(
  url: string,
  file: Blob,
  onProgress: (pct: number) => void,
  signal?: AbortSignal
): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', url, true);
    // Required by the Blob REST API for a plain block-blob upload.
    xhr.setRequestHeader('x-ms-blob-type', 'BlockBlob');
    xhr.setRequestHeader('content-type', file.type || 'application/octet-stream');

    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress(Math.round((e.loaded / e.total) * 100));
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        onProgress(100);
        resolve();
        return;
      }
      // A CORS rejection surfaces here as an opaque failure, so name the most
      // likely cause instead of echoing an empty Azure response.
      reject(
        new Error(
          `Upload to Azure failed (HTTP ${xhr.status}). ` +
            'If this persists, check the CORS rule on the storage account.'
        )
      );
    };
    xhr.onerror = () =>
      reject(
        new Error(
          'Could not reach Azure Blob Storage. This is usually a missing CORS ' +
            'rule on the storage account - see the README.'
        )
      );
    xhr.onabort = () => reject(new UploadCancelledError('Upload cancelled.'));

    if (signal?.aborted) {
      reject(new UploadCancelledError('Upload cancelled.'));
      return;
    }
    signal?.addEventListener('abort', () => xhr.abort(), { once: true });
    xhr.send(file);
  });
}
