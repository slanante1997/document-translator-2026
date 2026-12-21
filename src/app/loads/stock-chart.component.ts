import { Component, computed, input, signal } from '@angular/core';

/** One day on the chart, already converted to the display unit. */
export interface ChartPoint {
  date: string;
  /** Short label for the tooltip, e.g. "Wed, Dec 9". */
  label: string;
  /** End-of-day stock; null before the plan starts. */
  value: number | null;
  loads: number;
  working: boolean;
  hauling: boolean;
  counted: boolean;
}

const wholeNumber = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 });

/**
 * End-of-day stock through the month for one product, with its target.
 *
 * The plot is an SVG stretched to the box (lines keep a 2px stroke via
 * non-scaling-stroke), while every label, dot and the tooltip is HTML placed
 * by percentage - so text never stretches on a narrow phone. The calendar
 * below carries every value too, so the hover layer only adds convenience.
 */
@Component({
  selector: 'app-stock-chart',
  templateUrl: './stock-chart.component.html',
  styleUrl: './stock-chart.component.css',
})
export class StockChartComponent {
  readonly points = input.required<ChartPoint[]>();
  readonly target = input<number | null>(null);
  /** Warehouse limit in the display unit, or null for none. */
  readonly capacity = input<number | null>(null);
  readonly unit = input.required<string>();

  /** Index of the hovered day. */
  readonly hover = signal<number | null>(null);

  readonly n = computed(() => this.points().length);

  /** A clean top value and 3-5 evenly spaced ticks under it. */
  readonly scale = computed(() => {
    const values = this.points().flatMap((p) => (p.value === null ? [] : [p.value]));
    const top = Math.max(1, this.target() ?? 0, this.capacity() ?? 0, ...values) * 1.1;
    const step = niceStep(top / 4);
    const max = Math.ceil(top / step) * step;
    const ticks: number[] = [];
    for (let v = 0; v <= max + step / 2; v += step) ticks.push(v);
    return { max, ticks };
  });

  readonly linePoints = computed(() =>
    this.points()
      .map((p, i) => (p.value === null ? null : `${i + 0.5},${this.y(p.value)}`))
      .filter((p): p is string => p !== null)
  );

  readonly linePath = computed(() => {
    const pts = this.linePoints();
    return pts.length ? `M${pts.join('L')}` : '';
  });

  /** The line closed down to the baseline, for the light wash beneath it. */
  readonly areaPath = computed(() => {
    const pts = this.linePoints();
    if (!pts.length) return '';
    const first = pts[0].split(',')[0];
    const last = pts[pts.length - 1].split(',')[0];
    return `M${first},100L${pts.join('L')}L${last},100Z`;
  });

  readonly targetY = computed(() => {
    const t = this.target();
    return t === null || t <= 0 ? null : this.y(t);
  });

  readonly capacityY = computed(() => {
    const c = this.capacity();
    return c === null || c <= 0 ? null : this.y(c);
  });

  readonly dots = computed(() =>
    this.points().flatMap((p, i) =>
      p.counted && p.value !== null ? [{ x: this.x(i), y: this.y(p.value), date: p.date }] : []
    )
  );

  /** Day-of-month labels along the bottom: the 1st, then weekly. */
  readonly xLabels = computed(() =>
    this.points().flatMap((p, i) => (i % 7 === 0 ? [{ x: this.x(i), text: String(i + 1) }] : []))
  );

  readonly tip = computed(() => {
    const i = this.hover();
    const p = i === null ? null : this.points()[i];
    if (!p) return null;
    return {
      x: this.x(i!),
      y: p.value === null ? null : this.y(p.value),
      flip: this.x(i!) > 60,
      point: p,
      stock: p.value === null ? null : `${wholeNumber.format(p.value)} ${this.unit()}`,
    };
  });

  /** Horizontal position as a percentage, centred in the day's slot. */
  x(i: number): number {
    return ((i + 0.5) / this.n()) * 100;
  }

  /** Vertical position as a percentage from the top. */
  y(value: number): number {
    return 100 - (value / this.scale().max) * 100;
  }

  tickLabel(value: number): string {
    return wholeNumber.format(value);
  }

  onPointerMove(event: PointerEvent): void {
    const box = (event.currentTarget as HTMLElement).getBoundingClientRect();
    const i = Math.floor(((event.clientX - box.left) / box.width) * this.n());
    this.hover.set(Math.min(this.n() - 1, Math.max(0, i)));
  }
}

/** 1, 2, 2.5 or 5 times a power of ten: steps that make readable ticks. */
function niceStep(raw: number): number {
  const power = 10 ** Math.floor(Math.log10(raw));
  const unit = raw / power;
  const nice = unit <= 1 ? 1 : unit <= 2 ? 2 : unit <= 2.5 ? 2.5 : unit <= 5 ? 5 : 10;
  return nice * power;
}
