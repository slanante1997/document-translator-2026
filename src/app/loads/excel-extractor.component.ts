import { Component, OnDestroy, computed, signal } from '@angular/core';
import { extractDateSnString } from './excel-extractor';

/**
 * Paste-in utility box for turning two Excel columns (dates and SN#s) into a
 * single-line `date-SN#, date-SN#` string ready to paste into spreadsheets.
 */
@Component({
  selector: 'app-excel-extractor',
  templateUrl: './excel-extractor.component.html',
  styleUrl: './excel-extractor.component.css',
})
export class ExcelExtractorComponent implements OnDestroy {
  readonly raw = signal('');
  readonly skipHeader = signal(false);
  readonly dateCol = signal(0);
  readonly snCol = signal(1);
  readonly copied = signal(false);

  private copyTimer?: ReturnType<typeof setTimeout>;

  readonly result = computed(() =>
    extractDateSnString(this.raw(), {
      skipHeader: this.skipHeader(),
      dateCol: this.dateCol(),
      snCol: this.snCol(),
    })
  );

  readonly columns = computed(() => {
    const { columnCount, firstRow } = this.result();
    return Array.from({ length: columnCount }, (_, i) => {
      const sample = firstRow[i];
      const preview = sample ? ` (${sample.length > 18 ? sample.slice(0, 18) + '…' : sample})` : '';
      return { index: i, label: `Col ${i + 1}${preview}` };
    });
  });

  ngOnDestroy(): void {
    clearTimeout(this.copyTimer);
  }

  onInput(event: Event): void {
    const wasEmpty = !this.raw().trim();
    const next = (event.target as HTMLTextAreaElement).value;
    this.raw.set(next);
    this.copied.set(false);

    if (!next.trim()) {
      this.skipHeader.set(false);
      this.dateCol.set(0);
      this.snCol.set(1);
      return;
    }

    // When pasting into a fresh box, auto-skip an obvious "Date / SN#" header row.
    if (wasEmpty) {
      const probe = extractDateSnString(next, { dateCol: this.dateCol(), snCol: this.snCol() });
      if (probe.headerDetected) this.skipHeader.set(true);
    }
  }

  setSkipHeader(event: Event): void {
    this.skipHeader.set((event.target as HTMLInputElement).checked);
    this.copied.set(false);
  }

  setDateCol(event: Event): void {
    this.dateCol.set(Number((event.target as HTMLSelectElement).value));
    this.copied.set(false);
  }

  setSnCol(event: Event): void {
    this.snCol.set(Number((event.target as HTMLSelectElement).value));
    this.copied.set(false);
  }

  swapColumns(): void {
    const d = this.dateCol();
    const s = this.snCol();
    this.dateCol.set(s);
    this.snCol.set(d);
    this.copied.set(false);
  }

  clear(): void {
    this.raw.set('');
    this.skipHeader.set(false);
    this.dateCol.set(0);
    this.snCol.set(1);
    this.copied.set(false);
  }

  async copy(outputEl: HTMLTextAreaElement): Promise<void> {
    const text = this.result().output;
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      outputEl.focus();
      outputEl.select();
      document.execCommand('copy');
    }
    this.copied.set(true);
    clearTimeout(this.copyTimer);
    this.copyTimer = setTimeout(() => this.copied.set(false), 2000);
  }
}
