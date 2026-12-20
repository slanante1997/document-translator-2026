import { Injectable, signal } from '@angular/core';

/**
 * Where the password is kept once the server has accepted it. Session storage
 * lasts only for the browser tab's lifetime, then the password is asked again.
 * The password itself is checked server-side on every request (see
 * netlify/lib/notes.mts); the browser holds no copy of the expected value.
 */
const KEY_STORAGE = 'notes.key';

/** The server rejected the password; the caller should ask for it again. */
export class UnauthorizedError extends Error {}

/**
 * The password for the private sections, Notes and Files. They share it, so
 * unlocking or locking either one applies to both: each section watches `key`
 * and follows along.
 */
@Injectable({ providedIn: 'root' })
export class AccessService {
  readonly key = signal<string | null>(readStoredKey());

  private readonly lockGuards = new Set<() => boolean>();

  /** Call only after the server has accepted `key`. */
  remember(key: string): void {
    storeKey(key);
    this.key.set(key);
  }

  /** Forgets the password unconditionally, e.g. after the server rejected it. */
  forget(): void {
    forgetStoredKey();
    this.key.set(null);
  }

  /** The Lock button: forgets the password unless a section vetoes it. */
  lock(): void {
    for (const allow of this.lockGuards) {
      if (!allow()) return;
    }
    this.forget();
  }

  /**
   * Lets a section veto `lock()`, for instance to confirm before unsaved work
   * is thrown away. Returns a function that removes the guard.
   */
  addLockGuard(allow: () => boolean): () => void {
    this.lockGuards.add(allow);
    return () => this.lockGuards.delete(allow);
  }
}

/** URI-encoded because header values cannot carry arbitrary Unicode. */
export function keyHeader(key: string): Record<string, string> {
  return { 'x-notes-key': encodeURIComponent(key) };
}

// Storage can throw in private windows or with site data blocked; the
// sections then simply ask for the password on every visit.
function readStoredKey(): string | null {
  try {
    return sessionStorage.getItem(KEY_STORAGE);
  } catch {
    return null;
  }
}

function storeKey(key: string): void {
  try {
    sessionStorage.setItem(KEY_STORAGE, key);
  } catch {
    /* not remembered for this tab */
  }
}

function forgetStoredKey(): void {
  try {
    sessionStorage.removeItem(KEY_STORAGE);
  } catch {
    /* nothing stored */
  }
}
