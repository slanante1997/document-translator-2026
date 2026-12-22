import {
  Component,
  ElementRef,
  HostListener,
  computed,
  effect,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import {
  WEEKDAY_NAMES,
  daysToMakeLoad,
  derivedLoadSize,
  fromLoads,
  isoDate,
  loadListCsv,
  missingInput,
  monthDays,
  planCsv,
  planProduct,
  recalculateMonth,
  loadSize,
  toLoads,
  unitsFor,
  type CalendarDay,
  type Product,
  type ProductPlan,
  type Quantity,
  type Unit,
} from './load-plan';
import { FilesComponent } from '../files.component';
import { ExcelExtractorComponent } from './excel-extractor.component';
import { LoadPlanStore, type SaveState } from './load-plan.store';
import { StockChartComponent, type ChartPoint } from './stock-chart.component';
import { RecalcPanelComponent } from './recalc-panel.component';
import { StockpilePanelComponent, type StockStatus, type StockTile } from './stockpile-panel.component';

/** Truck pips drawn in a calendar day before switching to "+n". */
const MAX_PIPS = 8;

/** Shows every product's loads summed per day. */
const ALL = 'all';

/** Per-viewer display preference; harmless if storage is unavailable. */
const UNIT_STORAGE = 'loads.displayUnit';

const STATUS_LABELS: Record<SaveState, string> = {
  saved: 'Saved',
  dirty: 'Unsaved changes',
  saving: 'Saving…',
  failed: 'Not saved',
  conflict: 'Not saved',
};

type NumberField = 'tonsPerLoad' | 'balesPerLoad' | 'lbsPerBale' | 'maxLoadsPerDay';
type TextField = 'customer' | 'hauler';
type QuantityField = 'production' | 'targetStock' | 'maxStock';

interface Cell {
  day: CalendarDay;
  isToday: boolean;
  /** Loads for the selected product, or the total across products. */
  loads: number;
  /** End-of-day stock for a single product, formatted. */
  stock: string | null;
  counted: boolean;
  capped: boolean;
  /** Before the product's plan starts. */
  unplanned: boolean;
  /** Weekend working day: production runs, no haulers scheduled. */
  makeUp: boolean;
  /** Per-date user comment. */
  comment: string;
  /** Per-product loads; only in the all-products view. */
  breakdown: Array<{ name: string; loads: number }>;
  /** Loads planned but recorded as not hauled. */
  missed: number;
  /** Truck pips: filled for loads leaving, hollow for loads the limit held back, grey for missed. */
  pips: Array<'out' | 'held' | 'missed'>;
  morePips: number;
  /** End-of-day stock along the product's meter scale, 0-100; null in the all view. */
  stockPct: number | null;
  /** End-of-day stock is over the warehouse limit (any product, in the all view). */
  overCapacity: boolean;
}

/** One product's line in the day panel. */
interface DayEntry {
  product: Product;
  units: Unit[];
  planned: boolean;
  /** The planned loads come from a recalculation. */
  locked: boolean;
  /** What the plan would ship today, before any recorded haul. */
  plannedLoads: number;
  /** Loads recorded as hauled, or null. */
  actualLoads: number | null;
  stock: string | null;
  count: Quantity | null;
  /** The count restated in the other unit and in loads, e.g. "= 260.3 t · 8.6 loads". */
  countEquivalent: string | null;
}

const wholeNumber = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 });
const oneDecimal = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });

/**
 * Plans truckloads out of the plant, month by month, with stock carried
 * across months.
 *
 * Products and their rates are entered above the calendar. Clicking a day
 * opens a panel to mark it working or off and to record counted stock, which
 * re-plans every day after it. The scheduling itself lives in load-plan.ts;
 * saving lives in load-plan.store.ts.
 */
@Component({
  selector: 'app-loads-page',
  imports: [StockpilePanelComponent, StockChartComponent, ExcelExtractorComponent, FilesComponent, RecalcPanelComponent],
  templateUrl: './loads-page.component.html',
  styleUrl: './loads-page.component.css',
})
export class LoadsPageComponent {
  readonly store = inject(LoadPlanStore);
  private readonly dialog = viewChild<ElementRef<HTMLDialogElement>>('dayDialog');

  readonly weekdayNames = WEEKDAY_NAMES;
  readonly products = this.store.products;
  readonly statusLabel = computed(() => STATUS_LABELS[this.store.saveState()]);

  private readonly today = new Date();
  readonly todayIso = isoDate(this.today.getFullYear(), this.today.getMonth(), this.today.getDate());

  readonly password = signal('');
  readonly unlocking = signal(false);

  readonly year = signal(this.today.getFullYear());
  readonly month = signal(this.today.getMonth());
  readonly selected = signal<string>(ALL);
  readonly unit = signal<Unit>(readUnit());
  /** The day open in the day panel. */
  readonly openDate = signal<string | null>(null);

  readonly monthLabel = computed(() =>
    new Date(this.year(), this.month(), 1).toLocaleDateString(undefined, { month: 'long', year: 'numeric' })
  );

  readonly days = computed(() => monthDays(this.year(), this.month(), this.store.workingDays()));

  /** Plans by product id; null for a product still missing its rates. */
  readonly plans = computed(() => {
    const counts = this.store.counts();
    const hauled = this.store.hauled();
    const schedule = this.store.schedule();
    const overrides = this.store.workingDays();
    const year = this.year();
    const month = this.month();
    return new Map(
      this.products().map(
        (p) => [p.id, planProduct(p, counts[p.id], overrides, year, month, hauled[p.id], schedule[p.id])] as const
      )
    );
  });

  readonly readyPlans = computed(() =>
    [...this.plans().values()].filter((plan): plan is ProductPlan => plan !== null)
  );

  readonly isAll = computed(() => this.selected() === ALL);
  readonly selectedProduct = computed(() => this.products().find((p) => p.id === this.selected()) ?? null);
  /** The selected product's plan, or null in the all-products view or while incomplete. */
  readonly plan = computed(() => this.plans().get(this.selected()) ?? null);
  readonly hasPlan = computed(() => !!this.plan() || (this.isAll() && this.readyPlans().length > 0));

  readonly issues = computed(() => (this.isAll() ? this.readyPlans() : this.plan() ? [this.plan()!] : []).flatMap(
    (p) => p.issues.map((issue) => (this.isAll() ? `${p.product.name}: ${issue}` : issue))
  ));

  readonly cells = computed((): Array<Cell | null> => {
    const days = this.days();
    const plan = this.plan();
    const all = this.isAll() ? this.readyPlans() : [];
    const comments = this.store.comments();

    const cells: Array<Cell | null> = Array(days[0].weekday).fill(null);
    const scaleMax = plan ? meterScale(plan) : 1;
    days.forEach((day, i) => {
      const d = plan?.days[i];
      const breakdown = all
        .map((p) => ({ name: p.product.name, loads: p.days[i].loads }))
        .filter((b) => b.loads > 0);
      const loads = d ? d.loads : breakdown.reduce((sum, b) => sum + b.loads, 0);
      const held = d ? d.heldLoads : all.reduce((sum, p) => sum + p.days[i].heldLoads, 0);
      const missed = d ? d.missedLoads : all.reduce((sum, p) => sum + p.days[i].missedLoads, 0);
      const pips: Array<'out' | 'held' | 'missed'> = [
        ...Array<'out'>(Math.min(loads, MAX_PIPS)).fill('out'),
        ...Array<'missed'>(Math.max(0, Math.min(missed, MAX_PIPS - loads))).fill('missed'),
      ];
      pips.push(...Array<'held'>(Math.max(0, Math.min(held, MAX_PIPS - pips.length))).fill('held'));
      cells.push({
        day,
        isToday: day.date === this.todayIso,
        loads,
        stock: d?.planned ? this.formatStock(d.closingLoads, plan!.product) : null,
        counted: d ? d.counted : all.some((p) => p.days[i].counted),
        capped: held > 0,
        unplanned: d ? !d.planned : false,
        makeUp: day.working && !day.hauling,
        comment: comments[day.date] ?? '',
        breakdown,
        pips,
        missed,
        morePips: loads + missed + held - pips.length,
        stockPct: d?.planned ? pct(d.closingLoads, scaleMax) : null,
        overCapacity: d ? d.overCapacity : all.some((p) => p.days[i].overCapacity),
      });
    });
    while (cells.length % 7) cells.push(null);
    return cells;
  });

  readonly workingDays = computed(() => this.days().filter((d) => d.working).length);
  readonly haulingDays = computed(() => this.days().filter((d) => d.hauling).length);

  /** Totals for the all-products view. */
  readonly totals = computed(() => {
    const plans = this.readyPlans();
    const perDay = this.days().map((_, i) => plans.reduce((sum, p) => sum + p.days[i].loads, 0));
    return { loads: perDay.reduce((a, b) => a + b, 0), busiest: Math.max(0, ...perDay) };
  });

  readonly hasOverrides = computed(() => this.days().some((d) => d.overridden));

  /** Months that have ended cannot be re-planned. */
  readonly canRecalculate = computed(() => this.days()[this.days().length - 1].date >= this.todayIso);

  /**
   * Whether this month's loads are locked, and how far the locked schedule has
   * drifted from what a recalculation would give now (null for past months).
   */
  readonly lockState = computed(() => {
    if (!this.canRecalculate()) return null;
    const from = this.isThisMonth() ? this.todayIso : this.days()[0].date;
    const to = this.days()[this.days().length - 1].date;
    const schedule = this.store.schedule();
    const counts = this.store.counts();
    const hauled = this.store.hauled();
    const overrides = this.store.workingDays();
    let lockedProducts = 0;
    let unlockedProducts = 0;
    let changedDays = 0;
    for (const plan of this.readyPlans()) {
      const id = plan.product.id;
      const locked = schedule[id] ?? {};
      const inRange = Object.keys(locked).filter((d) => d >= from && d <= to);
      if (!inRange.length) {
        unlockedProducts++;
        continue;
      }
      lockedProducts++;
      const kept = Object.fromEntries(Object.entries(locked).filter(([d]) => d < from || d > to));
      const fresh = recalculateMonth(plan.product, counts[id], overrides, hauled[id], kept, from) ?? {};
      for (const [date, loads] of Object.entries(fresh)) {
        if ((locked[date] ?? 0) !== loads) changedDays++;
      }
    }
    const at = this.store.recalculatedAt();
    return {
      locked: lockedProducts > 0,
      unlockedProducts,
      changedDays,
      at: at ? new Date(at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '',
    };
  });

  /**
   * The day the warehouse cards read stock for: today while viewing this
   * month, otherwise the month's last day.
   */
  readonly asOfIndex = computed(() => {
    const today = this.days().findIndex((d) => d.date === this.todayIso);
    return today === -1 ? this.days().length - 1 : today;
  });

  readonly tiles = computed((): StockTile[] => {
    const i = this.asOfIndex();
    const day = this.days()[i];
    const asOf = new Date(`${day.date}T12:00:00`).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });

    return this.readyPlans().map((plan) => {
      const d = plan.days[i];
      const stock = d.planned ? d.closingLoads : 0;
      const scaleMax = meterScale(plan);
      const hauled = plan.haulingDays ? plan.loads / plan.haulingDays : 0;
      const flowMax = Math.max(plan.perDayLoads, hauled) * 1.1 || 1;
      const capacity = plan.capacityLoads;
      // The first day from here on that ends over the limit, this month.
      const overFrom = plan.days.slice(i).find((x) => x.overCapacity)?.date ?? null;
      return {
        id: plan.product.id,
        name: plan.product.name || 'Untitled',
        status: stockStatus(stock, plan.targetLoads, d.planned && d.overCapacity),
        asOf,
        stock: d.planned ? this.formatStock(stock, plan.product) : '—',
        stockPct: pct(stock, scaleMax),
        target: plan.targetLoads > 0 ? this.formatStock(plan.targetLoads, plan.product) : null,
        targetPct: plan.targetLoads > 0 ? pct(plan.targetLoads, scaleMax) : null,
        made: this.formatRate(plan.perDayLoads, plan.product),
        madePct: pct(plan.perDayLoads, flowMax),
        hauled: this.formatRate(hauled, plan.product),
        hauledPct: pct(hauled, flowMax),
        loadsToday: d.planned ? d.loads : null,
        dayOff: d.planned && !d.working,
        productionOnly: d.planned && d.working && !d.hauling,
        heldLoads: d.planned ? d.heldLoads : 0,
        missedLoads: plan.missedLoads,
        capacity: capacity !== null ? this.formatStock(capacity, plan.product) : null,
        capacityPct: capacity !== null ? pct(capacity, scaleMax) : null,
        overFrom: overFrom && !(d.planned && d.overCapacity) ? shortDate(overFrom) : null,
        route: [plan.product.customer, plan.product.hauler].filter(Boolean).join(' via '),
        perLoad: this.perLoad(plan.product),
        daysToLoad: this.formatDays(1 / plan.perDayLoads),
      };
    });
  });

  /** The selected product's month, for the stock chart. */
  readonly chart = computed(() => {
    const plan = this.plan();
    if (!plan) return null;
    let unit = this.unit() as string;
    const points = plan.days.map((d): ChartPoint => {
      const q = d.planned ? fromLoads(d.closingLoads, plan.product, this.unit()) : null;
      if (q) unit = q.unit;
      return {
        date: d.date,
        label: new Date(`${d.date}T12:00:00`).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' }),
        value: q ? q.value : null,
        loads: d.loads,
        working: d.working,
        hauling: d.hauling,
        counted: d.counted,
      };
    });
    const target = plan.targetLoads > 0 ? fromLoads(plan.targetLoads, plan.product, this.unit())?.value ?? null : null;
    const capacity = plan.capacityLoads !== null ? fromLoads(plan.capacityLoads, plan.product, this.unit())?.value ?? null : null;
    return { points, target, capacity, unit };
  });

  /** Product settings start folded once every product is complete. */
  readonly settingsOpen = computed(() => !this.products().length || this.products().some((p) => !!missingInput(p)));

  /** The day panel's contents. */
  readonly openDay = computed(() => {
    const date = this.openDate();
    const i = this.days().findIndex((d) => d.date === date);
    if (i === -1) return null;
    const day = this.days()[i];
    const shown = this.isAll() ? this.products() : this.products().filter((p) => p.id === this.selected());

    const entries = shown.map((product): DayEntry => {
      const d = this.plans().get(product.id)?.days[i];
      const count = this.store.counts()[product.id]?.[day.date] ?? null;
      return {
        product,
        units: unitsFor(product),
        planned: !!d?.planned,
        plannedLoads: d?.plannedLoads ?? 0,
        locked: !!d?.locked,
        actualLoads: d?.actualLoads ?? null,
        stock: d?.planned ? this.formatStock(d.closingLoads, product) : null,
        count,
        countEquivalent: count ? this.equivalent(count, product) : null,
      };
    });
    const label = new Date(`${day.date}T12:00:00`).toLocaleDateString(undefined, {
      weekday: 'long',
      month: 'long',
      day: 'numeric',
      year: 'numeric',
    });
    return { day, label, entries, comment: this.store.comments()[day.date] ?? '' };
  });

  constructor() {
    // A deleted product cannot stay selected.
    effect(() => {
      const id = this.selected();
      if (id !== ALL && !this.products().some((p) => p.id === id)) this.selected.set(ALL);
    });
    effect(() => writeUnit(this.unit()));
  }

  // --- lock ------------------------------------------------------------------------

  onPasswordInput(event: Event): void {
    this.password.set((event.target as HTMLInputElement).value);
    this.store.error.set(null);
  }

  async unlock(event: Event): Promise<void> {
    event.preventDefault();
    const attempt = this.password();
    if (!attempt || this.unlocking()) return;
    this.unlocking.set(true);
    const ok = await this.store.unlock(attempt);
    this.unlocking.set(false);
    if (ok) this.password.set('');
  }

  // --- month -----------------------------------------------------------------------

  shiftMonth(delta: number): void {
    const d = new Date(this.year(), this.month() + delta, 1);
    this.year.set(d.getFullYear());
    this.month.set(d.getMonth());
  }

  thisMonth(): void {
    this.year.set(this.today.getFullYear());
    this.month.set(this.today.getMonth());
  }

  isThisMonth(): boolean {
    return this.year() === this.today.getFullYear() && this.month() === this.today.getMonth();
  }

  /** Puts every day of the visible month back to Mon-Fri. */
  resetMonth(): void {
    for (const day of this.days()) {
      if (day.overridden) this.store.setWorking(day.date, !day.working, day.weekday);
    }
  }

  // --- day panel -------------------------------------------------------------------

  openDayPanel(day: CalendarDay): void {
    this.openDate.set(day.date);
    this.dialog()?.nativeElement.showModal();
  }

  closeDayPanel(): void {
    this.dialog()?.nativeElement.close();
  }

  /** Clicking the dimmed backdrop (the dialog element itself) closes it. */
  onDialogClick(event: MouseEvent): void {
    if (event.target === this.dialog()?.nativeElement) this.closeDayPanel();
  }

  setWorking(day: CalendarDay, event: Event): void {
    this.store.setWorking(day.date, (event.target as HTMLInputElement).checked, day.weekday);
  }

  /** Blank clears the count. */
  setCount(entry: DayEntry, date: string, event: Event): void {
    const value = parseNumber((event.target as HTMLInputElement).value);
    this.store.setCount(entry.product.id, date, value === null ? null : { value, unit: this.countUnit(entry) });
  }

  setCountUnit(entry: DayEntry, date: string, event: Event): void {
    const unit = (event.target as HTMLSelectElement).value as Unit;
    if (entry.count) this.store.setCount(entry.product.id, date, { ...entry.count, unit });
    else this.pendingUnits.set(entry.product.id, unit);
  }

  clearCount(entry: DayEntry, date: string): void {
    this.store.setCount(entry.product.id, date, null);
  }

  /** Blank goes back to the plan. Whole trucks only. */
  setHauled(entry: DayEntry, date: string, event: Event): void {
    const value = parseNumber((event.target as HTMLInputElement).value);
    this.store.setHauled(entry.product.id, date, value === null ? null : Math.round(value));
  }

  /** Records that the day went exactly as planned, for every product shown that has no record yet. */
  markAsPlanned(entries: DayEntry[], date: string): void {
    for (const e of entries) {
      if (e.planned && e.actualLoads === null) this.store.setHauled(e.product.id, date, e.plannedLoads);
    }
  }

  /** Opens today in the day panel with every product, ready for the daily count. */
  countToday(): void {
    this.thisMonth();
    this.selected.set('all');
    const today = this.days().find((d) => d.date === this.todayIso);
    if (today) this.openDayPanel(today);
  }

  setComment(date: string, event: Event): void {
    this.store.setComment(date, (event.target as HTMLTextAreaElement).value);
  }

  trimComment(date: string, event: Event): void {
    const value = (event.target as HTMLTextAreaElement).value;
    if (!value.trim()) this.store.setComment(date, '');
  }

  /** A unit picked before any value was typed. */
  private readonly pendingUnits = new Map<string, Unit>();

  /** The unit a count is entered in: its own, else the last picked, else the display unit. */
  countUnit(entry: DayEntry): Unit {
    if (entry.count) return entry.count.unit;
    const picked = this.pendingUnits.get(entry.product.id);
    if (picked && entry.units.includes(picked)) return picked;
    return entry.units.includes(this.unit()) ? this.unit() : (entry.units[0] ?? 't');
  }

  // --- products --------------------------------------------------------------------

  addProduct(): void {
    this.selected.set(this.store.addProduct(this.year(), this.month()).id);
  }

  removeProduct(product: Product): void {
    if (confirm(`Remove "${product.name}" and its stock counts from the planner?`)) {
      this.store.removeProduct(product.id);
    }
  }

  setText(product: Product, field: TextField, event: Event): void {
    this.store.updateProduct(product.id, { [field]: (event.target as HTMLInputElement).value });
  }

  /** The load size this product would use for `unit` when its own field is blank. */
  derivedSize(product: Product, unit: Unit): string {
    const size = derivedLoadSize(product, unit);
    return size === null ? '' : `≈ ${oneDecimal.format(size)} from weight`;
  }

  readonly commodityNote = signal<string | null>(null);

  /** Days with a start-of-day backup; null until asked for. */
  readonly backups = signal<string[] | null>(null);
  readonly backupNote = signal<string | null>(null);

  async showBackups(): Promise<void> {
    this.backupNote.set(null);
    try {
      this.backups.set(await this.store.listBackups());
    } catch (err) {
      this.backupNote.set(err instanceof Error ? err.message : 'Could not list backups.');
    }
  }

  async restoreBackup(select: HTMLSelectElement): Promise<void> {
    const day = select.value;
    if (!day) return;
    const label = this.backupLabel(day);
    if (!confirm(`Replace the whole plan with how it stood at the start of ${label}? Changes made since then are lost (today's start-of-day backup still has them).`)) {
      return;
    }
    try {
      await this.store.restoreBackup(day);
      this.backupNote.set(`Restored the plan from the start of ${label}.`);
    } catch (err) {
      this.backupNote.set(err instanceof Error ? err.message : 'Could not restore that backup.');
    }
  }

  backupLabel(day: string): string {
    return new Date(`${day}T12:00:00`).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
  }

  addCommodities(): void {
    const added = this.store.addCommodities(this.year(), this.month());
    this.commodityNote.set(
      added
        ? `Added ${added} ${added === 1 ? 'commodity' : 'commodities'}. Fill in production where it is blank.`
        : 'Every commodity on the list is already here.'
    );
  }

  rename(product: Product, event: Event): void {
    this.store.updateProduct(product.id, { name: (event.target as HTMLInputElement).value });
  }

  setSince(product: Product, event: Event): void {
    const value = (event.target as HTMLInputElement).value;
    if (value) this.store.updateProduct(product.id, { since: value });
  }

  setNumber(product: Product, field: NumberField, event: Event): void {
    this.store.updateProduct(product.id, { [field]: parseNumber((event.target as HTMLInputElement).value) });
  }

  setQuantity(product: Product, field: QuantityField, event: Event): void {
    const value = parseNumber((event.target as HTMLInputElement).value);
    const unit = product[field]?.unit ?? this.pendingQuantityUnit(product, field);
    this.store.updateProduct(product.id, { [field]: value === null ? null : { value, unit } });
  }

  setQuantityUnit(product: Product, field: QuantityField, event: Event): void {
    const unit = (event.target as HTMLSelectElement).value as Unit;
    const current = product[field];
    if (current) this.store.updateProduct(product.id, { [field]: { ...current, unit } });
    else this.pendingQuantityUnits.set(`${product.id}:${field}`, unit);
  }

  private readonly pendingQuantityUnits = new Map<string, Unit>();

  pendingQuantityUnit(product: Product, field: QuantityField): Unit {
    return this.pendingQuantityUnits.get(`${product.id}:${field}`) ?? 't';
  }

  missingInput(product: Product): string | null {
    return missingInput(product);
  }

  // --- display ---------------------------------------------------------------------

  /** Stock in the display unit, or the other unit if this product only has that. */
  formatStock(loads: number, product: Product): string {
    const q = fromLoads(loads, product, this.unit());
    return q ? `${wholeNumber.format(q.value)} ${q.unit}` : '';
  }

  /** Month production in the display unit where possible. */
  formatProduced(plan: ProductPlan): string {
    const q = fromLoads(plan.producedLoads, plan.product, this.unit());
    return q ? `${wholeNumber.format(q.value)} ${q.unit}` : '';
  }

  formatRate(loads: number, product: Product): string {
    const q = fromLoads(loads, product, this.unit());
    return q ? `${oneDecimal.format(q.value)} ${q.unit}/day` : '';
  }

  formatAverage(loads: number, days: number): string {
    return oneDecimal.format(days ? loads / days : 0);
  }

  // --- export ----------------------------------------------------------------------

  /** Planned loads from today on (or the whole month, for another month) as a shipping list. */
  downloadLoadList(): void {
    const plans = this.isAll() ? this.readyPlans() : this.plan() ? [this.plan()!] : [];
    if (!plans.length) return;
    const from = this.isThisMonth() ? this.todayIso : this.days()[0].date;
    const scope = this.isAll() ? 'All products' : plans[0].product.name;
    this.saveCsv(loadListCsv(plans, from, this.store.comments()), `Load list ${from} - ${scope}`);
  }

  downloadCsv(): void {
    const plans = this.isAll() ? this.readyPlans() : this.plan() ? [this.plan()!] : [];
    if (!plans.length) return;

    const scope = this.isAll() ? 'All products' : plans[0].product.name;
    const month = `${this.year()}-${String(this.month() + 1).padStart(2, '0')}`;
    this.saveCsv(planCsv(this.days(), plans, this.unit(), this.store.comments()), `Loads ${month} - ${scope}`);
  }

  private saveCsv(csv: string, name: string): void {
    // The BOM makes Excel read the file as UTF-8 rather than the local code page.
    const blob = new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${name.replace(/[\\/:*?"<>|]/g, '')}.csv`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }

  /** A quantity restated in the other unit and in loads, like the inventory sheet's Tons and Total Loads columns. */
  private equivalent(q: Quantity, product: Product): string | null {
    const loads = toLoads(q, product);
    if (loads === null) return null;
    const parts: string[] = [];
    for (const unit of ['t', 'bales'] as const) {
      const size = loadSize(product, unit);
      if (unit !== q.unit && size !== null) parts.push(`${oneDecimal.format(loads * size)} ${unit}`);
    }
    if (q.unit !== 'loads') parts.push(`${oneDecimal.format(loads)} ${loads === 1 ? 'load' : 'loads'}`);
    return parts.length ? `= ${parts.join(' · ')}` : null;
  }

  /** One load in tons and bales, e.g. "30.3 t · 42.3 bales". */
  perLoad(product: Product): string {
    const parts: string[] = [];
    for (const unit of ['t', 'bales'] as const) {
      const size = loadSize(product, unit);
      if (size !== null) parts.push(`${oneDecimal.format(size)} ${unit}`);
    }
    return parts.join(' · ') || '—';
  }

  formatDays(days: number): string {
    if (!Number.isFinite(days)) return '—';
    return new Intl.NumberFormat(undefined, { maximumFractionDigits: days < 1 ? 2 : 1 }).format(days);
  }

  /** Per-load size and days to make a load, for the settings card; null until plannable. */
  productFacts(product: Product): { perLoad: string; days: string } | null {
    const days = daysToMakeLoad(product);
    return days === null ? null : { perLoad: this.perLoad(product), days: this.formatDays(days) };
  }

  // --- page lifecycle ----------------------------------------------------------------

  @HostListener('document:visibilitychange')
  onVisibilityChange(): void {
    if (document.visibilityState === 'hidden') this.store.flush();
    else this.store.refresh();
  }

  @HostListener('window:beforeunload', ['$event'])
  onBeforeUnload(event: BeforeUnloadEvent): void {
    if (this.store.view() === 'ready' && this.store.saveState() !== 'saved') {
      event.preventDefault();
      event.returnValue = '';
    }
  }
}

/**
 * The top of a product's stock meter, in loads: room for the target plus two
 * loads, stretched to fit the month's highest stock so a backlog never overflows.
 */
function meterScale(plan: ProductPlan): number {
  return Math.max(plan.targetLoads + 2, plan.maxLoads, plan.capacityLoads ?? 0, 1);
}

/**
 * Over the warehouse limit trumps everything; below target is short; a full
 * load or more waiting above target is a backlog.
 */
function stockStatus(stock: number, target: number, overCapacity: boolean): StockStatus {
  if (overCapacity) return 'full';
  if (stock < target - 1e-6) return 'short';
  if (stock >= target + 1 - 1e-6) return 'backlog';
  return 'balanced';
}

function shortDate(iso: string): string {
  return new Date(`${iso}T12:00:00`).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function pct(value: number, max: number): number {
  return Math.max(0, Math.min(100, (value / max) * 100));
}

/**
 * Inputs are text rather than type=number: a number input reports a
 * half-typed "12." as empty, which would wipe it mid-keystroke. A decimal
 * comma is accepted too. Blank or unreadable is null.
 */
function parseNumber(raw: string): number | null {
  const text = raw.trim().replace(',', '.');
  if (!text) return null;
  const value = Number(text);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function readUnit(): Unit {
  try {
    return localStorage.getItem(UNIT_STORAGE) === 'bales' ? 'bales' : 't';
  } catch {
    return 't';
  }
}

function writeUnit(unit: Unit): void {
  try {
    localStorage.setItem(UNIT_STORAGE, unit);
  } catch {
    /* not remembered */
  }
}
