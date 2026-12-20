/**
 * Server-side helpers for the load planner's saved data.
 *
 * The whole plan (products, working days, stock counts) is one small JSON
 * blob in its own container, behind the notes password.
 */
import { BlockBlobClient, RestError } from '@azure/storage-blob';
import { containerClient } from './azure.mts';

/** The one blob the plan lives in. */
export const PLANNER_BLOB = 'plan.json';

/** Years of daily counts for dozens of products still fit in a fraction of this. */
export const MAX_PLANNER_BYTES = 1024 * 1024;

export function plannerContainer(): string {
  return process.env['AZURE_PLANNER_CONTAINER'] || 'planner';
}

export function plannerBlob(): BlockBlobClient {
  return containerClient(plannerContainer()).getBlockBlobClient(PLANNER_BLOB);
}

/** The stored plan as text with its ETag, or nulls if nothing is saved yet. */
export async function readPlan(): Promise<{ text: string | null; etag: string | null }> {
  try {
    // One request for both, so the ETag always belongs to the bytes returned.
    const res = await plannerBlob().download();
    const chunks: Buffer[] = [];
    for await (const chunk of res.readableStreamBody!) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return { text: Buffer.concat(chunks).toString('utf8'), etag: res.etag ?? null };
  } catch (err) {
    // Covers both a missing blob and a container that has not been created yet.
    if (err instanceof RestError && err.statusCode === 404) return { text: null, etag: null };
    throw err;
  }
}

let containerReady = false;

/** Creates the planner container on first save, so there is no manual setup step. */
export async function ensurePlannerContainer(): Promise<void> {
  if (containerReady) return;
  await containerClient(plannerContainer()).createIfNotExists();
  containerReady = true;
}
