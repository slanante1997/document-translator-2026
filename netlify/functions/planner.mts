/**
 * GET /api/planner   (header x-notes-key: <password>)
 *   -> { plan, etag }            both null until the first save
 * GET /api/planner?backups
 *   -> { backups: ['2026-12-20', ...] }   days with a start-of-day copy, newest first
 * GET /api/planner?backup=2026-12-18
 *   -> { plan }                  how the plan stood at the start of that day
 *
 * PUT /api/planner   (header x-notes-key: <password>)
 *   { plan, baseEtag, force?, day? } -> { etag }
 *
 * The plan is a few kilobytes of JSON, so unlike notes and files it passes
 * through the function. A save only lands if the stored copy is still
 * `baseEtag` (enforced by Azure, so two devices cannot race past each other);
 * otherwise it is refused with 409 unless the caller chose to overwrite.
 *
 * `day` is the browser's local date. The first save of each day first keeps
 * the stored copy as that day's backup, so "the start of the day" means the
 * user's morning rather than midnight UTC.
 */
import type { Config } from '@netlify/functions';
import { RestError } from '@azure/storage-blob';
import { HttpError, handle, json } from '../lib/azure.mts';
import { assertNotesKey } from '../lib/notes.mts';
import {
  MAX_PLANNER_BYTES,
  ensurePlannerContainer,
  isIsoDate,
  listBackups,
  plannerBlob,
  readBackup,
  readPlan,
  snapshotStartOfDay,
} from '../lib/planner.mts';

interface Body {
  plan?: unknown;
  baseEtag?: unknown;
  force?: unknown;
  day?: unknown;
}

const NO_STORE = { 'cache-control': 'no-store' };

export default async (req: Request): Promise<Response> =>
  handle(async () => {
    if (req.method !== 'GET' && req.method !== 'PUT') throw new HttpError(405, 'Use GET or PUT.');
    await assertNotesKey(req);

    if (req.method === 'GET') {
      const params = new URL(req.url).searchParams;
      if (params.has('backups')) {
        return json({ backups: await listBackups() }, 200, NO_STORE);
      }
      if (params.has('backup')) {
        const day = params.get('backup');
        if (!isIsoDate(day)) throw new HttpError(400, 'Give the backup day as YYYY-MM-DD.');
        const text = await readBackup(day);
        if (!text) throw new HttpError(404, `There is no backup for ${day}.`);
        return json({ plan: JSON.parse(text) }, 200, NO_STORE);
      }
      const { text, etag } = await readPlan();
      return json({ plan: text ? JSON.parse(text) : null, etag }, 200, NO_STORE);
    }

    const body = (await req.json().catch(() => ({}))) as Body;
    const plan = body.plan;
    if (!plan || typeof plan !== 'object' || Array.isArray(plan) || typeof (plan as { version?: unknown }).version !== 'number') {
      throw new HttpError(400, 'A plan object is required.');
    }
    const baseEtag = typeof body.baseEtag === 'string' ? body.baseEtag : null;

    const text = JSON.stringify(plan);
    const bytes = Buffer.byteLength(text);
    if (bytes > MAX_PLANNER_BYTES) throw new HttpError(413, 'The plan is too large to save.');

    await ensurePlannerContainer();

    // A backup that fails must never cost the user their save.
    const day = isIsoDate(body.day) ? body.day : new Date().toISOString().slice(0, 10);
    await snapshotStartOfDay(day).catch((err) => console.error('[planner backup]', err));

    try {
      const res = await plannerBlob().upload(text, bytes, {
        blobHTTPHeaders: { blobContentType: 'application/json' },
        conditions:
          body.force === true ? {} : baseEtag ? { ifMatch: baseEtag } : { ifNoneMatch: '*' },
      });
      return json({ etag: res.etag ?? null }, 200, NO_STORE);
    } catch (err) {
      // 412: ifMatch failed. 409: ifNoneMatch failed because a copy now exists.
      if (err instanceof RestError && (err.statusCode === 412 || err.statusCode === 409)) {
        throw new HttpError(409, 'The plan was changed on another device since you opened it.');
      }
      throw err;
    }
  });

export const config: Config = { path: '/api/planner' };
