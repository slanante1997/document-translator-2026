import { PLANT_COMMODITIES } from './commodity-template';
import {
  daysToMakeLoad,
  derivedLoadSize,
  fromLoads,
  loadListCsv,
  loadSize,
  missingInput,
  monthDays,
  planCsv,
  planProduct,
  recalculateMonth,
  toLoads,
  type Product,
  type ProductPlan,
  type Quantity,
} from './load-plan';

/**
 * The scheduling rules decide how many trucks are booked, so they are pinned
 * down here. December 2026 starts on a Tuesday: Dec 5-6, 12-13, 19-20 and
 * 26-27 are weekends, and Dec 1-4 is the first (four-day) working week.
 */
const DEC = { year: 2026, month: 11 };

function product(overrides: Partial<Product> = {}): Product {
  return {
    id: 'p',
    name: 'Rebar',
    since: '2026-12-01',
    production: { value: 60, unit: 't' },
    tonsPerLoad: 25,
    balesPerLoad: null,
    lbsPerBale: null,
    targetStock: null,
    maxLoadsPerDay: null,
    maxStock: null,
    customer: '',
    hauler: '',
    ...overrides,
  };
}

interface PlanOptions {
  counts?: Record<string, Quantity>;
  overrides?: Record<string, boolean>;
  hauled?: Record<string, number>;
  year?: number;
  month?: number;
}

function plan(p: Product, opts: PlanOptions = {}): ProductPlan {
  const result = planProduct(p, opts.counts, opts.overrides ?? {}, opts.year ?? DEC.year, opts.month ?? DEC.month, opts.hauled);
  if (!result) throw new Error('expected a plan');
  return result;
}

/** Loads on the given days of the month. */
function loadsOn(pl: ProductPlan, days: number[]): number[] {
  return days.map((d) => pl.days[d - 1].loads);
}

/** End-of-day stock in tons on a day of the month (25 t loads unless said). */
function tonsOn(pl: ProductPlan, day: number, perLoad = 25): number {
  return Math.round(pl.days[day - 1].closingLoads * perLoad * 1000) / 1000;
}

describe('planProduct', () => {
  it('spreads production into whole loads as evenly as possible', () => {
    // 60 t/day in 25 t loads is 2.4 loads a day: 2, 2, 3, 2, 3 ...
    const pl = plan(product());
    expect(loadsOn(pl, [1, 2, 3, 4, 7])).toEqual([2, 2, 3, 2, 3]);
    expect(pl.workingDays).toBe(23);
    expect(pl.loads).toBe(55);
  });

  it('never leaves stock below the target or a full load above it', () => {
    const pl = plan(product({ targetStock: { value: 40, unit: 't' } }));
    for (const d of pl.days.filter((x) => x.working)) {
      const tons = d.closingLoads * 25;
      expect(tons).toBeGreaterThanOrEqual(40 - 1e-9);
      expect(tons).toBeLessThan(40 + 25);
    }
  });

  it('holds loads back at the daily limit and reports how many', () => {
    const pl = plan(product({ maxLoadsPerDay: 1 }));
    expect(loadsOn(pl, [1, 2, 3])).toEqual([1, 1, 1]);
    expect(pl.days[1].heldLoads).toBeGreaterThan(0);
    expect(pl.days[1].capped).toBeTrue();
  });

  it('produces but does not haul on a weekend make-up day', () => {
    // Saturday Dec 5 marked working.
    const pl = plan(product(), { overrides: { '2026-12-05': true } });
    const sat = pl.days[4];
    expect(sat.working).toBeTrue();
    expect(sat.hauling).toBeFalse();
    expect(sat.loads).toBe(0);
    expect(tonsOn(pl, 5)).toBe(tonsOn(pl, 4) + 60);
    // Monday catches up the extra 60 t.
    expect(pl.days[6].loads).toBeGreaterThan(plan(product()).days[6].loads);
  });

  it('neither produces nor hauls on a weekday taken off', () => {
    const pl = plan(product(), { overrides: { '2026-12-25': false } });
    expect(pl.days[24].loads).toBe(0);
    expect(tonsOn(pl, 25)).toBe(tonsOn(pl, 24));
    expect(pl.workingDays).toBe(22);
  });

  it('replaces projected stock with a count and re-plans from it', () => {
    const pl = plan(product(), { counts: { '2026-12-09': { value: 120, unit: 't' } } });
    expect(pl.days[8].counted).toBeTrue();
    expect(tonsOn(pl, 9)).toBe(120);
    // 120 + 60 = 180 t on the 10th: seven full 25 t loads.
    expect(pl.days[9].loads).toBe(7);
  });

  it('uses recorded hauls instead of the plan and catches up missed loads', () => {
    const base = plan(product());
    const pl = plan(product(), { hauled: { '2026-12-02': 0 } });
    const dec2 = pl.days[1];
    expect(dec2.actualLoads).toBe(0);
    expect(dec2.loads).toBe(0);
    expect(dec2.missedLoads).toBe(base.days[1].loads);
    expect(pl.missedLoads).toBe(base.days[1].loads);
    // The next day ships what was missed as well as its own.
    expect(pl.days[2].loads).toBe(base.days[1].loads + base.days[2].loads);
  });

  it('counts a truck recorded on a day with nothing planned', () => {
    const pl = plan(product(), { hauled: { '2026-12-05': 1 } }); // a Saturday
    expect(pl.days[4].loads).toBe(1);
    expect(pl.days[4].missedLoads).toBe(0);
  });

  it('carries stock from one month into the next', () => {
    const dec = plan(product(), { counts: { '2026-12-30': { value: 100, unit: 't' } } });
    const jan = plan(product(), { counts: { '2026-12-30': { value: 100, unit: 't' } }, year: 2027, month: 0 });
    expect(jan.openingLoads).toBeCloseTo(dec.closingLoads, 9);
  });

  it('marks nothing before the plan starts', () => {
    const pl = plan(product({ since: '2026-12-15' }));
    expect(pl.days[13].planned).toBeFalse();
    expect(pl.days[14].planned).toBeTrue();
  });

  it('flags days that end over the warehouse limit', () => {
    // One truck a day takes 25 t of 60 t made, so stock climbs 35 t a working
    // day and passes the 100 t of space within the first week.
    const pl = plan(product({ maxLoadsPerDay: 1, maxStock: { value: 100, unit: 't' } }));
    const over = pl.days.filter((d) => d.overCapacity);
    expect(pl.capacityLoads).toBe(4);
    expect(over.length).toBe(pl.overCapacityDays);
    expect(over.length).toBeGreaterThan(0);
    for (const d of over) expect(d.closingLoads).toBeGreaterThan(4);
    expect(plan(product()).overCapacityDays).toBe(0);
  });

  it('reports counts and limits it cannot convert instead of guessing', () => {
    const pl = plan(product({ maxStock: { value: 10, unit: 'bales' } }), {
      counts: { '2026-12-09': { value: 50, unit: 'bales' } },
    });
    expect(pl.issues.length).toBe(2);
    expect(pl.days[8].counted).toBeFalse();
    expect(pl.capacityLoads).toBeNull();
  });

  it('returns null until production and a load size are known', () => {
    expect(planProduct(product({ production: null }), undefined, {}, DEC.year, DEC.month)).toBeNull();
    expect(missingInput(product({ production: null }))).toContain('production');
    expect(missingInput(product({ production: { value: 40, unit: 'bales' } }))).toContain('bales per load');
    expect(missingInput(product())).toBeNull();
  });
});

describe('units', () => {
  const occ = product({ tonsPerLoad: 30.25, lbsPerBale: 1431, production: { value: 148.6, unit: 'bales' } });

  it('works out a blank load size from the bale weight', () => {
    // 30.25 t x 2000 / 1431 lbs = 42.28 bales a load, as on the inventory sheet.
    expect(derivedLoadSize(occ, 'bales')).toBeCloseTo(42.278, 3);
    expect(loadSize(occ, 'bales')).toBeCloseTo(42.278, 3);
    expect(derivedLoadSize(product({ tonsPerLoad: null, balesPerLoad: 40, lbsPerBale: 1500 }), 't')).toBe(30);
  });

  it('prefers a load size that was typed in over one worked out', () => {
    expect(loadSize({ ...occ, balesPerLoad: 43 }, 'bales')).toBe(43);
  });

  it('converts between tons, bales and loads both ways', () => {
    const loads = toLoads({ value: 352, unit: 'bales' }, occ)!;
    // 352 bales x 1431 lbs / 2000 = 251.86 t.
    expect(fromLoads(loads, occ, 't')!.value).toBeCloseTo(251.856, 3);
    expect(toLoads({ value: 10, unit: 'bales' }, product())).toBeNull();
  });

  it('plans a bales-only product', () => {
    const pl = plan(occ);
    // ~3.5 loads a day, matching the Loads tab's 3.44 loads per day for OCC.
    expect(pl.perDayLoads).toBeCloseTo(3.515, 3);
  });
});

describe('monthDays', () => {
  it('starts weeks on Monday and applies overrides', () => {
    const days = monthDays(DEC.year, DEC.month, { '2026-12-25': false, '2026-12-19': true });
    expect(days.length).toBe(31);
    expect(days[0].weekday).toBe(1); // Tuesday
    expect(days[24].working).toBeFalse();
    expect(days[18].working).toBeTrue();
    expect(days[18].hauling).toBeFalse();
    expect(days[18].overridden).toBeTrue();
  });
});

describe('exports', () => {
  it('lists one row per planned truck from a date, skipping recorded days', () => {
    const p = product({ customer: 'PCA', hauler: 'TWT' });
    const pl = plan(p, { hauled: { '2026-12-21': 2 } });
    const rows = loadListCsv([pl], '2026-12-21', { '2026-12-22': 'Short on trailers' }).split('\r\n');
    expect(rows[0]).toBe('P/L,TIME,Hauler,Product,Customer,Shipping Date,Load ID,Notes');
    const body = rows.slice(1);
    const expected = pl.days.filter((d) => d.date > '2026-12-21').reduce((n, d) => n + d.loads, 0);
    expect(body.length).toBe(expected);
    expect(body.every((r) => r >= ',,TWT,Rebar,PCA,2026-12-22')).toBeTrue();
    expect(body[0]).toBe(',,TWT,Rebar,PCA,2026-12-22,,Short on trailers');
  });

  it('quotes product names that contain commas or quotes', () => {
    const pl = plan(product({ name: 'Slab, "A"' }));
    const header = planCsv(monthDays(DEC.year, DEC.month, {}), [pl], 't').split('\r\n')[0];
    expect(header).toContain('"Slab, ""A"" loads"');
  });
});

describe('plant commodity template', () => {
  it('has unique names and usable figures', () => {
    const names = PLANT_COMMODITIES.map((c) => c.name.toLowerCase());
    expect(new Set(names).size).toBe(names.length);
    for (const c of PLANT_COMMODITIES) {
      expect(c.lbsPerBale).toBeGreaterThan(0);
      expect(c.tonsPerLoad).toBeGreaterThan(0);
      if (c.balesPerDay !== null) expect(c.balesPerDay).toBeGreaterThan(0);
    }
  });
});

describe('loads as a unit and days to make a load', () => {
  it('treats one load as one load, for any product', () => {
    const p = product();
    expect(toLoads({ value: 3, unit: 'loads' }, p)).toBe(3);
    expect(fromLoads(2, product({ tonsPerLoad: null }), 't')).toEqual({ value: 2, unit: 'loads' });
    expect(plan(product({ targetStock: { value: 2, unit: 'loads' } })).targetLoads).toBe(2);
  });

  it('works out the days it takes to produce one load', () => {
    expect(daysToMakeLoad(product())).toBeCloseTo(25 / 60, 9);
    // PET from the Loads tab: 31 bales a load at 10.33 bales a day is ~3 days.
    const pet = product({ production: { value: 10.33, unit: 'bales' }, balesPerLoad: 31 });
    expect(daysToMakeLoad(pet)).toBeCloseTo(3.001, 3);
    expect(daysToMakeLoad(product({ production: null }))).toBeNull();
  });
});

describe('locked schedule and recalculation', () => {
  const counts = { '2026-12-20': { value: 10, unit: 'loads' as const } };
  const p = product({ targetStock: { value: 2, unit: 'loads' } });

  it('keeps locked loads in place of the live rule', () => {
    const pl = plan(p, { counts });
    const locked = planProduct(p, counts, {}, DEC.year, DEC.month, {}, { '2026-12-21': 1 })!;
    expect(locked.days[20].locked).toBeTrue();
    expect(locked.days[20].loads).toBe(1);
    expect(pl.days[20].locked).toBeFalse();
  });

  it('spreads loads evenly so the month ends as near target as whole loads allow', () => {
    const schedule = recalculateMonth(p, counts, {}, {}, {}, '2026-12-21')!;
    const values = Object.values(schedule);
    // 10 on the floor + 9 working days x 2.4 = 31.6, less a 2-load target: 29 whole loads.
    expect(values.length).toBe(9);
    expect(values.reduce((a, b) => a + b, 0)).toBe(29);
    expect(Math.max(...values) - Math.min(...values)).toBeLessThanOrEqual(1);
    const after = planProduct(p, counts, {}, DEC.year, DEC.month, {}, schedule)!;
    expect(after.closingLoads).toBeGreaterThanOrEqual(2 - 1e-9);
    expect(after.closingLoads).toBeLessThan(3);
  });

  it('stays within the daily limit and what is on the floor', () => {
    const capped = recalculateMonth({ ...p, maxLoadsPerDay: 3 }, counts, {}, {}, {}, '2026-12-21')!;
    expect(Math.max(...Object.values(capped))).toBe(3);
    // Nothing on the floor and little made: never ships loads that do not exist yet.
    const thin = product({ production: { value: 10, unit: 't' } });
    const sched = recalculateMonth(thin, { '2026-12-20': { value: 0, unit: 'loads' } }, {}, {}, {}, '2026-12-21')!;
    const after = planProduct(thin, { '2026-12-20': { value: 0, unit: 'loads' } }, {}, DEC.year, DEC.month, {}, sched)!;
    for (const d of after.days.slice(20)) expect(d.closingLoads).toBeGreaterThanOrEqual(0);
    expect(Object.values(sched).reduce((a, b) => a + b, 0)).toBe(Math.floor((9 * 10) / 25));
  });

  it('leaves days with recorded hauls out and counts them as shipped', () => {
    const schedule = recalculateMonth(p, counts, {}, { '2026-12-21': 5 }, {}, '2026-12-21')!;
    expect('2026-12-21' in schedule).toBeFalse();
    expect(Object.values(schedule).reduce((a, b) => a + b, 0)).toBe(24);
  });

  it('starts after a count dated inside the range, so the count is used', () => {
    const withToday = { ...counts, '2026-12-21': { value: 20, unit: 'loads' as const } };
    const schedule = recalculateMonth(p, withToday, {}, {}, {}, '2026-12-21')!;
    expect('2026-12-21' in schedule).toBeFalse();
    // 20 on the floor after the 21st + 8 working days x 2.4 = 39.2, less 2: 37 whole loads.
    expect(Object.values(schedule).reduce((x, y) => x + y, 0)).toBe(37);
  });

  it('skips weekend make-up days and days off', () => {
    const schedule = recalculateMonth(p, counts, { '2026-12-26': true, '2026-12-25': false }, {}, {}, '2026-12-21')!;
    expect('2026-12-26' in schedule).toBeFalse();
    expect('2026-12-25' in schedule).toBeFalse();
  });
});
