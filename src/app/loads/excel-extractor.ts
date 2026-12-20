/**
 * Pure parser for turning pasted Excel/Sheets rows (dates and SN#s) into a
 * single-line `date-SN#, date-SN#` string. Kept free of Angular so it is easy
 * to read and test.
 */

export interface ExtractOptions {
  skipHeader?: boolean;
  dateCol?: number;
  snCol?: number;
}

export interface ExtractResult {
  output: string;
  count: number;
  skipped: number;
  columnCount: number;
  firstRow: string[];
  headerDetected: boolean;
}

const DATE_HEADER = /^(date|day|ship\s*date|prod(uction)?\s*date)$/i;
const SN_HEADER = /^(sn#?|s\/n|serial(\s*(#|no\.?|num(ber)?))?)$/i;

/**
 * Parses pasted Excel/Sheets rows (TSV, CSV, or multi-space columns) and
 * formats each row as `date-SN#`, joined into one comma-separated line.
 */
export function extractDateSnString(raw: string, opts: ExtractOptions = {}): ExtractResult {
  const rows = parseTable(raw);
  if (!rows.length) {
    return { output: '', count: 0, skipped: 0, columnCount: 0, firstRow: [], headerDetected: false };
  }

  const columnCount = rows.reduce((max, r) => Math.max(max, r.length), 0);
  const dateCol = clampCol(opts.dateCol ?? 0, columnCount);
  const snCol = clampCol(opts.snCol ?? (columnCount > 1 ? 1 : 0), columnCount);
  const firstRow = rows[0];
  const headerDetected = looksLikeHeader(firstRow, dateCol, snCol);

  const start = opts.skipHeader ? 1 : 0;
  const pairs: string[] = [];
  let skipped = 0;

  for (let i = start; i < rows.length; i++) {
    const row = rows[i];
    const date = (row[dateCol] ?? '').trim();
    const sn = (row[snCol] ?? '').trim();
    if (date && sn) {
      pairs.push(`${date}-${sn}`);
    } else {
      skipped++;
    }
  }

  return {
    output: pairs.join(', '),
    count: pairs.length,
    skipped,
    columnCount,
    firstRow,
    headerDetected,
  };
}

function parseTable(raw: string): string[][] {
  const lines = raw.split(/\r\n|\n|\r/);
  const rows: string[][] = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    let cells: string[];
    if (line.includes('\t')) {
      cells = line.split('\t');
    } else if (line.includes(',')) {
      cells = splitCsvLine(line);
    } else {
      cells = line.trim().split(/\s{2,}/);
    }
    const cleaned = cells.map(cleanCell);
    if (cleaned.some((c) => c.length > 0)) rows.push(cleaned);
  }
  return rows;
}

function splitCsvLine(line: string): string[] {
  const cells: string[] = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      cells.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  cells.push(cur);
  return cells;
}

function cleanCell(raw: string): string {
  let s = raw.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    s = s.slice(1, -1).replace(/""/g, '"').trim();
  }
  return s;
}

function looksLikeHeader(row: string[], dateCol: number, snCol: number): boolean {
  const a = (row[dateCol] ?? '').trim();
  const b = (row[snCol] ?? '').trim();
  return DATE_HEADER.test(a) || SN_HEADER.test(b) || (DATE_HEADER.test(b) && SN_HEADER.test(a));
}

function clampCol(index: number, count: number): number {
  if (count <= 0) return 0;
  return Math.max(0, Math.min(index, count - 1));
}
