import { Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import { AccessService, UnauthorizedError, keyHeader } from '../access.service';
import { readJson } from '../http';
import { PLANT_COMMODITIES } from './commodity-template';
import {
  emptyPlannerData,
  isDefaultWorkingDay,
  isoDate,
  recalculateMonth,
  type PlannerData,
  type Product,
  type Quantity,
} from './load-plan';

/**
 * Quiet period after the last change before saving. Short, because edits here
 * are deliberate field entries rather than a stream of keystrokes.
 */
const SAVE_DELAY_MS = 1_500;
/** Back-off before retrying a save that failed for a transient reason. */
const RETRY_DELAY_MS = 10_000;

/** Where the first version kept its data, imported into the cloud copy once. */
const LEGACY_STORAGE_KEY = 'loads.plan.v1';

type View = 'locked' | 'loading' | 'ready' | 'error';
export type SaveState = 'saved' | 'dirty' | 'saving' | 'failed' | 'conflict';

/** The plan was changed on another device since it was loaded here. */
class ConflictError extends Error {}

/**
 * The planner's data, synced through Blob Storage so it is the same on every
 * device, behind the same password as Notes and Files.
 *
 * Lives at the root rather than in the page, so a save still pending when you
 * switch pages completes, and coming back does not reload from scratch.
 */
@Injectable({ providedIn: 'root' })
export class LoadPlanStore {
  private readonly access = inject(AccessService);

  readonly view = signal<View>(this.access.key() ? 'loading' : 'locked');
  readonly saveState = signal<SaveState>('saved');
  readonly error = signal<string | null>(null);

  private readonly data = signal<PlannerData>(emptyPlannerData());
  readonly products = computed(() => this.data().products);
  readonly workingDays = computed(() => this.data().workingDays);
  readonly counts = computed(() => this.data().counts);
  readonly comments = computed(() => this.data().comments);
  readonly hauled = computed(() => this.data().hauled);
  readonly schedule = computed(() => this.data().schedule);
  readonly recalculatedAt = computed(() => this.data().recalculatedAt);

  /** The password the data was loaded with; trails `access.key` while unlocking. */
  private key: string | null = null;
  private etag: string | null = null;
  /** Bumped on every change, so a save can tell whether edits continued under it. */
  private revision = 0;
  private saving = false;
  private saveTimer?: ReturnType<typeof setTimeout>;

  constructor() {
    // Shares the password with Notes and Files, so it follows their lock state.
    effect(() => {
      const key = this.access.key();
      untracked(() => {
        if (key && key !== this.key) {
          this.key = key;
          void this.load();
        } else if (!key && this.key) {
          this.resetToLocked(null);
        }
      });
    });

    this.access.addLockGuard(
      () => this.saveState() === 'saved' || confirm('Planner changes have not been saved yet. Lock anyway and lose them?')
    );
  }

  // --- lock / unlock -------------------------------------------------------------

  async unlock(password: string): Promise<boolean> {
    this.key = password;
    const ok = await this.load();
    if (ok) this.access.remember(password);
    return ok;
  }

  /** Locks the planner, Notes and Files together; asks first if changes are unsaved. */
  lock(): void {
    this.access.lock();
  }

  private resetToLocked(message: string | null): void {
    clearTimeout(this.saveTimer);
    this.access.forget();
    this.key = null;
    this.etag = null;
    this.data.set(emptyPlannerData());
    this.saveState.set('saved');
    this.error.set(message);
    this.view.set('locked');
  }

  // --- load / save -----------------------------------------------------------------

  /** Replaces local data with the stored copy. A background refresh never interrupts edits. */
  async load(background = false): Promise<boolean> {
    const key = this.key;
    if (!key) return false;
    clearTimeout(this.saveTimer);
    if (!background) {
      if (this.view() !== 'locked') this.view.set('loading');
      this.error.set(null);
    }

    const startRevision = this.revision;
    try {
      const res = await fetch('/api/planner', { headers: keyHeader(key), cache: 'no-store' });
      if (res.status === 401) throw new UnauthorizedError('Incorrect password.');
      const body = await readJson<{ plan: unknown; etag: string | null }>(res, 'Could not load the plan');
      if (key !== this.key || (background && this.revision !== startRevision)) return false;

      const stored = normalise(body.plan);
      const legacy = stored ? null : readLegacy();
      this.etag = body.etag;
      this.data.set(stored ?? legacy ?? emptyPlannerData());
      this.saveState.set('saved');
      this.error.set(null);
      this.view.set('ready');

      // First visit since the planner moved to the cloud: upload what this
      // browser had, then forget the local copy once it is safely stored.
      if (legacy) this.markChanged();
      return true;
    } catch (err) {
      if (key !== this.key) return false;
      if (err instanceof UnauthorizedError) {
        this.resetToLocked(err.message);
      } else if (!background) {
        this.error.set(messageOf(err));
        if (this.view() !== 'locked') this.view.set('error');
      }
      return false;
    }
  }

  async save(force = false): Promise<void> {
    clearTimeout(this.saveTimer);
    const key = this.key;
    if (!key || this.saving || this.view() !== 'ready') return;

    const startRevision = this.revision;
    this.saving = true;
    this.saveState.set('saving');

    try {
      const res = await fetch('/api/planner', {
        method: 'PUT',
        headers: { 'content-type': 'application/json', ...keyHeader(key) },
        // The local date names the day whose start-of-day backup this save may create.
        body: JSON.stringify({ plan: this.data(), baseEtag: this.etag, force, day: localDate() }),
      });
      if (res.status === 401) throw new UnauthorizedError('Incorrect password.');
      if (res.status === 409) throw new ConflictError();
      const { etag } = await readJson<{ etag: string | null }>(res, 'Could not save the plan');
      if (key !== this.key) return;

      this.etag = etag;
      this.error.set(null);
      forgetLegacy();
      if (this.revision !== startRevision) {
        this.saveState.set('dirty');
        this.scheduleSave(SAVE_DELAY_MS);
      } else {
        this.saveState.set('saved');
      }
    } catch (err) {
      if (key !== this.key) return;
      if (err instanceof ConflictError) {
        // Stop saving until the user decides which copy wins.
        this.saveState.set('conflict');
      } else if (err instanceof UnauthorizedError) {
        this.resetToLocked(err.message);
      } else {
        this.saveState.set('failed');
        this.error.set(messageOf(err));
        this.scheduleSave(RETRY_DELAY_MS);
      }
    } finally {
      this.saving = false;
    }
  }

  /** Days with a start-of-day backup on the server, newest first. */
  async listBackups(): Promise<string[]> {
    const key = this.key;
    if (!key) return [];
    const res = await fetch('/api/planner?backups', { headers: keyHeader(key), cache: 'no-store' });
    if (res.status === 401) throw new UnauthorizedError('Incorrect password.');
    return (await readJson<{ backups: string[] }>(res, 'Could not list backups')).backups;
  }

  /**
   * Replaces the plan with how it stood at the start of `day`. It goes through
   * the normal save, so it is itself undoable from the next day's backup.
   */
  async restoreBackup(day: string): Promise<void> {
    const key = this.key;
    if (!key) return;
    const res = await fetch(`/api/planner?backup=${encodeURIComponent(day)}`, { headers: keyHeader(key), cache: 'no-store' });
    if (res.status === 401) throw new UnauthorizedError('Incorrect password.');
    const body = await readJson<{ plan: unknown }>(res, 'Could not load that backup');
    const restored = normalise(body.plan);
    if (!restored) throw new Error('That backup is not a plan this version can read.');
    this.update(() => restored);
  }

  /** Conflict resolution: discard local changes and take the stored copy. */
  loadLatest(): void {
    void this.load();
  }

  /** Conflict resolution: overwrite the stored copy with this one. */
  keepMine(): void {
    void this.save(true);
  }

  /** Called when the tab is hidden: a backgrounded mobile tab may never run the timer. */
  flush(): void {
    if (this.saveState() === 'dirty') void this.save();
  }

  /** Called when the tab comes back: pick up changes made on another device. */
  refresh(): void {
    if (this.view() === 'ready' && this.saveState() === 'saved') void this.load(true);
  }

  private scheduleSave(delay: number): void {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => void this.save(), delay);
  }

  private markChanged(): void {
    this.revision++;
    if (this.saveState() === 'conflict') return;
    this.saveState.set('dirty');
    this.scheduleSave(SAVE_DELAY_MS);
  }

  private update(change: (data: PlannerData) => PlannerData): void {
    this.data.update(change);
    this.markChanged();
  }

  // --- edits -------------------------------------------------------------------------

  /** Adds a product whose plan starts at the beginning of the given month. */
  addProduct(year: number, month: number): Product {
    const product: Product = {
      id: newId(),
      name: `Product ${this.products().length + 1}`,
      since: isoDate(year, month, 1),
      production: null,
      tonsPerLoad: null,
      balesPerLoad: null,
      targetStock: null,
      lbsPerBale: null,
      customer: '',
      hauler: '',
    };
    this.update((d) => ({ ...d, products: [...d.products, product] }));
    return product;
  }

  updateProduct(id: string, patch: Partial<Omit<Product, 'id'>>): void {
    this.update((d) => ({ ...d, products: d.products.map((p) => (p.id === id ? { ...p, ...patch } : p)) }));
  }

  removeProduct(id: string): void {
    this.update((d) => {
      const { [id]: _removed, ...counts } = d.counts;
      const { [id]: _removedHauls, ...hauled } = d.hauled;
      const { [id]: _removedSchedule, ...schedule } = d.schedule;
      return { ...d, products: d.products.filter((p) => p.id !== id), counts, hauled, schedule };
    });
  }

  /** Sets one day's working state; matching the Mon-Fri default clears the override. */
  setWorking(date: string, working: boolean, weekday: number): void {
    this.update((d) => {
      const workingDays = { ...d.workingDays };
      if (working === isDefaultWorkingDay(weekday)) delete workingDays[date];
      else workingDays[date] = working;
      return { ...d, workingDays };
    });
  }

  /** Records (or, with null, clears) a product's counted stock at the end of a day. */
  setCount(productId: string, date: string, quantity: Quantity | null): void {
    this.update((d) => {
      const forProduct = { ...(d.counts[productId] ?? {}) };
      if (quantity) forProduct[date] = quantity;
      else delete forProduct[date];
      return { ...d, counts: { ...d.counts, [productId]: forProduct } };
    });
  }

  /**
   * Adds the plant's commodities from the template, skipping any whose name
   * is already in use. Returns how many were added.
   */
  addCommodities(year: number, month: number): number {
    const taken = new Set(this.products().map((p) => p.name.trim().toLowerCase()));
    const since = isoDate(year, month, 1);
    const added: Product[] = PLANT_COMMODITIES.filter((c) => !taken.has(c.name.toLowerCase())).map((c) => ({
      id: newId(),
      name: c.name,
      since,
      production: c.balesPerDay === null ? null : { value: c.balesPerDay, unit: 'bales' },
      tonsPerLoad: c.tonsPerLoad,
      balesPerLoad: null,
      lbsPerBale: c.lbsPerBale,
      targetStock: null,
      customer: '',
      hauler: '',
    }));
    if (added.length) this.update((d) => ({ ...d, products: [...d.products, ...added] }));
    return added.length;
  }

  /**
   * Locks newly recalculated loads in place. Each product's locked days from
   * `from` up to `to` are replaced by its new schedule; earlier locked days
   * are kept as the record of what was booked.
   */
  applySchedule(schedules: Record<string, Record<string, number>>, from: string, to: string): void {
    this.update((d) => {
      const schedule = { ...d.schedule };
      for (const [productId, days] of Object.entries(schedules)) {
        const kept = Object.fromEntries(
          Object.entries(schedule[productId] ?? {}).filter(([date]) => date < from || date > to)
        );
        schedule[productId] = { ...kept, ...days };
      }
      return { ...d, schedule, recalculatedAt: new Date().toISOString() };
    });
  }

  /**
   * Sets a day's loads by hand (or, with null, hands the day back to the plan),
   * then re-plans the rest of that month for the product - locked, like a
   * recalculation - so later days absorb the change and stock still lands as
   * near target at month end as whole loads allow.
   */
  setDayLoads(productId: string, date: string, loads: number | null): void {
    this.setHauled(productId, date, loads);
    const product = this.products().find((p) => p.id === productId);
    if (!product) return;
    const from = nextDay(date);
    const monthEnd = isoDate(Number(date.slice(0, 4)), Number(date.slice(5, 7)), 0);
    if (from > monthEnd) return;
    const kept = Object.fromEntries(
      Object.entries(this.schedule()[productId] ?? {}).filter(([d]) => d < from || d > monthEnd)
    );
    const next = recalculateMonth(
      product,
      this.counts()[productId],
      this.workingDays(),
      this.hauled()[productId],
      kept,
      from
    );
    if (next) this.applySchedule({ [productId]: next }, from, monthEnd);
  }

  /** Records (or, with null, clears) a product's loads set by hand on a day. */
  private setHauled(productId: string, date: string, loads: number | null): void {
    this.update((d) => {
      const forProduct = { ...(d.hauled[productId] ?? {}) };
      if (loads === null) delete forProduct[date];
      else forProduct[date] = loads;
      return { ...d, hauled: { ...d.hauled, [productId]: forProduct } };
    });
  }

  /** Sets (or, with empty string, clears) the free-form comment for a calendar date. */
  setComment(date: string, text: string): void {
    if ((this.data().comments[date] ?? '') === text) return;
    this.update((d) => {
      const comments = { ...d.comments };
      if (text) comments[date] = text;
      else delete comments[date];
      return { ...d, comments };
    });
  }
}

/** Accepts a stored plan if it has the expected shape, filling any gaps. */
function normalise(raw: unknown): PlannerData | null {
  if (!raw || typeof raw !== 'object') return null;
  const plan = raw as Partial<PlannerData>;
  if (plan.version !== 2) return null;
  const rawComments = plan.comments && typeof plan.comments === 'object' ? plan.comments : {};
  const comments: Record<string, string> = {};
  for (const [date, value] of Object.entries(rawComments)) {
    if (typeof value === 'string' && value) comments[date] = value;
  }
  return {
    version: 2,
    // Products saved before a field existed get its blank value.
    products: Array.isArray(plan.products)
      ? plan.products.map((saved): Product => {
          // Daily limits and warehouse space were removed; drop them from older plans.
          const { maxLoadsPerDay: _limit, maxStock: _space, ...p } = saved as Partial<Product> & {
            maxLoadsPerDay?: unknown;
            maxStock?: unknown;
          };
          return { lbsPerBale: null, customer: '', hauler: '', ...p } as Product;
        })
      : [],
    workingDays: plan.workingDays && typeof plan.workingDays === 'object' ? plan.workingDays : {},
    counts: plan.counts && typeof plan.counts === 'object' ? plan.counts : {},
    comments,
    hauled: plan.hauled && typeof plan.hauled === 'object' ? plan.hauled : {},
    schedule: plan.schedule && typeof plan.schedule === 'object' ? plan.schedule : {},
    recalculatedAt: typeof plan.recalculatedAt === 'string' ? plan.recalculatedAt : null,
  };
}

/** The first version's browser-only data, converted, or null if there is none. */
function readLegacy(): PlannerData | null {
  interface LegacyProduct {
    id: string;
    name: string;
    tonsPerDay: number | null;
    tonsPerLoad: number | null;
    openingTons: number | null;
    targetTons: number | null;
  }
  try {
    const raw = localStorage.getItem(LEGACY_STORAGE_KEY);
    if (!raw) return null;
    const old = JSON.parse(raw) as { products?: LegacyProduct[]; overrides?: Record<string, boolean> };
    if (!old.products?.length) return null;

    // Old products started each month from an opening stock. Keep that as a
    // count on the last day of last month, so this month plans as before.
    const now = new Date();
    const since = isoDate(now.getFullYear(), now.getMonth(), 1);
    const lastMonthEnd = isoDate(now.getFullYear(), now.getMonth(), 0);
    const data = emptyPlannerData();
    data.workingDays = old.overrides ?? {};
    for (const p of old.products) {
      // A blank old target meant "hold the opening level".
      const target = p.targetTons ?? p.openingTons;
      data.products.push({
        id: p.id,
        name: p.name,
        since,
        production: p.tonsPerDay !== null ? { value: p.tonsPerDay, unit: 't' } : null,
        tonsPerLoad: p.tonsPerLoad,
        balesPerLoad: null,
        targetStock: target ? { value: target, unit: 't' } : null,
        lbsPerBale: null,
        customer: '',
        hauler: '',
      });
      if (p.openingTons) data.counts[p.id] = { [lastMonthEnd]: { value: p.openingTons, unit: 't' } };
    }
    return data;
  } catch {
    return null;
  }
}

function forgetLegacy(): void {
  try {
    localStorage.removeItem(LEGACY_STORAGE_KEY);
  } catch {
    /* nothing stored */
  }
}

function nextDay(iso: string): string {
  const [y, m, d] = iso.split('-').map(Number);
  return isoDate(y, m - 1, d + 1);
}

/** Today in the browser's time zone, as YYYY-MM-DD. */
function localDate(): string {
  const now = new Date();
  return isoDate(now.getFullYear(), now.getMonth(), now.getDate());
}

function newId(): string {
  // randomUUID needs a secure context; fine on the site and on localhost.
  return typeof crypto?.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : 'Something went wrong.';
}
