/**
 * A starting set of products for the plant, taken from its own spreadsheets
 * so a fresh planner does not have to be typed in from scratch:
 *
 * - lbs per bale and tons per load: the Daily Inventory sheet, whose "Total
 *   Loads" column is tons / tons-per-load with tons = bales x lbs / 2000.
 * - production in bales per day: "Avg. Daily Bales" on the ONP-OCC Tracker's
 *   Loads tab. Mixed Paper is not on that tab; its figure averages the Harris
 *   bale counts on four weekday Inbound Tons sheets.
 *
 * Bales per load is left blank so it is worked out from the weight, matching
 * the inventory sheet's arithmetic. Production is blank where no sheet gives
 * one. Every value is an editable starting point, not a fixed setting.
 */
export interface CommodityTemplate {
  name: string;
  lbsPerBale: number;
  tonsPerLoad: number;
  balesPerDay: number | null;
}

export const PLANT_COMMODITIES: readonly CommodityTemplate[] = [
  { name: 'UBC', lbsPerBale: 1086, tonsPerLoad: 20.34, balesPerDay: 7.17 },
  { name: 'HDPE Color', lbsPerBale: 1451, tonsPerLoad: 22, balesPerDay: 2.08 },
  { name: 'HDPE Natural', lbsPerBale: 1497, tonsPerLoad: 22, balesPerDay: 1.75 },
  { name: 'OCC', lbsPerBale: 1431, tonsPerLoad: 30.25, balesPerDay: 148.6 },
  { name: 'OCC #12', lbsPerBale: 1398, tonsPerLoad: 30.25, balesPerDay: null },
  { name: 'Mixed Paper', lbsPerBale: 1426, tonsPerLoad: 30, balesPerDay: 49.75 },
  { name: 'OP', lbsPerBale: 1534, tonsPerLoad: 22.31, balesPerDay: null },
  { name: 'PET', lbsPerBale: 1352, tonsPerLoad: 22, balesPerDay: 10.33 },
  { name: 'TIN', lbsPerBale: 2167, tonsPerLoad: 32.93, balesPerDay: 3.42 },
  { name: '#5 Plastics', lbsPerBale: 1156, tonsPerLoad: 32.93, balesPerDay: 2.83 },
  { name: 'Mixed Rigid', lbsPerBale: 1075, tonsPerLoad: 22, balesPerDay: 0.71 },
  { name: 'Post Office', lbsPerBale: 1705, tonsPerLoad: 22, balesPerDay: 2.6 },
  { name: 'Single Stream Bales', lbsPerBale: 1333, tonsPerLoad: 28.75, balesPerDay: null },
];
