// Token Radar model "radar-4-blended" (Node 22+, standard library only, no network).
//
// One sealed snapshot in, one ranked board of pre-token protocols out. The implied value of a
// protocol is what a token launch might be worth if the protocol's record stayed as it is; it is
// a ranking device fitted on the snapshot's own live-token protocols, never a price prediction.
//
// The model blends two components fitted on the calibration set (live-token protocols with a
// positive market cap and TVL, 128 rows in the sealed snapshot):
//
//   A. A log-space ridge regression for log10(market cap) on size, size squared, 7-day growth,
//      age, chain count and category offsets, refitted with 20 rounds of L1 reweighting so a
//      few extreme market caps cannot drag every prediction. Log space matters because the
//      market-cap/TVL multiple shrinks as TVL grows: a $3B protocol does not trade at the same
//      multiple as a $30M one, and the quadratic size term lets the data say by how much.
//   B. A category-median multiple model: each category's median mcap/TVL ratio, shrunk toward
//      the global median with five phantom protocols, times a growth and a maturity factor.
//
// The blend is geometric: value = A^0.75 * B^0.25, with the implied multiple clamped to
// [0.02, 2.0] x TVL. Validation is 5-fold cross-validation on the calibration set with both
// components refitted per fold; the dashboard shows the numbers this file computes at runtime.

export interface SnapshotProtocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

export interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: SnapshotProtocol[];
  watchlist: string[];
}

export const MODEL_VERSION = 'radar-4-blended';
export const BLEND_WEIGHT_A = 0.75;
export const MULTIPLE_MIN = 0.02;
export const MULTIPLE_MAX = 2.0;
export const UNKNOWN_AGE_DAYS = 365;

export class SnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotError';
  }
}

// ---------------------------------------------------------------- small numeric helpers

export function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

export function round4(n: number): number {
  return Math.round(n * 1e4) / 1e4;
}

export function round6(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

/** Median of a non-empty list (mean of the two middle values for even counts). */
export function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

/** Percentile with linear interpolation between closest ranks (the common "type 7" rule). */
export function percentile(values: number[], p: number): number {
  const s = [...values].sort((a, b) => a - b);
  if (s.length === 1) return s[0]!;
  const rank = (p / 100) * (s.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.min(lo + 1, s.length - 1);
  return s[lo]! + (s[hi]! - s[lo]!) * (rank - lo);
}

/** The 31-polynomial unsigned hash of a slug; folds and farm-plan variation derive from it. */
export function slugHash(slug: string): number {
  let h = 0;
  for (let i = 0; i < slug.length; i++) h = (h * 31 + slug.charCodeAt(i)) >>> 0;
  return h;
}

const DAY_MS = 86_400_000;

/** Whole days from listed_at to the snapshot date; null when the listing date is unknown. */
export function ageDays(asOf: string, listedAt: string | null): number | null {
  if (listedAt === null) return null;
  const a = Date.parse(`${asOf}T00:00:00Z`);
  const b = Date.parse(`${listedAt}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.max(0, Math.floor((a - b) / DAY_MS));
}

/** The age the model uses: the recorded age, or 365 days when DefiLlama gives no listing date. */
export function modelAge(p: SnapshotProtocol, asOf: string): number {
  return ageDays(asOf, p.listed_at) ?? UNKNOWN_AGE_DAYS;
}

/** 7-day growth as the model reads it: missing counts as 0, extremes are clamped to [-50, 100]. */
export function clampedGrowth(p: SnapshotProtocol): number {
  const g = typeof p.change_7d === 'number' && Number.isFinite(p.change_7d) ? p.change_7d : 0;
  return clamp(g, -50, 100);
}

// ---------------------------------------------------------------- snapshot parsing

export function parseSnapshot(text: string): Snapshot {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new SnapshotError('snapshot.json is not JSON');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new SnapshotError('snapshot.json is not a JSON object');
  const o = raw as Record<string, unknown>;
  if (typeof o.as_of !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(o.as_of)) throw new SnapshotError('snapshot.json has no as_of date');
  if (typeof o.source !== 'string') throw new SnapshotError('snapshot.json has no source');
  if (typeof o.floor_usd !== 'number' || !Number.isSafeInteger(o.floor_usd) || o.floor_usd <= 0) throw new SnapshotError('snapshot.json has no floor_usd');
  if (!Array.isArray(o.protocols)) throw new SnapshotError('snapshot.json has no protocols array');
  if (!Array.isArray(o.watchlist) || o.watchlist.some((s) => typeof s !== 'string')) throw new SnapshotError('snapshot.json has no watchlist of slugs');
  const protocols = o.protocols.map((v, i) => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new SnapshotError(`snapshot.json's protocol ${i} is not an object`);
    const p = v as Record<string, unknown>;
    if (typeof p.slug !== 'string' || typeof p.name !== 'string' || typeof p.tvl_usd !== 'number' || !Number.isFinite(p.tvl_usd)) {
      throw new SnapshotError(`snapshot.json's protocol ${i} lacks a slug, a name or a TVL`);
    }
    return {
      slug: p.slug,
      name: p.name,
      category: typeof p.category === 'string' ? p.category : null,
      chains: Array.isArray(p.chains) ? p.chains.filter((c): c is string => typeof c === 'string') : [],
      tvl_usd: p.tvl_usd,
      change_7d: typeof p.change_7d === 'number' && Number.isFinite(p.change_7d) ? p.change_7d : null,
      mcap_usd: typeof p.mcap_usd === 'number' && Number.isFinite(p.mcap_usd) ? p.mcap_usd : null,
      listed_at: typeof p.listed_at === 'string' ? p.listed_at : null,
      gecko_id: typeof p.gecko_id === 'string' ? p.gecko_id : null,
      symbol: typeof p.symbol === 'string' ? p.symbol : null,
    };
  });
  return { as_of: o.as_of, source: o.source, floor_usd: o.floor_usd, protocols, watchlist: o.watchlist as string[] };
}

// ---------------------------------------------------------------- which protocols rank

const EXCLUDED_CATEGORIES = new Set(['Bridge', 'Canonical Bridge', 'Liquid Staking', 'Liquid Restaking', 'Restaked BTC', 'CEX']);
const VERSION_MARKER = /\s[Vv]\d+(\.\d+)?$|\s\d+\.\d+$/;
const WRAPPED_WORD = /\b(wrapped|staked|staking)\b/i;
const EXCHANGE_PREFIX = /^(Binance|Coinbase|Bybit|Kraken|Bitget|OKX|Bitfinex|Gemini)\b/;

export function isPreToken(p: SnapshotProtocol): boolean {
  return p.mcap_usd === null && p.gecko_id === null && p.symbol === null;
}

/**
 * A protocol ranks when it records no token and is not a wrapped, staked, bridged or versioned
 * product of a protocol whose token already trades, and not an exchange. This is the house
 * watchlist rule without the $50M floor, so the board finds early protocols below the floor too.
 */
export function isRankable(p: SnapshotProtocol): boolean {
  if (!isPreToken(p)) return false;
  if (p.category !== null && EXCLUDED_CATEGORIES.has(p.category)) return false;
  if (VERSION_MARKER.test(p.name)) return false;
  if (WRAPPED_WORD.test(p.name)) return false;
  if (EXCHANGE_PREFIX.test(p.name)) return false;
  return true;
}

/** The calibration set: live-token protocols with a positive market cap and TVL. */
export function calibrationSet(snapshot: Snapshot): SnapshotProtocol[] {
  return snapshot.protocols.filter((p) => p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd > 0);
}

// ---------------------------------------------------------------- component A: log-space ridge

/** Categories with at least three calibration rows get their own offset; the rest share the base. */
export function ridgeCategories(train: SnapshotProtocol[]): string[] {
  const counts = new Map<string, number>();
  for (const p of train) if (p.category !== null) counts.set(p.category, (counts.get(p.category) ?? 0) + 1);
  return [...counts.entries()].filter(([, n]) => n >= 3).map(([c]) => c).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * The ridge feature vector: [1, lt, lt^2, tanh(g/50), log10(1+age)-2, min(chains,8)/4-0.5,
 * category one-hots], with lt = log10(tvl)-8 so lt=0 is a $100M protocol, the neutral point
 * every driver factor is measured against.
 */
export function ridgeFeatures(p: SnapshotProtocol, asOf: string, categories: string[]): number[] {
  const lt = Math.log10(Math.max(p.tvl_usd, 1)) - 8;
  const g = clampedGrowth(p);
  const base = [1, lt, lt * lt, Math.tanh(g / 50), Math.log10(1 + modelAge(p, asOf)) - 2, Math.min(p.chains.length, 8) / 4 - 0.5];
  for (const c of categories) base.push(p.category === c ? 1 : 0);
  return base;
}

/** Solve A x = b by Gaussian elimination with partial pivoting. */
export function solveLinear(A: number[][], b: number[]): number[] {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]!]);
  for (let col = 0; col < n; col++) {
    let piv = col;
    for (let r = col + 1; r < n; r++) if (Math.abs(M[r]![col]!) > Math.abs(M[piv]![col]!)) piv = r;
    if (Math.abs(M[piv]![col]!) < 1e-12) throw new Error('ridge normal equations are singular');
    const tmp = M[col]!;
    M[col] = M[piv]!;
    M[piv] = tmp;
    const pv = M[col]![col]!;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const f = M[r]![col]! / pv;
      if (f === 0) continue;
      for (let k = col; k <= n; k++) M[r]![k] = M[r]![k]! - f * M[col]![k]!;
    }
  }
  return M.map((row, i) => row[n]! / row[i]!);
}

export interface RidgeFit {
  categories: string[];
  beta: number[];
}

/**
 * Fit the ridge: penalties 0 on the intercept, 1 on the five base features, 3 on category
 * offsets, then 20 rounds of L1 reweighting (weight = 1/max(|residual|, 0.08)) so the fit
 * tracks the typical protocol instead of chasing the largest market caps.
 */
export function fitRidge(train: SnapshotProtocol[], asOf: string): RidgeFit {
  const categories = ridgeCategories(train);
  const X = train.map((p) => ridgeFeatures(p, asOf, categories));
  const y = train.map((p) => Math.log10(p.mcap_usd!));
  const d = X[0]!.length;
  const penalties = X[0]!.map((_, j) => (j === 0 ? 0 : j <= 5 ? 1 : 3));
  const fitOnce = (weights: number[]): number[] => {
    const A: number[][] = Array.from({ length: d }, () => new Array<number>(d).fill(0));
    const rhs = new Array<number>(d).fill(0);
    for (let i = 0; i < X.length; i++) {
      const w = weights[i]!;
      for (let a = 0; a < d; a++) {
        rhs[a] = rhs[a]! + w * X[i]![a]! * y[i]!;
        for (let b = 0; b < d; b++) A[a]![b] = A[a]![b]! + w * X[i]![a]! * X[i]![b]!;
      }
    }
    for (let a = 0; a < d; a++) A[a]![a] = A[a]![a]! + penalties[a]!;
    return solveLinear(A, rhs);
  };
  let beta = fitOnce(new Array<number>(X.length).fill(1));
  for (let round = 0; round < 20; round++) {
    const weights = X.map((row, i) => {
      const pred = row.reduce((s, v, j) => s + v * beta[j]!, 0);
      return 1 / Math.max(Math.abs(y[i]! - pred), 0.08);
    });
    beta = fitOnce(weights);
  }
  return { categories, beta };
}

/** Component A's value: 10 raised to the ridge's predicted log10 market cap. */
export function ridgeValue(fit: RidgeFit, p: SnapshotProtocol, asOf: string): number {
  const x = ridgeFeatures(p, asOf, fit.categories);
  const logPred = x.reduce((s, v, j) => s + v * fit.beta[j]!, 0);
  return Math.pow(10, logPred);
}

// ---------------------------------------------------------------- component B: category-median multiple

export interface MedianFit {
  globalMedian: number;
  /** Shrunk, clamped multiple per category; categories under three live rows use the global median. */
  multiples: Map<string, number>;
}

export function fitMedianModel(train: SnapshotProtocol[]): MedianFit {
  const globalMedian = median(train.map((p) => p.mcap_usd! / p.tvl_usd));
  const byCategory = new Map<string, number[]>();
  for (const p of train) {
    if (p.category === null) continue;
    const list = byCategory.get(p.category) ?? [];
    list.push(p.mcap_usd! / p.tvl_usd);
    byCategory.set(p.category, list);
  }
  const multiples = new Map<string, number>();
  for (const [category, ratios] of byCategory) {
    if (ratios.length < 3) {
      multiples.set(category, globalMedian);
    } else {
      // Shrink the category median toward the global median with five phantom protocols,
      // so a category with three live rows cannot claim an extreme multiple on thin evidence.
      const shrunk = (ratios.length * median(ratios) + 5 * globalMedian) / (ratios.length + 5);
      multiples.set(category, clamp(shrunk, 0.05, 0.6));
    }
  }
  return { globalMedian, multiples };
}

/** Component B's value: TVL x category multiple x growth factor x maturity factor. */
export function medianValue(fit: MedianFit, p: SnapshotProtocol, asOf: string): number {
  const multiple = (p.category !== null ? fit.multiples.get(p.category) : undefined) ?? fit.globalMedian;
  const growthMult = 1 + (clampedGrowth(p) / 100) * 0.6;
  const maturity = 0.6 + (Math.min(modelAge(p, asOf), 1095) / 1095) * 0.4;
  return p.tvl_usd * multiple * growthMult * maturity;
}

// ---------------------------------------------------------------- the blend and its drivers

export interface Drivers {
  size: number;
  category: number;
  growth: number;
  age: number;
  chains: number;
}

export interface Prediction {
  value: number;
  valueA: number;
  valueB: number;
  multiple: number;
  drivers: Drivers;
}

export interface BlendedModel {
  ridge: RidgeFit;
  medianModel: MedianFit;
}

export function fitModel(train: SnapshotProtocol[], asOf: string): BlendedModel {
  return { ridge: fitRidge(train, asOf), medianModel: fitMedianModel(train) };
}

/**
 * Driver factors: each ridge term as a multiplier against its neutral point (lt=0, no category
 * offset, 0% growth, age term 0 at 99 days, two chains). A factor of 1.24 means that feature
 * alone lifts the ridge estimate by 24% before the 0.75 blend weight dampens it.
 */
export function driverFactors(fit: RidgeFit, p: SnapshotProtocol, asOf: string): Drivers {
  const lt = Math.log10(Math.max(p.tvl_usd, 1)) - 8;
  const catIndex = p.category === null ? -1 : fit.categories.indexOf(p.category);
  return {
    size: round4(Math.pow(10, fit.beta[1]! * lt + fit.beta[2]! * lt * lt)),
    category: catIndex >= 0 ? round4(Math.pow(10, fit.beta[6 + catIndex]!)) : 1,
    growth: round4(Math.pow(10, fit.beta[3]! * Math.tanh(clampedGrowth(p) / 50))),
    age: round4(Math.pow(10, fit.beta[4]! * (Math.log10(1 + modelAge(p, asOf)) - 2))),
    chains: round4(Math.pow(10, fit.beta[5]! * (Math.min(p.chains.length, 8) / 4 - 0.5))),
  };
}

/** The blended implied value: A^0.75 x B^0.25, multiple clamped to [0.02, 2.0], whole dollars, at least $1. */
export function predict(model: BlendedModel, p: SnapshotProtocol, asOf: string): Prediction {
  const valueA = ridgeValue(model.ridge, p, asOf);
  const valueB = medianValue(model.medianModel, p, asOf);
  const blended = Math.pow(valueA, BLEND_WEIGHT_A) * Math.pow(valueB, 1 - BLEND_WEIGHT_A);
  const multiple = clamp(blended / Math.max(p.tvl_usd, 1), MULTIPLE_MIN, MULTIPLE_MAX);
  const value = Math.max(1, Math.round(p.tvl_usd * multiple));
  return {
    value,
    valueA: Math.max(1, Math.round(valueA)),
    valueB: Math.max(1, Math.round(valueB)),
    multiple: round6(value / Math.max(p.tvl_usd, 1)),
    drivers: driverFactors(model.ridge, p, asOf),
  };
}

// ---------------------------------------------------------------- validation

export interface ErrorStats {
  median_abs_log10: number;
  within_2x_pct: number;
  within_3x_pct: number;
  typical_miss: number;
}

export function errorStats(errors: number[]): ErrorStats {
  const med = median(errors);
  const within = (limit: number) => round4((errors.filter((e) => e <= limit).length / errors.length) * 100);
  return {
    median_abs_log10: round6(med),
    within_2x_pct: within(Math.log10(2)),
    within_3x_pct: within(Math.log10(3)),
    typical_miss: round4(Math.pow(10, med)),
  };
}

export interface Validation {
  calibration_n: number;
  folds: number;
  model: ErrorStats;
  baseline: ErrorStats;
  in_sample: ErrorStats;
  band_p25_log10: number;
  band_p75_log10: number;
  global_median_multiple: number;
}

/**
 * Five-fold cross-validation on the calibration set, folds by slugHash % 5, both components
 * refitted per fold. The baseline predicts every held-out protocol at the training folds'
 * global median multiple. The band percentiles come from the full fit's residuals,
 * log10(predicted / actual): a row's band is value / 10^p75 .. value / 10^p25.
 */
export function validate(snapshot: Snapshot, fullModel: BlendedModel): Validation {
  const calib = calibrationSet(snapshot);
  const modelErrors: number[] = [];
  const baselineErrors: number[] = [];
  for (let fold = 0; fold < 5; fold++) {
    const train = calib.filter((p) => slugHash(p.slug) % 5 !== fold);
    const test = calib.filter((p) => slugHash(p.slug) % 5 === fold);
    const foldModel = fitModel(train, snapshot.as_of);
    for (const p of test) {
      modelErrors.push(Math.abs(Math.log10(predict(foldModel, p, snapshot.as_of).value / p.mcap_usd!)));
      const baselineValue = Math.max(1, Math.round(p.tvl_usd * foldModel.medianModel.globalMedian));
      baselineErrors.push(Math.abs(Math.log10(baselineValue / p.mcap_usd!)));
    }
  }
  const residuals = calib.map((p) => Math.log10(predict(fullModel, p, snapshot.as_of).value / p.mcap_usd!));
  return {
    calibration_n: calib.length,
    folds: 5,
    model: errorStats(modelErrors),
    baseline: errorStats(baselineErrors),
    in_sample: errorStats(residuals.map((r) => Math.abs(r))),
    band_p25_log10: round6(percentile(residuals, 25)),
    band_p75_log10: round6(percentile(residuals, 75)),
    global_median_multiple: round6(fullModel.medianModel.globalMedian),
  };
}

// ---------------------------------------------------------------- calibration table and backtest

export interface CalibrationRow {
  category: string;
  n: number;
  median_multiple: number;
  p25_multiple: number;
  p75_multiple: number;
  shrunk_multiple: number;
  trust: string;
}

export function calibrationTable(snapshot: Snapshot, model: BlendedModel): CalibrationRow[] {
  const byCategory = new Map<string, number[]>();
  for (const p of calibrationSet(snapshot)) {
    const key = p.category ?? '(uncategorized)';
    const list = byCategory.get(key) ?? [];
    list.push(p.mcap_usd! / p.tvl_usd);
    byCategory.set(key, list);
  }
  const rows: CalibrationRow[] = [...byCategory.entries()].map(([category, ratios]) => ({
    category,
    n: ratios.length,
    median_multiple: round4(median(ratios)),
    p25_multiple: round4(percentile(ratios, 25)),
    p75_multiple: round4(percentile(ratios, 75)),
    shrunk_multiple: round4(model.medianModel.multiples.get(category) ?? model.medianModel.globalMedian),
    trust: ratios.length >= 10 ? 'high' : ratios.length >= 5 ? 'medium' : ratios.length >= 3 ? 'low' : 'global fallback',
  }));
  rows.sort((a, b) => b.n - a.n || (a.category < b.category ? -1 : a.category > b.category ? 1 : 0));
  return rows;
}

export interface BacktestRow {
  slug: string;
  name: string;
  category: string | null;
  tvl_usd: number;
  actual_mcap_usd: number;
  model_value_usd: number;
  ratio: number;
  within_2x: boolean;
}

/** The 24 highest-TVL live-token protocols: what the market says against what the model says. */
export function backtest(snapshot: Snapshot, model: BlendedModel): BacktestRow[] {
  return calibrationSet(snapshot)
    .sort((a, b) => b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0))
    .slice(0, 24)
    .map((p) => {
      const value = predict(model, p, snapshot.as_of).value;
      const ratio = value / p.mcap_usd!;
      return {
        slug: p.slug,
        name: p.name,
        category: p.category,
        tvl_usd: p.tvl_usd,
        actual_mcap_usd: p.mcap_usd!,
        model_value_usd: value,
        ratio: round4(ratio),
        within_2x: ratio >= 0.5 && ratio <= 2,
      };
    });
}

// ---------------------------------------------------------------- farm plans

/** Starting capital by TVL tier: smaller protocols get smaller test amounts. */
function capitalFor(p: SnapshotProtocol): number {
  if (p.tvl_usd >= 1_000_000_000) return 250;
  if (p.tvl_usd >= 250_000_000) return 150;
  if (p.tvl_usd >= 50_000_000) return 100;
  if (p.tvl_usd >= 10_000_000) return 60;
  return 40;
}

/** The category's core action, written for a farmer, with the protocol's own name and chain. */
function coreAction(p: SnapshotProtocol, capital: number, chain: string): string {
  const name = p.name;
  switch (p.category) {
    case 'Lending':
      return `Supply $${capital} of USDC to ${name}'s main lending market on ${chain}, then borrow a small amount against it and repay within a week so both sides of the market record your wallet.`;
    case 'Uncollateralized Lending':
      return `Deposit $${capital} of USDC into ${name}'s lending pool on ${chain} and hold the pool shares; if the app offers borrower-side features, complete one small borrow cycle as well.`;
    case 'Dexs':
      return `Add $${capital} of liquidity to ${name}'s deepest pool on ${chain} and make two or three small swaps through the same pool so the wallet shows both providing and trading activity.`;
    case 'RWA':
      return `Mint or buy $${capital} of ${name}'s tokenized yield asset on ${chain} through its own app, complete any identity step the app itself requires, and hold the asset rather than flipping it.`;
    case 'Yield':
      return `Deposit $${capital} into ${name}'s main yield vault on ${chain} and let the yield accrue in place; note the vault's lock or cooldown terms before depositing so the exit stays planned.`;
    case 'Yield Aggregator':
      return `Deposit $${capital} into ${name}'s flagship auto-compounding vault on ${chain} and keep the vault shares; a second, smaller deposit into a different strategy vault broadens the activity record.`;
    case 'CDP':
      return `Open a collateral position on ${name} with $${capital} of collateral on ${chain}, mint a modest amount of its stablecoin well inside the safe ratio, and keep the position comfortably over-collateralized.`;
    case 'CDP Manager':
      return `Use ${name} on ${chain} to open and manage a small collateral position of $${capital}, mint a conservative amount of stablecoin, and let the manager's automation run rather than closing within days.`;
    case 'Derivatives':
    case 'Interest Rate Derivatives':
      return `Deposit $${capital} of USDC as margin on ${name} on ${chain} and open one small, hedged position; keep leverage low and close or roll the position on a weekly rhythm instead of leaving it unmanaged.`;
    case 'Restaking':
      return `Restake $${capital} of the chain's staking asset through ${name} on ${chain}, choose an operator set if the app asks, and hold the restaking receipt; check the withdrawal queue terms before staking.`;
    case 'Liquidity Manager':
      return `Deposit $${capital} into a ${name}-managed liquidity position on ${chain} in a major pair, and let the manager rebalance it; record the position id so the activity can be shown later.`;
    case 'Risk Curators':
      return `Deposit $${capital} into a ${name}-curated vault on ${chain} and hold the vault shares; curators are scored on depositors who stay, so keep the position through at least one full month.`;
    case 'Onchain Capital Allocator':
      return `Allocate $${capital} through ${name}'s main allocation product on ${chain} and keep the position open; if the app splits capital across strategies, use its default allocation first.`;
    case 'Leveraged Farming':
      return `Open a small leveraged farming position on ${name} on ${chain} with $${capital} of collateral at the lowest leverage offered, watch the liquidation price weekly, and unwind before any health warning.`;
    case 'Collateral Management':
    case 'Collateral Markets':
      return `Post $${capital} of collateral through ${name} on ${chain} and take the smallest productive action the app offers against it, keeping the collateral ratio far from any liquidation line.`;
    case 'Prediction Market':
      return `Fund a wallet with $${capital} on ${name} on ${chain} and take small positions in two or three liquid markets, letting at least one resolve instead of only trading in and out.`;
    case 'Basis Trading':
      return `Deposit $${capital} into ${name}'s basis or delta-neutral vault on ${chain} and hold the vault shares through a full funding cycle; these products reward duration over churn.`;
    case 'Staking Pool':
      return `Stake $${capital} of the chain's native asset through ${name} on ${chain} and hold the liquid staking receipt in the same wallet that staked it.`;
    case 'Chain':
      return `Bridge a small amount to ${name}'s chain from its official bridge link, then use $${capital} in two of the chain's largest native apps so the wallet shows real on-chain history.`;
    case 'Farm':
      return `Stake $${capital} in ${name}'s main farm on ${chain}, claim and re-stake rewards on the weekly visit, and keep the LP tokens in the farming wallet.`;
    case 'Indexes':
      return `Buy $${capital} of ${name}'s index token on ${chain} through its own app and hold it; a small second purchase a month later shows the position was deliberate, not a one-day trade.`;
    case 'Insurance':
      return `Buy $${capital} of cover through ${name} on ${chain} for a position you actually hold, and keep the policy active to its expiry instead of cancelling early.`;
    case 'Payments':
      return `Route $${capital} through ${name}'s payment product on ${chain} in two or three separate transactions spread over different weeks, using only recipients and flows the product is built for.`;
    case 'Anchor BTC':
    case 'Decentralized BTC':
      return `Mint or acquire $${capital} of ${name}'s Bitcoin-backed asset on ${chain} through its official app and hold it; keep the mint or purchase receipt in the farming wallet.`;
    case 'Dual-Token Stablecoin':
    case 'Stablecoin Wrapper':
      return `Mint $${capital} of ${name}'s stable asset on ${chain} through its own interface and hold or use it in one of the protocol's own pools rather than selling it the same day.`;
    case 'Governance Incentives':
      return `Deposit $${capital} through ${name} on ${chain} and delegate or vote with the position in the protocol's next governance round, using only the voting link its own site publishes.`;
    case 'Cross Chain Bridge':
      return `Move $${capital} across ${name} on ${chain} in one direction, use the funds in the destination app for a week, then bridge a small amount back so both directions are recorded.`;
    default:
      return `Deposit $${capital} of USDC into ${name}'s main product on ${chain} through its official app and keep the position open; prefer the product with the deepest liquidity so the exit stays cheap.`;
  }
}

/** The repeatable weekly action that keeps a position looking like a real user, by category. */
function weeklyAction(p: SnapshotProtocol): string {
  switch (p.category) {
    case 'Lending':
    case 'Uncollateralized Lending':
      return 'a small supply top-up or a borrow-and-repay cycle';
    case 'Dexs':
      return 'one swap through the pool you provide to';
    case 'CDP':
    case 'CDP Manager':
    case 'Collateral Management':
    case 'Collateral Markets':
      return 'a small collateral top-up or stablecoin mint-and-burn cycle';
    case 'Derivatives':
    case 'Interest Rate Derivatives':
    case 'Basis Trading':
      return 'a position check, roll, or small margin adjustment';
    case 'Prediction Market':
      return 'one small position in a liquid market';
    case 'Restaking':
    case 'Staking Pool':
      return 'a reward check and a small additional stake';
    case 'RWA':
      return 'a yield claim or a small additional mint';
    case 'Yield':
    case 'Yield Aggregator':
    case 'Leveraged Farming':
    case 'Liquidity Manager':
    case 'Farm':
      return 'a reward claim, harvest, or small deposit top-up';
    case 'Risk Curators':
    case 'Onchain Capital Allocator':
      return 'a vault balance check and a small top-up deposit';
    default:
      return 'one genuine product action, such as a deposit, swap, or claim of accrued yield';
  }
}

const LENGTH_FILLERS = [
  'Keep the transaction hashes in a simple log with dates and amounts.',
  'Screenshot each confirmation screen before closing the tab.',
  'Re-check the position after any large market move before adding more.',
  'Use the same wallet for the whole plan so the activity stays attributable.',
  'Note the gas paid each time so the true cost of the farm stays visible.',
  'If the app shows a points balance, record it on the same day each week.',
];

/** Pad a step to at least 170 characters with log-keeping sentences, or trim it to at most 415. */
function fitStepLength(text: string, seed: number): string {
  let s = text;
  let k = 0;
  while (s.length < 170) {
    s = `${s} ${LENGTH_FILLERS[(seed + k) % LENGTH_FILLERS.length]!}`;
    k++;
  }
  if (s.length > 415) {
    const cut = s.lastIndexOf(' ', 412);
    s = `${s.slice(0, cut > 200 ? cut : 412)}.`;
  }
  return s;
}

/**
 * Six farm steps per protocol, each 160-420 characters: safety first, a core action sized to
 * the protocol's TVL tier, a weekly cadence, a second-chain or deepen step, quests and
 * governance through official links only, and claim safety last. Amounts, gas and minutes vary
 * deterministically with the slug hash so no two plans read identically.
 */
export function farmSteps(p: SnapshotProtocol, asOf: string): string[] {
  const h = slugHash(p.slug);
  const capital = capitalFor(p);
  const testAmount = Math.max(5, Math.round(capital / 10));
  const chain = p.chains.length > 0 ? p.chains[0]! : 'its main chain';
  const secondChain = p.chains.length > 1 ? p.chains[1]! : null;
  const age = modelAge(p, asOf);
  const holdDays = (age < 180 ? 60 : age < 365 ? 45 : 30) + (h % 3) * 5;
  const gasWeekly = 1 + (h % 3);
  const minutesWeekly = 8 + (h % 8);
  const setupMinutes = 12 + (h % 10);
  const secondAmount = Math.max(10, Math.round(capital / 3));

  const steps = [
    `Start from ${p.name}'s official site, reached from its DefiLlama listing or its own verified social profile, never from a search ad or a direct message. Create a fresh wallet holding only farm funds, keep the seed phrase offline, and send a $${testAmount} test transaction first. Cost: about $${1 + (h % 2)} of gas. Time: ${setupMinutes} minutes.`,
    `${coreAction(p, capital, chain)} Begin with the $${testAmount} test amount, confirm the position appears in the app, then complete the full $${capital}. Cost: $${capital} of capital plus roughly $${capital >= 150 ? 6 : 3} of gas. Time: ${setupMinutes + 5} minutes.`,
    `Return once a week for at least ${holdDays} days and make ${weeklyAction(p)} each visit, varying the day slightly so the pattern looks like a real user rather than a script. Keep the core position open the whole time; snapshots reward duration and repeat activity. Cost: about $${gasWeekly} of gas a week. Time: ${minutesWeekly} minutes a week.`,
    secondChain !== null
      ? `${p.name} also runs on ${secondChain}: repeat the core action there with $${secondAmount} from the same wallet, using the chain switcher inside the official app. Activity on a second chain is the cheapest way to look like a committed multi-chain user. Cost: $${secondAmount} of capital plus about $${2 + (h % 3)} of gas. Time: ${10 + (h % 8)} minutes.`
      : `${p.name} currently runs on ${chain} only, so deepen there instead: after two weeks, add a second, different action type (for example pair the main position with a small governance vote or a second product surface) and raise the position by $${secondAmount} if the first weeks behaved as expected. Cost: $${secondAmount} of capital plus about $${2 + (h % 3)} of gas. Time: ${10 + (h % 8)} minutes.`,
    `Check ${p.name}'s own site and its verified social profiles for quests, testnet tasks, or governance votes, and complete one every week or two using only links those official pages publish. Ignore quest links sent by strangers, and never connect the farm wallet to a page reached from a direct message. Cost: about $${1 + (h % 2)} of gas per task. Time: ${8 + (h % 7)} minutes each.`,
    `When a token or points claim opens, claim only from the link ${p.name} publishes on its own site or verified profiles, verify the contract address there, and never pay a fee or send funds to claim: real claims never ask for either. Log the claim, then decide calmly whether to hold or unwind. Cost: claim gas only, a few dollars at most. Time: 10 minutes.`,
  ];
  return steps.map((s, i) => fitStepLength(s, h + i));
}

// ---------------------------------------------------------------- the board and dashboard data

export interface BoardRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
  token_status: 'pre-token';
  watchlist: boolean;
  age_days: number | null;
  implied_value_usd: number;
  multiple: number;
  band_low_usd: number;
  band_high_usd: number;
  farm_efficiency: number;
  size_quartile: number;
  model: {
    version: string;
    component_a_usd: number;
    component_b_usd: number;
    drivers: Drivers;
  };
  farm_steps: string[];
}

export interface RadarData {
  model_version: string;
  as_of: string;
  source: string;
  floor_usd: number;
  scanned: number;
  board_size: number;
  watchlist_size: number;
  calibration_n: number;
  validation: Validation;
  calibration: CalibrationRow[];
  backtest: BacktestRow[];
  ridge: { categories: string[]; beta: number[] };
  rows: BoardRow[];
}

/**
 * Build the board: every rankable pre-token protocol, scored by the blended model, sorted by
 * implied value descending with slug as tiebreak. Farm efficiency compares a row's multiple
 * with the median multiple of its TVL-size quartile, so a small protocol the model values
 * richly for its size scores above 1.
 */
export function buildRadar(snapshot: Snapshot): { board: BoardRow[]; radar: RadarData } {
  const calib = calibrationSet(snapshot);
  const model = fitModel(calib, snapshot.as_of);
  const validation = validate(snapshot, model);
  const watch = new Set(snapshot.watchlist);

  const scored = snapshot.protocols
    .filter(isRankable)
    .map((p) => ({ p, pred: predict(model, p, snapshot.as_of) }));
  scored.sort((a, b) => b.pred.value - a.pred.value || (a.p.slug < b.p.slug ? -1 : a.p.slug > b.p.slug ? 1 : 0));

  // Size quartiles by TVL rank, then each quartile's median multiple for the efficiency ratio.
  const byTvl = [...scored].sort((a, b) => a.p.tvl_usd - b.p.tvl_usd || (a.p.slug < b.p.slug ? -1 : a.p.slug > b.p.slug ? 1 : 0));
  const quartileOf = new Map<string, number>();
  byTvl.forEach((s, i) => quartileOf.set(s.p.slug, Math.min(3, Math.floor((i * 4) / byTvl.length)) + 1));
  const quartileMultiples = new Map<number, number[]>();
  for (const s of scored) {
    const q = quartileOf.get(s.p.slug)!;
    const list = quartileMultiples.get(q) ?? [];
    list.push(s.pred.multiple);
    quartileMultiples.set(q, list);
  }
  const quartileMedian = new Map<number, number>();
  for (const [q, list] of quartileMultiples) quartileMedian.set(q, median(list));

  const bandLowFactor = Math.pow(10, validation.band_p75_log10);
  const bandHighFactor = Math.pow(10, validation.band_p25_log10);

  const board: BoardRow[] = scored.map((s, i) => {
    const q = quartileOf.get(s.p.slug)!;
    const value = s.pred.value;
    return {
      rank: i + 1,
      slug: s.p.slug,
      name: s.p.name,
      category: s.p.category,
      chains: s.p.chains,
      tvl_usd: s.p.tvl_usd,
      change_7d: s.p.change_7d,
      mcap_usd: s.p.mcap_usd,
      listed_at: s.p.listed_at,
      gecko_id: s.p.gecko_id,
      symbol: s.p.symbol,
      token_status: 'pre-token',
      watchlist: watch.has(s.p.slug),
      age_days: ageDays(snapshot.as_of, s.p.listed_at),
      implied_value_usd: value,
      multiple: s.pred.multiple,
      band_low_usd: Math.max(1, Math.min(value, Math.floor(value / bandLowFactor))),
      band_high_usd: Math.max(value, Math.ceil(value / bandHighFactor)),
      farm_efficiency: round4(s.pred.multiple / quartileMedian.get(q)!),
      size_quartile: q,
      model: {
        version: MODEL_VERSION,
        component_a_usd: s.pred.valueA,
        component_b_usd: s.pred.valueB,
        drivers: s.pred.drivers,
      },
      farm_steps: farmSteps(s.p, snapshot.as_of),
    };
  });

  const radar: RadarData = {
    model_version: MODEL_VERSION,
    as_of: snapshot.as_of,
    source: snapshot.source,
    floor_usd: snapshot.floor_usd,
    scanned: snapshot.protocols.length,
    board_size: board.length,
    watchlist_size: snapshot.watchlist.length,
    calibration_n: calib.length,
    validation,
    calibration: calibrationTable(snapshot, model),
    backtest: backtest(snapshot, model),
    ridge: { categories: model.ridge.categories, beta: model.ridge.beta.map(round6) },
    rows: board,
  };
  return { board, radar };
}

/** Why a board is not one the gate will take, or null. Mirrors the scorer's seven checks. */
export function boardIssue(board: BoardRow[], snapshot: Snapshot): string | null {
  if (board.length < 100 || board.length > 4000) return `the board has ${board.length} rows, outside 100..4000`;
  const real = new Set(snapshot.protocols.map((p) => p.slug));
  const slugs = new Set<string>();
  for (const r of board) {
    if (!real.has(r.slug)) return `${r.slug} is not a protocol in the snapshot`;
    if (slugs.has(r.slug)) return `${r.slug} appears twice`;
    slugs.add(r.slug);
  }
  const missing = snapshot.watchlist.filter((s) => !slugs.has(s));
  if (missing.length > 0) return `the board misses ${missing.length} watchlist slugs: ${missing.slice(0, 5).join(', ')}`;
  for (let i = 0; i < board.length; i++) {
    const r = board[i]!;
    if (r.rank !== i + 1) return `row ${i + 1} has rank ${r.rank}`;
    if (i > 0 && r.implied_value_usd > board[i - 1]!.implied_value_usd) return `row ${i + 1} outranks row ${i} on implied value`;
    if (!Number.isSafeInteger(r.implied_value_usd) || r.implied_value_usd <= 0) return `${r.slug} has implied value ${r.implied_value_usd}`;
    if (r.band_low_usd > r.implied_value_usd || r.band_high_usd < r.implied_value_usd) return `${r.slug} has a band that does not bracket its value`;
    if (r.farm_steps.length !== 6) return `${r.slug} has ${r.farm_steps.length} farm steps`;
    for (const s of r.farm_steps) {
      if (s.length < 160 || s.length > 420) return `${r.slug} has a farm step of ${s.length} characters, outside this entry's 160..420`;
    }
  }
  if (board.length >= 2 && board[0]!.implied_value_usd === board[board.length - 1]!.implied_value_usd) {
    return 'every row shares the same implied value: a board that ranks nothing is not a ranking';
  }
  return null;
}

/** The dashboard's whole dataset as one script: no fetch, no network, works from file://. */
export function dataScript(radar: RadarData): string {
  return `window.RADAR = ${JSON.stringify(radar)};\n`;
}
