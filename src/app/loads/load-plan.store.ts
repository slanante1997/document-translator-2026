import { Injectable, effect, signal } from '@angular/core';
import type { DayOverrides, Product } from './load-plan';

/** Bump the version, and migrate in `read`, if the saved shape changes. */
const STORAGE_KEY = 'loads.plan.v1';

interface SavedPlan {
  version: 1;
  products: Product[];
  overrides: DayOverrides;
}

/**
 * The planner's inputs: products and hand-set working days.
 *
 * Kept in this browser's localStorage for now, so it survives reloads but not
 * a change of device. Everything goes through this class, so moving it to
 * Blob Storage later (as Notes does) touches nothing else.
 */
@Injectable({ providedIn: 'root' })
export class LoadPlanStore {
  private readonly saved = read();

  readonly products = signal<Product[]>(this.saved.products);
  readonly overrides = signal<DayOverrides>(this.saved.overrides);

  constructor() {
    effect(() => {
      write({ version: 1, products: this.products(), overrides: this.overrides() });
    });
  }

  addProduct(): Product {
    const product: Product = {
      id: newId(),
      name: `Product ${this.products().length + 1}`,
      tonsPerDay: null,
      tonsPerLoad: null,
      openingTons: null,
      targetTons: null,
    };
    this.products.update((list) => [...list, product]);
    return product;
  }

  updateProduct(id: string, patch: Partial<Omit<Product, 'id'>>): void {
    this.products.update((list) => list.map((p) => (p.id === id ? { ...p, ...patch } : p)));
  }

  removeProduct(id: string): void {
    this.products.update((list) => list.filter((p) => p.id !== id));
  }

  /** Sets one day's working state; matching the Mon-Fri default clears the override. */
  setWorking(date: string, working: boolean, isDefault: boolean): void {
    this.overrides.update((all) => {
      const next = { ...all };
      if (working === isDefault) delete next[date];
      else next[date] = working;
      return next;
    });
  }
}

function newId(): string {
  // randomUUID needs a secure context; fine on the site and on localhost.
  return typeof crypto?.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

// Storage can throw in private windows or with site data blocked; the planner
// then still works, it just starts empty on every visit.
function read(): SavedPlan {
  const empty: SavedPlan = { version: 1, products: [], overrides: {} };
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return empty;
    const parsed = JSON.parse(raw) as Partial<SavedPlan>;
    return {
      version: 1,
      products: Array.isArray(parsed.products) ? parsed.products : [],
      overrides: parsed.overrides && typeof parsed.overrides === 'object' ? parsed.overrides : {},
    };
  } catch {
    return empty;
  }
}

function write(plan: SavedPlan): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(plan));
  } catch {
    /* not saved on this device */
  }
}
