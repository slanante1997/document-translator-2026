/**
 * Load scheduling, as plain functions with no Angular in them, so the rules
 * are easy to read, test and grow.
 *
 * Everything is worked out in truckloads. Tons and bales are both just ways of
 * writing a quantity down: 50 t at 25 t/load and 40 bales at 20 bales/load are
 * both two loads. So a product with only tonnage figures, only bale counts, or
 * both, plans the same way, and the two units can be mixed freely.
 *
 * The rule: on every working day the plant produces its daily average. On
 * weekday working days (Mon-Fri), every full truckload above the target stock
 * ships, up to the optional daily limit. Weekend make-up days (Sat-Sun marked
 * working) run production only — no haulers are scheduled, so the stock
 * produced waits for the next weekday shipping day. Stock therefore never falls
 * below target and, unless the limit or a weekend make-up day holds stock,
 * never sits more than one load above it. Loads come out as evenly as whole
 * trucks allow: 60 t/day in 25 t loads ships 2, 2, 3, 2, 3, ...
 *
 * The plan runs continuously from the product's start date, across months.
 * A stock count replaces the projected stock at the end of its day, and every
 * later day is worked out from it - which is how missed loads get caught up.
 */

export type Unit = 't' | 'bales';

export interface Quantity {
  value: number;
  unit: Unit;
}

export interface Product {
  id: string;
  name: string;
  /** ISO date the plan starts from, with an empty warehouse unless counted. */
  since: string;
  /** Average produced per working day. */
  production: Quantity | null;
  tonsPerLoad: number | null;
  balesPerLoad: number | null;
  /** Stock to keep on hand; blank means none. */
  targetStock: Quantity | null;
  /** Most loads hauled in one day; blank means no limit. */
  maxLoadsPerDay: number | null;
}

/** Working days set by hand, keyed by ISO date. Anything absent follows Mon-Fri. */
export type DayOverrides = Record<string, boolean>;

/** Counted stock at the end of a day, by product id, then ISO date. */
export type StockCounts = Record<string, Record<string, Quantity>>;

/** Free-form note attached to a calendar date, keyed by ISO date. */
export type DayComments = Record<string, string>;

/** Everything the planner saves. */
export interface PlannerData {
  version: 2;
  products: Product[];
  workingDays: DayOverrides;
  counts: StockCounts;
  comments: DayComments;
}

export interface CalendarDay {
  /** ISO date, e.g. 2026-12-24. */
  date: string;
  day: number;
  /** 0 = Monday ... 6 = Sunday. */
  weekday: number;
  /** True on Saturday and Sunday. */
  weekend: boolean;
  /** True when the plant produces on this day (Mon-Fri by default, or overridden). */
  working: boolean;
  /** True when haulers run (weekday working days only; never on weekend make-up days). */
  hauling: boolean;
  /** True when `working` differs from the Mon-Fri default. */
  overridden: boolean;
}

export interface DayPlan {
  date: string;
  /** False before the product's plan starts. */
  planned: boolean;
  working: boolean;
  /** True when haulers run on this day (false on days off and weekend make-up days). */
  hauling: boolean;
  loads: number;
  /** Stock at the end of the day, in loads: the count if there is one. */
  closingLoads: number;
  /** The end-of-day stock is a count, not a projection. */
  counted: boolean;
  /** The daily limit kept some full loads back today. */
  capped: boolean;
  /** How many full loads the daily limit kept back. */
  heldLoads: number;
}

export interface ProductPlan {
  product: Product;
  /** One entry per day of the requested month. */
  days: DayPlan[];
  /** Production per working day, in loads. */
  perDayLoads: number;
  /** Target stock, in loads. */
  targetLoads: number;
  workingDays: number;
  /** Working days on which haulers run (excludes weekend make-up days). */
  haulingDays: number;
  producedLoads: number;
  loads: number;
  openingLoads: number;
  closingLoads: number;
  minLoads: number;
  maxLoads: number;
  /** Things the user should fix, e.g. a count in bales with no bales per load. */
  issues: string[];
}

/** Guards against 74.99999 t counting as less than three 25 t loads. */
const EPSILON = 1e-9;
const DAY_MS = 86_400_000;

export const WEEKDAY_NAMES = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

export function emptyPlannerData(): PlannerData {
  return { version: 2, products: [], workingDays: {}, counts: {}, comments: {} };
}

// --- dates ------------------------------------------------------------------------
// Dates are handled in UTC so daylight-saving changes never skip or repeat a day.

export function isoDate(year: number, month: number, day: number): string {
  return new Date(Date.UTC(year, month, day)).toISOString().slice(0, 10);
}

function parseIso(date: string): number {
  const [y, m, d] = date.split('-').map(Number);
  return Date.UTC(y, m - 1, d);
}

/** 0 = Monday ... 6 = Sunday. */
function weekdayOf(ms: number): number {
  return (new Date(ms).getUTCDay() + 6) % 7;
}

export function isDefaultWorkingDay(weekday: number): boolean {
  return weekday < 5;
}

/** Every day of a month (0-based `month`), with working days resolved. */
export function monthDays(year: number, month: number, overrides: DayOverrides): CalendarDay[] {
  const count = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const days: CalendarDay[] = [];
  for (let day = 1; day <= count; day++) {
    const ms = Date.UTC(year, month, day);
    const date = isoDate(year, month, day);
    const weekday = weekdayOf(ms);
    const standard = isDefaultWorkingDay(weekday);
    const working = overrides[date] ?? standard;
    const weekend = !standard;
    const hauling = working && standard;
    days.push({ date, day, weekday, weekend, working, hauling, overridden: working !== standard });
  }
  return days;
}

// --- units ------------------------------------------------------------------------

/** How big one load is in `unit`, or null if the product does not say. */
export function loadSize(product: Product, unit: Unit): number | null {
  const size = unit === 't' ? product.tonsPerLoad : product.balesPerLoad;
  return positive(size) ? size : null;
}

/** The units this product's quantities can be entered or shown in. */
export function unitsFor(product: Product): Unit[] {
  return (['t', 'bales'] as const).filter((u) => loadSize(product, u) !== null);
}

export function toLoads(quantity: Quantity, product: Product): number | null {
  const size = loadSize(product, quantity.unit);
  return size === null ? null : quantity.value / size;
}

/** Converts loads to `unit`, falling back to the other unit if `unit` has no load size. */
export function fromLoads(loads: number, product: Product, unit: Unit): Quantity | null {
  for (const u of [unit, unit === 't' ? 'bales' : 't'] as const) {
    const size = loadSize(product, u);
    if (size !== null) return { value: loads * size, unit: u };
  }
  return null;
}

/** Why a product cannot be planned yet, or null if it can. */
export function missingInput(product: Product): string | null {
  if (!product.production || !(product.production.value > 0)) return 'Enter the average production per day.';
  if (loadSize(product, product.production.unit) === null) {
    return product.production.unit === 't'
      ? 'Enter tons per load, or give production in bales.'
      : 'Enter bales per load, or give production in tons.';
  }
  return null;
}

// --- planning ---------------------------------------------------------------------

/**
 * Schedules one product, running the plan from its start through the end of
 * the requested month so that earlier counts carry forward. Returns null if
 * the product is missing its rates.
 */
export function planProduct(
  product: Product,
  counts: Record<string, Quantity> | undefined,
  overrides: DayOverrides,
  year: number,
  month: number
): ProductPlan | null {
  if (missingInput(product)) return null;
  const issues: string[] = [];

  const perDay = toLoads(product.production!, product)!;
  let target = 0;
  if (product.targetStock) {
    const t = toLoads(product.targetStock, product);
    if (t === null) issues.push(`Target stock is in ${product.targetStock.unit}, but there is no ${product.targetStock.unit} per load.`);
    else target = Math.max(0, t);
  }
  const cap = positive(product.maxLoadsPerDay) ? Math.floor(product.maxLoadsPerDay!) : Infinity;

  // Counts converted to loads, dropping any that cannot be.
  const counted = new Map<string, number>();
  for (const [date, q] of Object.entries(counts ?? {})) {
    const loads = toLoads(q, product);
    if (loads === null) issues.push(`The count on ${date} is in ${q.unit}, but there is no ${q.unit} per load.`);
    else counted.set(date, Math.max(0, loads));
  }

  const monthStart = Date.UTC(year, month, 1);
  const monthEnd = Date.UTC(year, month + 1, 0);
  // Start at the earlier of the product's start and its first count.
  const firstCount = [...counted.keys()].sort()[0];
  const start = Math.min(parseIso(product.since), firstCount ? parseIso(firstCount) : Infinity);

  const days: DayPlan[] = [];
  let stock = 0;
  let openingLoads = 0;

  for (let ms = Math.min(start, monthStart); ms <= monthEnd; ms += DAY_MS) {
    const date = new Date(ms).toISOString().slice(0, 10);
    const inMonth = ms >= monthStart;
    if (ms === monthStart) openingLoads = stock;

    if (ms < start) {
      if (inMonth) {
        days.push({
          date,
          planned: false,
          working: false,
          hauling: false,
          loads: 0,
          closingLoads: 0,
          counted: false,
          capped: false,
          heldLoads: 0,
        });
      }
      continue;
    }

    const standard = isDefaultWorkingDay(weekdayOf(ms));
    const working = overrides[date] ?? standard;
    // Weekend make-up days run production only; haulers are never scheduled on Sat/Sun.
    const hauling = working && standard;
    let loads = 0;
    let held = 0;
    if (working) {
      const available = stock + perDay;
      if (hauling) {
        const full = Math.max(0, Math.floor(available - target + EPSILON));
        loads = Math.min(full, cap);
        held = full - loads;
        // Snap rounding dust (60/25 - 2.4 is not exactly 0) so it never shows as "-0".
        stock = Math.max(0, available - loads);
      } else {
        stock = available;
      }
      if (stock < EPSILON) stock = 0;
    }

    const count = counted.get(date);
    if (count !== undefined) stock = count;

    if (inMonth) {
      days.push({
        date,
        planned: true,
        working,
        hauling,
        loads,
        closingLoads: stock,
        counted: count !== undefined,
        capped: held > 0,
        heldLoads: held,
      });
    }
  }

  const live = days.filter((d) => d.planned);
  const closing = live.map((d) => d.closingLoads);
  return {
    product,
    perDayLoads: perDay,
    targetLoads: target,
    days,
    workingDays: live.filter((d) => d.working).length,
    haulingDays: live.filter((d) => d.hauling).length,
    producedLoads: live.filter((d) => d.working).length * perDay,
    loads: live.reduce((sum, d) => sum + d.loads, 0),
    openingLoads,
    closingLoads: closing.length ? closing[closing.length - 1] : 0,
    minLoads: closing.length ? Math.min(openingLoads, ...closing) : 0,
    maxLoads: closing.length ? Math.max(openingLoads, ...closing) : 0,
    issues,
  };
}

/** The month as CSV, one row per day, for Excel. Stock is shown in `unit` where possible. */
export function planCsv(
  days: CalendarDay[],
  plans: ProductPlan[],
  unit: Unit,
  comments: DayComments = {}
): string {
  const header = ['Date', 'Day', 'Working'];
  for (const plan of plans) {
    const shown = fromLoads(0, plan.product, unit)?.unit ?? unit;
    header.push(`${plan.product.name} loads`, `${plan.product.name} stock (${shown})`, `${plan.product.name} counted`);
  }
  header.push('Total loads', 'Comment');

  const rows = days.map((day, i) => {
    const workingLabel = day.working ? (day.hauling ? 'Yes' : 'Make-up (prod only)') : 'No';
    const row: Array<string | number> = [day.date, WEEKDAY_NAMES[day.weekday], workingLabel];
    let total = 0;
    for (const plan of plans) {
      const d = plan.days[i];
      if (!d.planned) {
        row.push('', '', '');
        continue;
      }
      const stock = fromLoads(d.closingLoads, plan.product, unit);
      row.push(d.loads, stock ? Math.round(stock.value * 10) / 10 : '', d.counted ? 'Yes' : '');
      total += d.loads;
    }
    row.push(total, comments[day.date] ?? '');
    return row;
  });

  return [header, ...rows].map((row) => row.map(csvCell).join(',')).join('\r\n');
}

function positive(n: number | null | undefined): n is number {
  return typeof n === 'number' && Number.isFinite(n) && n > 0;
}

function csvCell(value: string | number): string {
  const text = String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}
