import { Injectable } from '@angular/core';
import { putBlob, readJson } from './http';
import type { Language, StatusResponse, UploadTicket } from './translation.models';

/** Gap between status polls. Document jobs are measured in tens of seconds. */
const POLL_INTERVAL_MS = 3_000;
/** Give up rather than poll a stuck job forever. */
const POLL_TIMEOUT_MS = 15 * 60_000;

export interface TranslateOptions {
  file: File;
  targetLanguage: string;
  sourceLanguage?: string;
  onUploadProgress: (percent: number) => void;
  onPhase: (phase: 'starting' | 'translating', progress: number) => void;
}

export interface TranslateResult {
  downloadUrl: string;
  charactersCharged?: number;
}

/**
 * Drives the four-step pipeline: get a SAS, upload straight to Azure Blob
 * Storage, start the batch job, poll it, then swap the finished blob for a
 * download link.
 *
 * No Azure credential ever reaches this class - the functions in netlify/
 * hold the keys and hand back only scoped, short-lived URLs.
 */
@Injectable({ providedIn: 'root' })
export class TranslationService {
  async listLanguages(): Promise<Language[]> {
    const res = await fetch('/api/languages');
    const body = await readJson<{ languages: Language[] }>(res, 'Could not load languages');
    return body.languages;
  }

  async translate(opts: TranslateOptions): Promise<TranslateResult> {
    const { file, targetLanguage, sourceLanguage } = opts;

    // 1. Ask our function for a write-once SAS scoped to a single new blob.
    const ticketRes = await fetch('/api/upload-url', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filename: file.name, size: file.size }),
    });
    const ticket = await readJson<UploadTicket>(ticketRes, 'Could not prepare the upload');

    // 2. PUT the bytes straight to Azure, bypassing the function payload limit.
    await putBlob(ticket.uploadUrl, file, opts.onUploadProgress);

    // 3. Start the batch job.
    opts.onPhase('starting', -1);
    const startRes = await fetch('/api/translate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        blobName: ticket.blobName,
        token: ticket.token,
        targetLanguage,
        ...(sourceLanguage ? { sourceLanguage } : {}),
      }),
    });
    const { jobId } = await readJson<{ jobId: string }>(
      startRes,
      'Could not start the translation'
    );

    // 4. Poll until Azure says the job reached a terminal state.
    const final = await this.pollUntilDone(jobId, (p) => opts.onPhase('translating', p));

    if (!final.succeeded) {
      throw new Error(final.error || `Translation ${final.status.toLowerCase()}.`);
    }

    // 5. Exchange the blob reference for a short-lived read link.
    const params = new URLSearchParams({
      blob: ticket.blobName,
      token: ticket.token,
      filename: file.name,
      language: targetLanguage,
    });
    const dlRes = await fetch(`/api/download-url?${params}`);
    const { downloadUrl } = await readJson<{ downloadUrl: string }>(
      dlRes,
      'Could not create a download link'
    );

    return { downloadUrl, charactersCharged: final.charactersCharged };
  }

  private async pollUntilDone(
    jobId: string,
    onProgress: (percent: number) => void
  ): Promise<StatusResponse> {
    const deadline = Date.now() + POLL_TIMEOUT_MS;

    for (;;) {
      const res = await fetch(`/api/status?jobId=${encodeURIComponent(jobId)}`);
      const status = await readJson<StatusResponse>(res, 'Lost track of the translation');

      if (status.done) return status;
      onProgress(status.progress);

      if (Date.now() > deadline) {
        throw new Error('The translation is taking unusually long. Check the Azure portal.');
      }
      await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
    }
  }
}
