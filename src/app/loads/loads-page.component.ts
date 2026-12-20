import { Component, computed, effect, inject, signal } from '@angular/core';
import { DecimalPipe } from '@angular/common';
import {
  WEEKDAY_NAMES,
  isDefaultWorkingDay,
  isPlannable,
  isoDate,
  monthDays,
  planCsv,
  planProduct,
  type CalendarDay,
  type Product,
  type ProductPlan,
} from './load-plan';
import { LoadPlanStore } from './load-plan.store';

/** Shows every product's loads summed per day. */
const ALL = 'all';

type NumberField = 'tonsPerDay' | 'tonsPerLoad' | 'openingTons' | 'targetTons';

interface Cell {
  day: CalendarDay;
  isToday: boolean;
  /** Loads for the selected product, or the total across products. */
  loads: number;
  /** End-of-day stock; only for a single product. */
  stockTons: number | null;
  /** Per-product loads; only in the all-products view. */
  breakdown: Array<{ name: string; loads: number }>;
}

/**
 * Plans truckloads out of the plant for one month.
 *
 * Products and their rates are entered above the calendar; clicking a day
 * flips it between working and off (weekend shifts, weekday holidays). The
 * scheduling itself lives in load-plan.ts.
 */
@Component({
  selector: 'app-loads-page',
  imports: [DecimalPipe],
  templateUrl: './loads-page.component.html',
  styleUrl: './loads-page.component.css',
})
export class LoadsPageComponent {
  private readonly store = inject(LoadPlanStore);

  readonly weekdayNames = WEEKDAY_NAMES;
  readonly products = this.store.products;

  private readonly today = new Date();
  private readonly todayIso = isoDate(this.today.getFullYear(), this.today.getMonth(), this.today.getDate());

  readonly year = signal(this.today.getFullYear());
  readonly month = signal(this.today.getMonth());
  readonly selected = signal<string>(this.store.products()[0]?.id ?? ALL);

  readonly monthLabel = computed(() =>
    new Date(this.year(), this.month(), 1).toLocaleDateString(undefined, { month: 'long', year: 'numeric' })
  );

  readonly days = computed(() => monthDays(this.year(), this.month(), this.store.overrides()));

  /** Plans by product id; null for a product still missing its rates. */
  readonly plans = computed(() => {
    const days = this.days();
    return new Map(this.products().map((p) => [p.id, planProduct(p, days)] as const));
  });

  readonly readyPlans = computed(() =>
    [...this.plans().values()].filter((plan): plan is ProductPlan => plan !== null)
  );

  readonly isAll = computed(() => this.selected() === ALL);

  readonly selectedProduct = computed(() => this.products().find((p) => p.id === this.selected()) ?? null);

  /** The selected product's plan, or null in the all-products view or while incomplete. */
  readonly plan = computed(() => this.plans().get(this.selected()) ?? null);

  readonly cells = computed((): Array<Cell | null> => {
    const days = this.days();
    const plan = this.plan();
    const all = this.isAll() ? this.readyPlans() : [];

    const cells: Array<Cell | null> = Array(days[0].weekday).fill(null);
    days.forEach((day, i) => {
      const breakdown = all
        .map((p) => ({ name: p.product.name, loads: p.days[i].loads }))
        .filter((b) => b.loads > 0);
      cells.push({
        day,
        isToday: day.date === this.todayIso,
        loads: plan ? plan.days[i].loads : breakdown.reduce((sum, b) => sum + b.loads, 0),
        stockTons: plan ? plan.days[i].closingTons : null,
        breakdown,
      });
    });
    while (cells.length % 7) cells.push(null);
    return cells;
  });

  readonly workingDays = computed(() => this.days().filter((d) => d.working).length);

  /** Totals for the all-products view. */
  readonly totals = computed(() => {
    const plans = this.readyPlans();
    const perDay = this.days().map((_, i) => plans.reduce((sum, p) => sum + p.days[i].loads, 0));
    return {
      loads: perDay.reduce((a, b) => a + b, 0),
      shippedTons: plans.reduce((sum, p) => sum + p.shippedTons, 0),
      busiest: Math.max(0, ...perDay),
    };
  });

  constructor() {
    // A deleted product cannot stay selected.
    effect(() => {
      const id = this.selected();
      if (id !== ALL && !this.products().some((p) => p.id === id)) this.selected.set(ALL);
    });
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

  toggleDay(day: CalendarDay): void {
    this.store.setWorking(day.date, !day.working, isDefaultWorkingDay(day.weekday));
  }

  /** Puts every day of the visible month back to Mon-Fri. */
  resetMonth(): void {
    for (const day of this.days()) {
      if (day.overridden) this.store.setWorking(day.date, !day.working, isDefaultWorkingDay(day.weekday));
    }
  }

  readonly hasOverrides = computed(() => this.days().some((d) => d.overridden));

  // --- products --------------------------------------------------------------------

  addProduct(): void {
    this.selected.set(this.store.addProduct().id);
  }

  removeProduct(product: Product): void {
    if (confirm(`Remove "${product.name}" from the planner?`)) this.store.removeProduct(product.id);
  }

  rename(product: Product, event: Event): void {
    this.store.updateProduct(product.id, { name: (event.target as HTMLInputElement).value });
  }

  /**
   * The inputs are text rather than type=number: a number input reports a
   * half-typed "12." as empty, which would wipe it mid-keystroke. A decimal
   * comma is accepted too.
   */
  setNumber(product: Product, field: NumberField, event: Event): void {
    const raw = (event.target as HTMLInputElement).value.trim().replace(',', '.');
    const value = raw === '' ? null : Number(raw);
    this.store.updateProduct(product.id, { [field]: value !== null && Number.isFinite(value) ? value : null });
  }

  isPlannable(product: Product): boolean {
    return isPlannable(product);
  }

  // --- export ----------------------------------------------------------------------

  downloadCsv(): void {
    const plans = this.isAll() ? this.readyPlans() : this.plan() ? [this.plan()!] : [];
    if (!plans.length) return;

    const scope = this.isAll() ? 'All products' : plans[0].product.name;
    const month = `${this.year()}-${String(this.month() + 1).padStart(2, '0')}`;
    // The BOM makes Excel read the file as UTF-8 rather than the local code page.
    const blob = new Blob(['﻿' + planCsv(this.days(), plans)], { type: 'text/csv;charset=utf-8' });

    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `Loads ${month} - ${scope.replace(/[\\/:*?"<>|]/g, '')}.csv`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }
}
