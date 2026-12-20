import {
  Component,
  HostListener,
  OnDestroy,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';
import { DatePipe } from '@angular/common';
import { AccessService, UnauthorizedError } from './access.service';
import { FilesService, MAX_STORED_FILE_BYTES, type StoredFile } from './files.service';
import { UploadCancelledError } from './http';
import { formatBytes } from './translation.models';

type View = 'locked' | 'loading' | 'ready' | 'error';

export type Kind = 'sheet' | 'doc' | 'pdf' | 'slides' | 'image' | 'other';

/** Filter order, and the label each kind gets in the filter row. */
const KINDS: ReadonlyArray<{ kind: Kind; label: string }> = [
  { kind: 'sheet', label: 'Spreadsheets' },
  { kind: 'doc', label: 'Documents' },
  { kind: 'pdf', label: 'PDFs' },
  { kind: 'slides', label: 'Slides' },
  { kind: 'image', label: 'Images' },
  { kind: 'other', label: 'Other' },
];

const KIND_BY_EXTENSION: Record<string, Kind> = {
  xlsx: 'sheet', xlsm: 'sheet', xlsb: 'sheet', xls: 'sheet', xltx: 'sheet',
  csv: 'sheet', tsv: 'sheet', ods: 'sheet', numbers: 'sheet',
  docx: 'doc', doc: 'doc', odt: 'doc', rtf: 'doc', txt: 'doc', md: 'doc', pages: 'doc',
  pdf: 'pdf',
  pptx: 'slides', ppt: 'slides', odp: 'slides', key: 'slides',
  png: 'image', jpg: 'image', jpeg: 'image', gif: 'image', webp: 'image',
  bmp: 'image', heic: 'image', svg: 'image', tif: 'image', tiff: 'image',
};

interface Upload {
  /** Local handle; the server id does not exist until the upload starts. */
  ref: number;
  file: Blob;
  name: string;
  state: 'queued' | 'uploading' | 'failed';
  progress: number;
  error?: string;
  /** False for failures that would only fail again, such as an oversized file. */
  retryable?: boolean;
  controller?: AbortController;
}

/**
 * Personal file storage: drop, browse or paste files in, download or delete
 * them later from any device.
 *
 * Shares the Notes password through AccessService, so the two sections lock
 * and unlock together. Uploads run one at a time through a small queue, each
 * going straight to Blob Storage.
 */
@Component({
  selector: 'app-files',
  imports: [DatePipe],
  templateUrl: './files.component.html',
  styleUrl: './files.component.css',
})
export class FilesComponent implements OnDestroy {
  private readonly api = inject(FilesService);
  private readonly access = inject(AccessService);

  readonly formatBytes = formatBytes;
  readonly maxBytes = MAX_STORED_FILE_BYTES;

  /** The password this list was loaded with; trails `access.key` while unlocking. */
  private key: string | null = null;

  readonly view = signal<View>(this.access.key() ? 'loading' : 'locked');
  readonly files = signal<StoredFile[]>([]);
  readonly uploads = signal<Upload[]>([]);
  readonly error = signal<string | null>(null);
  readonly password = signal('');
  readonly unlocking = signal(false);
  readonly dragging = signal(false);
  readonly query = signal('');
  readonly kindFilter = signal<Kind | 'all'>('all');
  /** Ids with a download or delete in flight. */
  readonly pending = signal<ReadonlySet<string>>(new Set());

  /** The kinds present, with counts, in filter order. */
  readonly kinds = computed(() => {
    const counts = new Map<Kind, number>();
    for (const file of this.files()) {
      const kind = kindOf(file.name);
      counts.set(kind, (counts.get(kind) ?? 0) + 1);
    }
    return KINDS.filter(({ kind }) => counts.has(kind)).map((k) => ({ ...k, count: counts.get(k.kind)! }));
  });

  readonly visible = computed(() => {
    const kind = this.kindFilter();
    const terms = this.query().toLowerCase().split(/\s+/).filter(Boolean);
    return this.files().filter((file) => {
      if (kind !== 'all' && kindOf(file.name) !== kind) return false;
      const name = file.name.toLowerCase();
      return terms.every((term) => name.includes(term));
    });
  });

  readonly summary = computed(() => {
    const files = this.files();
    const total = files.reduce((sum, f) => sum + f.size, 0);
    return `${files.length} ${files.length === 1 ? 'file' : 'files'} · ${formatBytes(total)}`;
  });

  readonly uploading = computed(() => this.uploads().some((u) => u.state !== 'failed'));

  private nextRef = 0;
  private draining = false;
  private readonly removeLockGuard: () => void;

  constructor() {
    // Notes shares the password, so unlocking or locking there applies here,
    // and a password remembered from earlier in this tab loads the list.
    effect(() => {
      const key = this.access.key();
      untracked(() => {
        if (key && key !== this.key) {
          this.key = key;
          void this.load();
        } else if (!key && this.key) {
          this.resetToLocked(null);
        }
      });
    });

    this.removeLockGuard = this.access.addLockGuard(
      () => !this.uploading() || confirm('Files are still uploading. Lock anyway and cancel them?')
    );
  }

  ngOnDestroy(): void {
    this.removeLockGuard();
  }

  // --- lock / unlock -------------------------------------------------------------

  onPasswordInput(event: Event): void {
    this.password.set((event.target as HTMLInputElement).value);
    this.error.set(null);
  }

  async unlock(event: Event): Promise<void> {
    event.preventDefault();
    const attempt = this.password();
    if (!attempt || this.unlocking()) return;

    // The server is the judge: a wrong password comes back as a 401 from load.
    this.key = attempt;
    this.unlocking.set(true);
    const ok = await this.load();
    this.unlocking.set(false);

    if (ok) {
      this.access.remember(attempt);
      this.password.set('');
    }
  }

  /** Locks Files and Notes together; the lock guards ask first if work would be lost. */
  lock(): void {
    this.access.lock();
  }

  private resetToLocked(message: string | null): void {
    for (const upload of this.uploads()) upload.controller?.abort();
    this.uploads.set([]);
    this.access.forget();
    this.key = null;
    this.files.set([]);
    this.query.set('');
    this.kindFilter.set('all');
    this.pending.set(new Set());
    this.error.set(message);
    this.view.set('locked');
  }

  // --- list ----------------------------------------------------------------------

  /** Reloads the list. A background refresh leaves the current list up if it fails. */
  async load(background = false): Promise<boolean> {
    const key = this.key;
    if (!key) return false;
    if (!background) {
      // While unlocking, the password form stays up until the server answers.
      if (this.view() !== 'locked') this.view.set('loading');
      this.error.set(null);
    }

    try {
      const files = await this.api.list(key);
      if (key !== this.key) return false; // locked while the request was out
      this.files.set(files);
      this.view.set('ready');
      return true;
    } catch (err) {
      if (key !== this.key) return false;
      if (err instanceof UnauthorizedError) {
        this.resetToLocked(err.message);
      } else if (!background) {
        this.error.set(messageOf(err));
        if (this.view() !== 'locked') this.view.set('error');
      }
      return false;
    }
  }

  setQuery(event: Event): void {
    this.query.set((event.target as HTMLInputElement).value);
  }

  kindOf(name: string): Kind {
    return kindOf(name);
  }

  /** Short type label for the badge, e.g. XLSX. */
  badge(name: string): string {
    const dot = name.lastIndexOf('.');
    const ext = dot > 0 ? name.slice(dot + 1) : '';
    return ext && ext.length <= 5 ? ext.toUpperCase() : 'FILE';
  }

  // --- adding files --------------------------------------------------------------

  onFileInput(event: Event): void {
    const input = event.target as HTMLInputElement;
    this.enqueue(Array.from(input.files ?? []).map((file) => ({ file, name: file.name })));
    // Reset so picking the same file again still fires a change event.
    input.value = '';
  }

  onDragOver(event: DragEvent): void {
    // Always cancel the default, or the browser navigates away to the file.
    event.preventDefault();
    this.dragging.set(true);
  }

  onDragLeave(): void {
    this.dragging.set(false);
  }

  onDrop(event: DragEvent): void {
    event.preventDefault();
    this.dragging.set(false);
    this.enqueue(Array.from(event.dataTransfer?.files ?? []).map((file) => ({ file, name: file.name })));
  }

  /**
   * Pasting anywhere on the page, outside a text field or the notes editor,
   * stores whatever files are on the clipboard. That is mostly screenshots,
   * which arrive named "image.png" and get a dated name instead.
   */
  @HostListener('document:paste', ['$event'])
  onPaste(event: ClipboardEvent): void {
    if (this.view() !== 'ready' || isEditable(event.target)) return;
    const files = clipboardFiles(event.clipboardData);
    if (!files.length) return;
    event.preventDefault();
    this.enqueue(files.map((file) => ({ file, name: pastedName(file) })));
  }

  // --- upload queue --------------------------------------------------------------

  private enqueue(items: Array<{ file: Blob; name: string }>): void {
    if (!items.length) return;
    const added = items.map(({ file, name }): Upload => {
      const tooBig = file.size > MAX_STORED_FILE_BYTES;
      return {
        ref: this.nextRef++,
        file,
        name,
        state: tooBig ? 'failed' : 'queued',
        progress: 0,
        ...(tooBig
          ? { error: `${formatBytes(file.size)} is over the ${formatBytes(MAX_STORED_FILE_BYTES)} limit.` }
          : {}),
      };
    });
    this.uploads.update((list) => [...list, ...added]);
    void this.drain();
  }

  /** Uploads queued files one at a time until none are left. */
  private async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      for (;;) {
        const key = this.key;
        const next = this.uploads().find((u) => u.state === 'queued');
        if (!key || !next) return;

        const controller = new AbortController();
        this.patchUpload(next.ref, { state: 'uploading', progress: 0, error: undefined, controller });

        try {
          const stored = await this.api.upload(
            key,
            next.file,
            next.name,
            (progress) => this.patchUpload(next.ref, { progress }),
            controller.signal
          );
          if (key !== this.key) return;
          this.files.update((list) => [stored, ...list]);
          this.dropUpload(next.ref);
        } catch (err) {
          if (key !== this.key) return;
          if (err instanceof UnauthorizedError) {
            this.resetToLocked(err.message);
            return;
          }
          if (controller.signal.aborted || err instanceof UploadCancelledError) {
            this.dropUpload(next.ref);
          } else {
            this.patchUpload(next.ref, {
              state: 'failed',
              error: messageOf(err),
              retryable: true,
              controller: undefined,
            });
          }
        }
      }
    } finally {
      this.draining = false;
    }
  }

  cancelUpload(upload: Upload): void {
    if (upload.controller) upload.controller.abort();
    else this.dropUpload(upload.ref);
  }

  retryUpload(upload: Upload): void {
    this.patchUpload(upload.ref, { state: 'queued', progress: 0, error: undefined });
    void this.drain();
  }

  dismissUpload(upload: Upload): void {
    this.dropUpload(upload.ref);
  }

  private patchUpload(ref: number, patch: Partial<Upload>): void {
    this.uploads.update((list) => list.map((u) => (u.ref === ref ? { ...u, ...patch } : u)));
  }

  private dropUpload(ref: number): void {
    this.uploads.update((list) => list.filter((u) => u.ref !== ref));
  }

  // --- download / delete -----------------------------------------------------------

  async download(file: StoredFile): Promise<void> {
    const key = this.key;
    if (!key || this.pending().has(file.id)) return;
    this.setPending(file.id, true);
    this.error.set(null);

    try {
      const url = await this.api.downloadUrl(key, file.id);
      // The link carries an attachment disposition, so following it saves the
      // file instead of leaving the page.
      const link = document.createElement('a');
      link.href = url;
      link.rel = 'noopener';
      document.body.appendChild(link);
      link.click();
      link.remove();
    } catch (err) {
      this.actionFailed(key, err);
    } finally {
      this.setPending(file.id, false);
    }
  }

  async remove(file: StoredFile): Promise<void> {
    const key = this.key;
    if (!key || this.pending().has(file.id)) return;
    if (!confirm(`Delete "${file.name}"? This cannot be undone.`)) return;
    this.setPending(file.id, true);
    this.error.set(null);

    try {
      await this.api.remove(key, file.id);
      if (key === this.key) this.files.update((list) => list.filter((f) => f.id !== file.id));
    } catch (err) {
      this.actionFailed(key, err);
    } finally {
      this.setPending(file.id, false);
    }
  }

  private actionFailed(key: string, err: unknown): void {
    if (key !== this.key) return;
    if (err instanceof UnauthorizedError) {
      this.resetToLocked(err.message);
      return;
    }
    this.error.set(messageOf(err));
    // The usual cause is a change made on another device, so resync.
    void this.load(true);
  }

  private setPending(id: string, on: boolean): void {
    this.pending.update((ids) => {
      const next = new Set(ids);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  // --- page lifecycle ----------------------------------------------------------

  /** Coming back to the tab: pick up files added or deleted on another device. */
  @HostListener('document:visibilitychange')
  onVisibilityChange(): void {
    if (document.visibilityState === 'visible' && this.view() === 'ready' && !this.uploading()) {
      void this.load(true);
    }
  }

  @HostListener('window:beforeunload', ['$event'])
  onBeforeUnload(event: BeforeUnloadEvent): void {
    if (this.uploading()) {
      event.preventDefault();
      event.returnValue = '';
    }
  }
}

function kindOf(name: string): Kind {
  const dot = name.lastIndexOf('.');
  return (dot > 0 && KIND_BY_EXTENSION[name.slice(dot + 1).toLowerCase()]) || 'other';
}

function isEditable(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    !!target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])')
  );
}

function clipboardFiles(data: DataTransfer | null): File[] {
  if (!data) return [];
  const files = Array.from(data.files);
  if (files.length) return files;
  // Some browsers expose pasted images only through `items`.
  return Array.from(data.items)
    .filter((item) => item.kind === 'file')
    .map((item) => item.getAsFile())
    .filter((f): f is File => !!f);
}

/** Screenshots paste as "image.png"; give them a name that sorts and says when. */
function pastedName(file: File): string {
  if (file.name && !/^image\.\w+$/i.test(file.name)) return file.name;
  const subtype = file.type.split('/')[1]?.replace(/\+.*$/, '') ?? '';
  const ext = subtype === 'jpeg' ? 'jpg' : subtype || 'png';
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const date = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const time = `${pad(d.getHours())}.${pad(d.getMinutes())}.${pad(d.getSeconds())}`;
  return `Screenshot ${date} at ${time}.${ext}`;
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : 'Something went wrong.';
}
