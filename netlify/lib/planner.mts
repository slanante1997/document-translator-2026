/**
 * Server-side helpers for the load planner's saved data.
 *
 * The whole plan (products, working days, stock counts) is one small JSON
 * blob in its own container, behind the notes password. Before the first
 * save of each day the stored copy is also kept as `history/<day>.json`, so a
 * bad edit - a deleted product takes its counts and hauls with it - can be
 * undone by restoring how the plan stood that morning.
 */
import { BlockBlobClient, RestError } from '@azure/storage-blob';
import { containerClient } from './azure.mts';

/** The one blob the plan lives in. */
export const PLANNER_BLOB = 'plan.json';

/** Years of daily counts for dozens of products still fit in a fraction of this. */
export const MAX_PLANNER_BYTES = 1024 * 1024;

const HISTORY_PREFIX = 'history/';

/** Days of start-of-day copies kept; older ones are deleted as new ones arrive. */
export const KEEP_BACKUPS = 60;

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export function plannerContainer(): string {
  return process.env['AZURE_PLANNER_CONTAINER'] || 'planner';
}

export function plannerBlob(): BlockBlobClient {
  return containerClient(plannerContainer()).getBlockBlobClient(PLANNER_BLOB);
}

function backupBlob(day: string): BlockBlobClient {
  return containerClient(plannerContainer()).getBlockBlobClient(`${HISTORY_PREFIX}${day}.json`);
}

export function isIsoDate(value: unknown): value is string {
  return typeof value === 'string' && ISO_DATE.test(value);
}

/** A blob's text with its ETag, or nulls if it does not exist. */
async function readText(blob: BlockBlobClient): Promise<{ text: string | null; etag: string | null }> {
  try {
    // One request for both, so the ETag always belongs to the bytes returned.
    const res = await blob.download();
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

/** The stored plan as text with its ETag, or nulls if nothing is saved yet. */
export function readPlan(): Promise<{ text: string | null; etag: string | null }> {
  return readText(plannerBlob());
}

/** A day's start-of-day copy as text, or null if there is none. */
export async function readBackup(day: string): Promise<string | null> {
  return (await readText(backupBlob(day))).text;
}

/** Days that have a start-of-day copy, newest first. */
export async function listBackups(): Promise<string[]> {
  const days: string[] = [];
  try {
    for await (const blob of containerClient(plannerContainer()).listBlobsFlat({ prefix: HISTORY_PREFIX })) {
      const day = blob.name.slice(HISTORY_PREFIX.length, -'.json'.length);
      if (isIsoDate(day)) days.push(day);
    }
  } catch (err) {
    if (err instanceof RestError && err.statusCode === 404) return [];
    throw err;
  }
  return days.sort().reverse();
}

/**
 * Keeps the stored plan as `day`'s start-of-day copy, unless that day already
 * has one, then trims copies beyond KEEP_BACKUPS. Called just before a save
 * overwrites the plan, so the copy is always the state the day began with.
 */
export async function snapshotStartOfDay(day: string): Promise<void> {
  const backup = backupBlob(day);
  if (await backup.exists()) return;
  const { text } = await readPlan();
  if (!text) return;
  try {
    await backup.upload(text, Buffer.byteLength(text), {
      blobHTTPHeaders: { blobContentType: 'application/json' },
      // Two saves racing on the first edit of a day: the first copy wins.
      conditions: { ifNoneMatch: '*' },
    });
  } catch (err) {
    if (err instanceof RestError && err.statusCode === 409) return;
    throw err;
  }
  for (const old of (await listBackups()).slice(KEEP_BACKUPS)) {
    await backupBlob(old).deleteIfExists();
  }
}

let containerReady = false;

/** Creates the planner container on first save, so there is no manual setup step. */
export async function ensurePlannerContainer(): Promise<void> {
  if (containerReady) return;
  await containerClient(plannerContainer()).createIfNotExists();
  containerReady = true;
}
