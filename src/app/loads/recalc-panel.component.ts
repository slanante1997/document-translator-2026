import { Component, ElementRef, computed, inject, input, signal, viewChild } from '@angular/core';
import {
  fromLoads,
  isoDate,
  planProduct,
  recalculateMonth,
  type Product,
  type Quantity,
  type Unit,
} from './load-plan';
import { LoadPlanStore } from './load-plan.store';

/** When the floor was counted: before today's trucks, or after them. */
type CountedAt = 'start' | 'end';

interface Row {
  product: Product;
  /** What the plan expects on the floor at the count point, in loads. */
  projectedLoads: number;
  /** The loads on floor typed in, or null to use the projection. */
  floorLoads: number | null;
  /** The new schedule for the rest of the month, by date. */
  schedule: Record<string, number>;
  loads: number;
  haulDays: number;
  monthEndLoads: number;
  targetLoads: number;
}

const oneDecimal = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
const DAY_MS = 86_400_000;

/**
 * The Recalculate panel: optionally take a fresh count of loads on the floor,
 * preview the rest of the month re-planned from it, and lock that schedule in.
 *
 * Locked loads stay put while counts and settings change around them (see
 * LockedSchedule in load-plan.ts), so the booked trucks only move when someone
 * comes back here on purpose.
 */
@Component({
  selector: 'app-recalc-panel',
  templateUrl: './recalc-panel.component.html',
  styleUrl: './recalc-panel.component.css',
})
export class RecalcPanelComponent {
  private readonly store = inject(LoadPlanStore);
  private readonly dialog = viewChild.required<ElementRef<HTMLDialogElement>>('panel');

  /** The month being planned (0-based month). */
  readonly year = input.required<number>();
  readonly month = input.required<number>();
  readonly todayIso = input.required<string>();
  /** Unit to show stock in beside loads. */
  readonly unit = input<Unit>('t');

  readonly countedAt = signal<CountedAt>('start');
  /** Typed loads on floor, by product id, as entered. */
  private readonly typed = signal<Record<string, string>>({});
  readonly applied = signal<string | null>(null);

  /** Whether the month being planned is the current one, so a floor count makes sense. */
  readonly isCurrentMonth = computed(() => this.todayIso().slice(0, 7) === isoDate(this.year(), this.month(), 1).slice(0, 7));

  /** First day to re-plan: today or tomorrow for this month, the 1st for a later month. */
  readonly from = computed(() => {
    if (!this.isCurrentMonth()) return isoDate(this.year(), this.month(), 1);
    return this.countedAt() === 'end' ? shiftDay(this.todayIso(), 1) : this.todayIso();
  });

  readonly monthEnd = computed(() => isoDate(this.year(), this.month() + 1, 0));

  /** The day a typed count is stored against (counts are end-of-day stock). */
  readonly countDate = computed(() => (this.countedAt() === 'end' ? this.todayIso() : shiftDay(this.todayIso(), -1)));

  readonly rows = computed((): Row[] => {
    const from = this.from();
    const monthEnd = this.monthEnd();
    if (from > monthEnd) return [];
    const overrides = this.store.workingDays();
    const hauled = this.store.hauled();
    const schedule = this.store.schedule();
    const typed = this.typed();
    const countDate = this.countDate();
    const countIndex = Number(countDate.slice(8, 10)) - 1;
    const countYear = Number(countDate.slice(0, 4));
    const countMonth = Number(countDate.slice(5, 7)) - 1;

    return this.store.products().flatMap((product) => {
      const baseCounts = this.store.counts()[product.id];
      const before = planProduct(product, baseCounts, overrides, countYear, countMonth, hauled[product.id], schedule[product.id]);
      if (!before) return [];
      const projected = before.days[countIndex]?.planned ? before.days[countIndex].closingLoads : 0;

      const floor = this.isCurrentMonth() ? parseLoads(typed[product.id]) : null;
      const counts: Record<string, Quantity> = { ...(baseCounts ?? {}) };
      if (floor !== null) counts[countDate] = { value: floor, unit: 'loads' };

      // Locked days being replaced must not feed their own recalculation.
      const keptLocks = Object.fromEntries(
        Object.entries(schedule[product.id] ?? {}).filter(([date]) => date < from || date > monthEnd)
      );
      const next = recalculateMonth(product, counts, overrides, hauled[product.id], keptLocks, from) ?? {};
      const after = planProduct(product, counts, overrides, this.year(), this.month(), hauled[product.id], {
        ...keptLocks,
        ...next,
      });
      const values = Object.values(next);
      return [
        {
          product,
          projectedLoads: projected,
          floorLoads: floor,
          schedule: next,
          loads: values.reduce((a, b) => a + b, 0),
          haulDays: values.length,
          monthEndLoads: after?.closingLoads ?? 0,
          targetLoads: after?.targetLoads ?? 0,
        },
      ];
    });
  });

  readonly totalLoads = computed(() => this.rows().reduce((sum, r) => sum + r.loads, 0));

  open(): void {
    this.typed.set({});
    this.applied.set(null);
    this.dialog().nativeElement.showModal();
  }

  close(): void {
    this.dialog().nativeElement.close();
  }

  onBackdrop(event: MouseEvent): void {
    if (event.target === this.dialog().nativeElement) this.close();
  }

  setFloor(productId: string, event: Event): void {
    const value = (event.target as HTMLInputElement).value;
    this.typed.update((t) => ({ ...t, [productId]: value }));
  }

  /** Saves any floor counts, then locks every product's new schedule. */
  apply(): void {
    const rows = this.rows();
    if (!rows.length) return;
    for (const r of rows) {
      if (r.floorLoads !== null) this.store.setCount(r.product.id, this.countDate(), { value: r.floorLoads, unit: 'loads' });
    }
    this.store.applySchedule(
      Object.fromEntries(rows.map((r) => [r.product.id, r.schedule])),
      this.from(),
      this.monthEnd()
    );
    this.typed.set({});
    this.applied.set(`Locked ${this.totalLoads()} loads from ${label(this.from())} to ${label(this.monthEnd())}.`);
  }

  loads(value: number): string {
    return oneDecimal.format(value);
  }

  /** A stock figure in loads, with the display unit beside it when the product has one. */
  stock(loads: number, product: Product): string {
    const q = fromLoads(loads, product, this.unit());
    const inLoads = `${oneDecimal.format(loads)} ${loads === 1 ? 'load' : 'loads'}`;
    return q && q.unit !== 'loads' ? `${inLoads} (${oneDecimal.format(q.value)} ${q.unit})` : inLoads;
  }

  label(iso: string): string {
    return label(iso);
  }
}

function shiftDay(iso: string, days: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d) + days * DAY_MS).toISOString().slice(0, 10);
}

function label(iso: string): string {
  return new Date(`${iso}T12:00:00`).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
}

/** Blank or unreadable is "no count"; a decimal comma is accepted. */
function parseLoads(raw: string | undefined): number | null {
  const text = (raw ?? '').trim().replace(',', '.');
  if (!text) return null;
  const value = Number(text);
  return Number.isFinite(value) && value >= 0 ? value : null;
}
