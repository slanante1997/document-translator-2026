import { Component, input, output } from '@angular/core';

export type StockStatus = 'balanced' | 'backlog' | 'short';

/** One product's card, already worked out and formatted by the page. */
export interface StockTile {
  id: string;
  name: string;
  status: StockStatus;
  /** Which day the stock reading is for, e.g. "Dec 20". */
  asOf: string;
  stock: string;
  /** 0-100 along the stock meter. */
  stockPct: number;
  target: string | null;
  targetPct: number | null;
  made: string;
  madePct: number;
  hauled: string;
  hauledPct: number;
  /** Loads leaving on the as-of day; null when that day is not planned. */
  loadsToday: number | null;
  /** The as-of day is not a working day. */
  dayOff: boolean;
  /** The as-of day is a weekend make-up day (production only, no hauling). */
  productionOnly: boolean;
  /** "Customer via Hauler", or empty when neither is set. */
  route: string;
  /** One load in tons and bales, e.g. "30.3 t · 42.3 bales". */
  perLoad: string;
  /** Working days to produce one load, formatted. */
  daysToLoad: string;
}

const STATUS_LABELS: Record<StockStatus, string> = {
  balanced: 'Balanced',
  backlog: 'Backlog',
  short: 'Short',
};

/**
 * The warehouse at a glance: one card per product with three meters - stock
 * against its target, production in and loads out per day - and a status
 * badge. Clicking a card shows that product in the calendar.
 */
@Component({
  selector: 'app-stockpile-panel',
  templateUrl: './stockpile-panel.component.html',
  styleUrl: './stockpile-panel.component.css',
})
export class StockpilePanelComponent {
  readonly tiles = input.required<StockTile[]>();
  readonly selected = input<string | null>(null);
  readonly pick = output<string>();

  readonly statusLabels = STATUS_LABELS;
}
