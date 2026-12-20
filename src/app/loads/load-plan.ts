/**
 * Load scheduling, as plain functions with no Angular in them, so the rules
 * are easy to read, test and grow.
 *
 * The rule: on every working day the plant produces a product's average daily
 * tonnage, then every full truckload above that day's target stock ships.
 * Stock therefore never falls below target (no shorts) and never sits more
 * than one load above it (no pile-up), and the loads come out as evenly as
 * whole trucks allow: 60 t/day in 25 t loads ships 2, 2, 3, 2, 3, ...
 *
 * When the month-end target differs from the opening stock, the target moves
 * in a straight line across the month's working days, so a build-up or
 * draw-down is spread out instead of landing on day one.
 */

export interface Product {
  id: string;
  name: string;
  /** Average tons produced per working day. */
  tonsPerDay: number | null;
  /** Average tons hauled per truckload. */
  tonsPerLoad: number | null;
  /** Tons in the warehouse at the start of the month; blank means none. */
  openingTons: number | null;
  /** Tons to hold at month end; blank keeps the opening level. */
  targetTons: number | null;
}

/** Working days set by hand, keyed by ISO date. Anything absent follows Mon-Fri. */
export type DayOverrides = Record<string, boolean>;

export interface CalendarDay {
  /** ISO date, e.g. 2026-12-24. */
  date: string;
  day: number;
  /** 0 = Monday ... 6 = Sunday. */
  weekday: number;
  working: boolean;
  /** True when `working` differs from the Mon-Fri default. */
  overridden: boolean;
}

export interface DayPlan {
  date: string;
  working: boolean;
  producedTons: number;
  loads: number;
  shippedTons: number;
  /** Stock left in the warehouse at the end of the day, after shipping. */
  closingTons: number;
}

export interface ProductPlan {
  product: Product;
  days: DayPlan[];
  workingDays: number;
  producedTons: number;
  loads: number;
  shippedTons: number;
  openingTons: number;
  closingTons: number;
  minTons: number;
  maxTons: number;
}

/** Guards against 74.99999 t counting as less than three 25 t loads. */
const EPSILON = 1e-9;

export function isoDate(year: number, month: number, day: number): string {
  return `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

export function isDefaultWorkingDay(weekday: number): boolean {
  return weekday < 5;
}

/** Every day of a month (0-based `month`), with working days resolved. */
export function monthDays(year: number, month: number, overrides: DayOverrides): CalendarDay[] {
  const count = new Date(year, month + 1, 0).getDate();
  const days: CalendarDay[] = [];
  for (let day = 1; day <= count; day++) {
    const date = isoDate(year, month, day);
    // getDay() is 0 = Sunday; shift so the week starts on Monday.
    const weekday = (new Date(year, month, day).getDay() + 6) % 7;
    const standard = isDefaultWorkingDay(weekday);
    const working = overrides[date] ?? standard;
    days.push({ date, day, weekday, working, overridden: working !== standard });
  }
  return days;
}

/** A product needs both rates before it can be planned. */
export function isPlannable(product: Product): boolean {
  return positive(product.tonsPerDay) && positive(product.tonsPerLoad);
}

/** Schedules one product over a month, or null if it is missing its rates. */
export function planProduct(product: Product, days: CalendarDay[]): ProductPlan | null {
  if (!isPlannable(product)) return null;
  const perDay = product.tonsPerDay!;
  const perLoad = product.tonsPerLoad!;
  const opening = Math.max(0, product.openingTons ?? 0);
  const target = Math.max(0, product.targetTons ?? opening);

  const workingDays = days.filter((d) => d.working).length;
  let stock = opening;
  let worked = 0;
  let minTons = opening;
  let maxTons = opening;

  const planned = days.map((day): DayPlan => {
    if (!day.working) {
      return { date: day.date, working: false, producedTons: 0, loads: 0, shippedTons: 0, closingTons: stock };
    }

    worked++;
    const targetToday = opening + ((target - opening) * worked) / workingDays;
    const available = stock + perDay;
    const loads = Math.max(0, Math.floor((available - targetToday) / perLoad + EPSILON));
    stock = available - loads * perLoad;
    minTons = Math.min(minTons, stock);
    maxTons = Math.max(maxTons, stock);

    return {
      date: day.date,
      working: true,
      producedTons: perDay,
      loads,
      shippedTons: loads * perLoad,
      closingTons: stock,
    };
  });

  const loads = planned.reduce((sum, d) => sum + d.loads, 0);
  return {
    product,
    days: planned,
    workingDays,
    producedTons: perDay * workingDays,
    loads,
    shippedTons: loads * perLoad,
    openingTons: opening,
    closingTons: stock,
    minTons,
    maxTons,
  };
}

/** The month as CSV, one row per day, for Excel. */
export function planCsv(days: CalendarDay[], plans: ProductPlan[]): string {
  const header = ['Date', 'Day', 'Working'];
  for (const plan of plans) {
    header.push(`${plan.product.name} loads`, `${plan.product.name} stock (t)`);
  }
  header.push('Total loads');

  const rows = days.map((day, i) => {
    const row: Array<string | number> = [day.date, WEEKDAY_NAMES[day.weekday], day.working ? 'Yes' : 'No'];
    let total = 0;
    for (const plan of plans) {
      const d = plan.days[i];
      row.push(d.loads, round(d.closingTons));
      total += d.loads;
    }
    row.push(total);
    return row;
  });

  return [header, ...rows].map((row) => row.map(csvCell).join(',')).join('\r\n');
}

export const WEEKDAY_NAMES = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

function positive(n: number | null): boolean {
  return n !== null && Number.isFinite(n) && n > 0;
}

function round(n: number): number {
  return Math.round(n * 10) / 10;
}

function csvCell(value: string | number): string {
  const text = String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}
