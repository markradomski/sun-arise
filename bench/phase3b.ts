/**
 * Phase 3B: shared terrain grid validation. Development only.
 *
 * Phase 3A showed a shared height grid is 40-60x faster than independent
 * per-point profiles, but compared it against those per-point profiles — which
 * are themselves wrong by up to 25 minutes on steep ground. That comparison
 * could not establish accuracy.
 *
 * Here every candidate is compared against an independent fine-resolution
 * line-of-sight reference at identical observation points. The reference shares
 * only the terrain provider and the tested curvature model; it does not use the
 * grid, the bin reduction or the interpolation under test.
 */

import { sampleElevations } from "../src/cesium/terrain";
import {
  createHorizonProfile,
  curvatureDropMeters,
  horizonAltitudeAt,
  profileCoverage,
  type HorizonProfile,
} from "../src/solar/horizon";
import { directSunMinutes, sunTimeline } from "../src/solar/exposure";
import { SITES, errorStats, makeProvider, offset, resetTileCounters, round, tileStats, type Site } from "./terrainHorizon";
import type { TerrainProvider } from "cesium";

const DEG = Math.PI / 180;
const BIN_WIDTH_DEG = 2;
const BIN_COUNT = 360 / BIN_WIDTH_DEG;
const HORIZON_RADIUS = 8_000;

export const DATES = {
  summer: new Date(Date.UTC(2025, 11, 21, 0, 0, 0)),
  winter: new Date(Date.UTC(2025, 5, 21, 0, 0, 0)),
  equinox: new Date(Date.UTC(2025, 8, 22, 0, 0, 0)),
};

let provider: TerrainProvider | undefined;
export const log: string[] = [];

function say(line: string) {
  log.push(line);
  console.log(line);
}

async function terrain(): Promise<TerrainProvider> {
  if (!provider) {
    const setup = await makeProvider();
    provider = setup.provider;
    say(`terrain: ${setup.providerName} (${setup.status})`);
  }
  return provider;
}

/* ------------------------------------------------------------------ *
 * Sampling with optional fault injection (section 9)
 * ------------------------------------------------------------------ */

export interface Fault {
  /** Reject the whole request. */
  failAll?: boolean;
  /** Fraction of samples returned as undefined. */
  dropFraction?: number;
  /** Fraction of samples returned as a non-finite or absurd height. */
  corruptFraction?: number;
  /** Only faults requests whose distance from the observer is under this. */
  nearOnlyMeters?: number;
  /** Only faults requests at or beyond this distance. */
  farOnlyMeters?: number;
}

/** Deterministic pseudo-random so fault runs are reproducible. */
function mulberry(seed: number) {
  let a = seed;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface SampleStats {
  requested: number;
  missing: number;
  invalid: number;
  calls: number;
}

/**
 * Rejects heights outside anything Earth's solid surface reaches.
 *
 * `sampleElevations` already filters non-finite values, but a provider can
 * return a finite absurdity, and a 10,000,000 m "mountain" would blank out the
 * sky in every bin while looking like real data.
 */
export function plausibleHeight(h: number | undefined): h is number {
  return h !== undefined && Number.isFinite(h) && h > -500 && h < 9_000;
}

/**
 * Batched elevation sampling that reports what it could not resolve.
 *
 * Returns `undefined` for a position whose height is missing or not finite.
 * Nothing is coerced to zero — treating a missing height as sea level is the
 * failure mode section 9 exists to rule out.
 */
async function sampleHeights(
  positions: { latitude: number; longitude: number; distanceMeters?: number }[],
  stats: SampleStats,
  fault?: Fault,
  seed = 1,
): Promise<(number | undefined)[]> {
  const rand = mulberry(seed);
  const out: (number | undefined)[] = [];
  const chunk = 20_000;

  for (let i = 0; i < positions.length; i += chunk) {
    const slice = positions.slice(i, i + chunk);
    stats.requested += slice.length;
    stats.calls += 1;

    const applies = (p: { distanceMeters?: number }) => {
      if (!fault) return false;
      const d = p.distanceMeters ?? 0;
      if (fault.nearOnlyMeters !== undefined && d >= fault.nearOnlyMeters) return false;
      if (fault.farOnlyMeters !== undefined && d < fault.farOnlyMeters) return false;
      return true;
    };

    // Positions the fault applies to are resolved without asking the
    // provider; the rest are sampled normally, so a near-only or far-only
    // fault leaves the other band genuinely intact.
    const faulted = slice.map(applies);
    const wanted = slice.filter((_, k) => !(faulted[k] && fault?.failAll));

    let sampled: (number | undefined)[] = [];
    if (wanted.length > 0) {
      try {
        sampled = await sampleElevations(await terrain(), wanted);
      } catch {
        sampled = wanted.map(() => undefined);
      }
    }

    let cursor = 0;
    slice.forEach((_, k) => {
      if (faulted[k] && fault?.failAll) {
        stats.missing += 1;
        out.push(undefined);
        return;
      }
      let h = sampled[cursor];
      cursor += 1;

      if (faulted[k] && fault?.dropFraction && rand() < fault.dropFraction) {
        stats.missing += 1;
        out.push(undefined);
        return;
      }
      if (faulted[k] && fault?.corruptFraction && rand() < fault.corruptFraction) {
        // Hand back a value the provider should never produce and let the
        // guard below decide. If it survives, the guard is inadequate.
        h = [Number.NaN, Number.POSITIVE_INFINITY, -1e7, 1e7][Math.floor(rand() * 4)];
      }

      if (!plausibleHeight(h)) {
        if (h === undefined) stats.missing += 1;
        else stats.invalid += 1;
        out.push(undefined);
        return;
      }
      out.push(h);
    });
  }
  return out;
}

function emptyStats(): SampleStats {
  return { requested: 0, missing: 0, invalid: 0, calls: 0 };
}

/* ------------------------------------------------------------------ *
 * Observation points
 * ------------------------------------------------------------------ */

export interface ObsPoint {
  id: string;
  latitude: number;
  longitude: number;
  offsetMeters: number;
  utcOffsetHours: number;
}

/**
 * Base point plus points at 5, 10, 25 and 50 m.
 *
 * Offsets run along a fixed bearing of 270° so the set is reproducible and,
 * at kunanyi and the gorge, moves toward and away from the dominant relief
 * rather than along the contour where terrain visibility barely changes.
 */
export function observationPoints(site: Site): ObsPoint[] {
  const out: ObsPoint[] = [
    {
      id: `${site.id}@0`,
      latitude: site.latitude,
      longitude: site.longitude,
      offsetMeters: 0,
      utcOffsetHours: site.utcOffsetHours,
    },
  ];
  for (const d of [5, 10, 25, 50]) {
    const p = offset(site.latitude, site.longitude, 270, d);
    out.push({
      id: `${site.id}@${d}`,
      ...p,
      offsetMeters: d,
      utcOffsetHours: site.utcOffsetHours,
    });
  }
  return out;
}

/** The bearings the sun occupies across all three dates, on the 2° grid. */
export function solarBins(point: ObsPoint): number[] {
  const bins = new Set<number>();
  for (const date of Object.values(DATES)) {
    const timeline = sunTimeline(
      { latitude: point.latitude, longitude: point.longitude },
      date,
      { utcOffsetHours: point.utcOffsetHours },
    );
    for (const s of timeline.samples) {
      const centre = Math.round(s.azimuthDeg / BIN_WIDTH_DEG) * BIN_WIDTH_DEG;
      for (let k = -2; k <= 2; k += 1) {
        bins.add((((centre + k * BIN_WIDTH_DEG) % 360) + 360) % 360);
      }
    }
  }
  return [...bins].sort((a, b) => a - b);
}

/* ------------------------------------------------------------------ *
 * C. Fine-resolution reference
 * ------------------------------------------------------------------ */

export interface ReferenceConfig {
  name: string;
  /** First sample distance. */
  nearMeters: number;
  /** Geometric steps from `nearMeters` to `breakMeters`. */
  nearSteps: number;
  breakMeters: number;
  /** Uniform step beyond `breakMeters`. */
  farStepMeters: number;
}

export const REF_COARSE: ReferenceConfig = {
  name: "ref-A",
  nearMeters: 5,
  nearSteps: 300,
  breakMeters: 500,
  farStepMeters: 20,
};

export const REF_FINE: ReferenceConfig = {
  name: "ref-B",
  nearMeters: 2,
  nearSteps: 600,
  breakMeters: 500,
  farStepMeters: 10,
};

export function referenceDistances(cfg: ReferenceConfig, radiusMeters: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < cfg.nearSteps; i += 1) {
    out.push(
      cfg.nearMeters *
        Math.pow(cfg.breakMeters / cfg.nearMeters, i / (cfg.nearSteps - 1)),
    );
  }
  for (let d = cfg.breakMeters + cfg.farStepMeters; d <= radiusMeters; d += cfg.farStepMeters) {
    out.push(d);
  }
  return out;
}

export interface ReferenceResult {
  profile: HorizonProfile;
  bearings: number[];
  stats: SampleStats;
  elapsedMs: number;
  positions: number;
}

/**
 * Direct line-of-sight horizon by dense radial sampling.
 *
 * Independent of every candidate: no grid, no bilinear lookup, no binning
 * beyond writing one measured maximum into the bin it belongs to. Shares the
 * terrain provider and `curvatureDropMeters`, which are physics rather than
 * algorithm.
 */
export async function buildReference(
  point: ObsPoint,
  cfg: ReferenceConfig,
  bearings: number[],
  radiusMeters = HORIZON_RADIUS,
  fault?: Fault,
): Promise<ReferenceResult> {
  const distances = referenceDistances(cfg, radiusMeters);
  const stats = emptyStats();
  const t0 = performance.now();

  const observerHeights = await sampleHeights([point], stats, fault);
  const observer = observerHeights[0];

  // Every bearing is batched into one position list: per-call overhead
  // dominates when each bearing is requested separately.
  const positions: { latitude: number; longitude: number; distanceMeters: number }[] = [];
  for (const bearing of bearings) {
    for (const d of distances) {
      positions.push({
        ...offset(point.latitude, point.longitude, bearing, d),
        distanceMeters: d,
      });
    }
  }
  const heights = await sampleHeights(positions, stats, fault);

  const bins = new Float32Array(BIN_COUNT).fill(Number.NaN);
  bearings.forEach((bearing, bi) => {
    let best = Number.NaN;
    for (let i = 0; i < distances.length; i += 1) {
      const h = heights[bi * distances.length + i];
      if (h === undefined || observer === undefined) continue;
      const d = distances[i];
      const rise = h - curvatureDropMeters(d) - observer;
      const angle = Math.atan2(rise, d) / DEG;
      if (!(angle <= best)) best = angle;
    }
    bins[Math.round(bearing / BIN_WIDTH_DEG) % BIN_COUNT] = best;
  });

  return {
    profile: createHorizonProfile(bins, {
      binWidthDeg: BIN_WIDTH_DEG,
      radiusMeters,
    }),
    bearings,
    stats,
    elapsedMs: performance.now() - t0,
    positions: stats.requested,
  };
}

/* ------------------------------------------------------------------ *
 * A. Shared coarse grid
 * ------------------------------------------------------------------ */

function metresPerDegree(latitudeDeg: number) {
  const p = latitudeDeg * DEG;
  return {
    lat: 111_132.92 - 559.82 * Math.cos(2 * p) + 1.175 * Math.cos(4 * p),
    lon: 111_412.84 * Math.cos(p) - 93.5 * Math.cos(3 * p),
  };
}

export interface HeightGrid {
  heights: Float32Array;
  /** Samples per side. */
  n: number;
  spacingMeters: number;
  halfMeters: number;
  originLat: number;
  originLon: number;
  perLat: number;
  perLon: number;
  stats: SampleStats;
  buildMs: number;
  tiles: number;
  requests: number;
  bytesKB: number;
  /** Fraction of grid cells with a known height. */
  coverage: number;
}

/** Samples a square height grid centred on a site. */
export async function buildGrid(
  centre: { latitude: number; longitude: number },
  spacingMeters: number,
  halfMeters: number,
  fault?: Fault,
): Promise<HeightGrid> {
  const per = metresPerDegree(centre.latitude);
  const n = Math.round((2 * halfMeters) / spacingMeters) + 1;
  const positions: { latitude: number; longitude: number; distanceMeters: number }[] = [];
  for (let iy = 0; iy < n; iy += 1) {
    const north = -halfMeters + iy * spacingMeters;
    for (let ix = 0; ix < n; ix += 1) {
      const east = -halfMeters + ix * spacingMeters;
      positions.push({
        latitude: centre.latitude + north / per.lat,
        longitude: centre.longitude + east / per.lon,
        distanceMeters: Math.hypot(east, north),
      });
    }
  }

  const stats = emptyStats();
  resetTileCounters();
  const t0 = performance.now();
  const heightList = await sampleHeights(positions, stats, fault);
  const buildMs = performance.now() - t0;
  const io = tileStats();

  const heights = new Float32Array(n * n);
  let known = 0;
  heightList.forEach((h, i) => {
    if (h === undefined) {
      heights[i] = Number.NaN;
    } else {
      heights[i] = h;
      known += 1;
    }
  });

  return {
    heights,
    n,
    spacingMeters,
    halfMeters,
    originLat: centre.latitude,
    originLon: centre.longitude,
    perLat: per.lat,
    perLon: per.lon,
    stats,
    buildMs,
    tiles: io.distinctTiles,
    requests: io.requests,
    bytesKB: round((n * n * 4) / 1024, 1),
    coverage: known / (n * n),
  };
}

/** Bilinear height at local metre offsets; NaN outside the grid or over a hole. */
export function gridHeightAt(grid: HeightGrid, east: number, north: number): number {
  const fx = (east + grid.halfMeters) / grid.spacingMeters;
  const fy = (north + grid.halfMeters) / grid.spacingMeters;
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  if (x0 < 0 || y0 < 0 || x0 + 1 >= grid.n || y0 + 1 >= grid.n) return Number.NaN;
  const tx = fx - x0;
  const ty = fy - y0;
  const h00 = grid.heights[y0 * grid.n + x0];
  const h10 = grid.heights[y0 * grid.n + x0 + 1];
  const h01 = grid.heights[(y0 + 1) * grid.n + x0];
  const h11 = grid.heights[(y0 + 1) * grid.n + x0 + 1];
  // Any unknown corner makes the interpolated value unknown rather than
  // silently biased toward the known corners.
  return (
    h00 * (1 - tx) * (1 - ty) + h10 * tx * (1 - ty) + h01 * (1 - tx) * ty + h11 * tx * ty
  );
}

/** Local east/north metres of a point relative to the grid origin. */
export function localOffset(grid: HeightGrid, point: { latitude: number; longitude: number }) {
  return {
    east: (point.longitude - grid.originLon) * grid.perLon,
    north: (point.latitude - grid.originLat) * grid.perLat,
  };
}

export interface GridProfileOptions {
  /** First ray-march distance. */
  nearMeters?: number;
  steps?: number;
  radiusMeters?: number;
  /**
   * Observer elevation, overriding the grid's interpolated value.
   *
   * Near-field angles are acutely sensitive to it: a 0.55 m error at a 20 m
   * obstruction is 1.6°. One direct sample per point costs almost nothing and
   * removes that error term entirely.
   */
  observerHeight?: number;
}

/** Ray-marches a horizon profile out of a resident height grid. */
export function profileFromGrid(
  grid: HeightGrid,
  point: { latitude: number; longitude: number },
  bearings: number[],
  options: GridProfileOptions = {},
): HorizonProfile {
  const near = options.nearMeters ?? grid.spacingMeters;
  const steps = options.steps ?? 70;
  const radius = options.radiusMeters ?? HORIZON_RADIUS;
  const { east, north } = localOffset(grid, point);
  const observer = options.observerHeight ?? gridHeightAt(grid, east, north);

  const distances: number[] = [];
  for (let i = 0; i < steps; i += 1) {
    distances.push(near * Math.pow(radius / near, i / (steps - 1)));
  }

  const bins = new Float32Array(BIN_COUNT).fill(Number.NaN);
  for (const bearing of bearings) {
    const rad = bearing * DEG;
    const sin = Math.sin(rad);
    const cos = Math.cos(rad);
    let best = Number.NaN;
    for (const d of distances) {
      const h = gridHeightAt(grid, east + d * sin, north + d * cos);
      if (!Number.isFinite(h) || !Number.isFinite(observer)) continue;
      const angle = Math.atan2(h - curvatureDropMeters(d) - observer, d) / DEG;
      if (!(angle <= best)) best = angle;
    }
    bins[Math.round(bearing / BIN_WIDTH_DEG) % BIN_COUNT] = best;
  }
  return createHorizonProfile(bins, { binWidthDeg: BIN_WIDTH_DEG, radiusMeters: radius });
}

/* ------------------------------------------------------------------ *
 * B. Near-field refinement
 * ------------------------------------------------------------------ */

export interface NearFieldResult {
  profile: HorizonProfile;
  stats: SampleStats;
  elapsedMs: number;
}

/**
 * Per-point near-field horizon by direct radial sampling from ~5 m.
 *
 * Deliberately not read from any grid: the whole point is to resolve relief
 * closer than a grid cell.
 */
export async function nearFieldProfile(
  point: ObsPoint,
  bearings: number[],
  refineRadiusMeters: number,
  nearMeters = 5,
  steps = 30,
  fault?: Fault,
): Promise<NearFieldResult> {
  const stats = emptyStats();
  const t0 = performance.now();

  const distances: number[] = [];
  for (let i = 0; i < steps; i += 1) {
    distances.push(
      nearMeters * Math.pow(refineRadiusMeters / nearMeters, i / (steps - 1)),
    );
  }

  const positions: { latitude: number; longitude: number; distanceMeters: number }[] = [];
  for (const bearing of bearings) {
    for (const d of distances) {
      positions.push({
        ...offset(point.latitude, point.longitude, bearing, d),
        distanceMeters: d,
      });
    }
  }

  const all = await sampleHeights([point, ...positions], stats, fault);
  const observer = all[0];
  const heights = all.slice(1);

  const bins = new Float32Array(BIN_COUNT).fill(Number.NaN);
  bearings.forEach((bearing, bi) => {
    let best = Number.NaN;
    for (let di = 0; di < distances.length; di += 1) {
      const h = heights[bi * distances.length + di];
      if (h === undefined || observer === undefined) continue;
      const d = distances[di];
      const angle = Math.atan2(h - curvatureDropMeters(d) - observer, d) / DEG;
      if (!(angle <= best)) best = angle;
    }
    bins[Math.round(bearing / BIN_WIDTH_DEG) % BIN_COUNT] = best;
  });

  return {
    profile: createHorizonProfile(bins, {
      binWidthDeg: BIN_WIDTH_DEG,
      radiusMeters: refineRadiusMeters,
    }),
    stats,
    elapsedMs: performance.now() - t0,
  };
}

/**
 * Combines a distant profile with a near-field one by taking the higher
 * obstruction per bin.
 *
 * The maximum is the whole point: refinement adds obstructions the grid was
 * too coarse to see, and must never lower a skyline the distant grid found.
 * An unknown bin on either side contributes nothing rather than winning.
 */
export function combineProfiles(
  distant: HorizonProfile,
  near: HorizonProfile,
): HorizonProfile {
  const bins = new Float32Array(BIN_COUNT).fill(Number.NaN);
  for (let i = 0; i < BIN_COUNT; i += 1) {
    const a = distant.altitudeDeg[i];
    const b = near.altitudeDeg[i];
    const aOk = Number.isFinite(a);
    const bOk = Number.isFinite(b);
    if (aOk && bOk) bins[i] = Math.max(a, b);
    else if (aOk) bins[i] = a;
    else if (bOk) bins[i] = b;
  }
  return createHorizonProfile(bins, {
    binWidthDeg: BIN_WIDTH_DEG,
    radiusMeters: distant.radiusMeters,
  });
}

/* ------------------------------------------------------------------ *
 * Comparison
 * ------------------------------------------------------------------ */

export interface AngularComparison {
  compared: number;
  medianDeg: number;
  p95Deg: number;
  maxDeg: number;
  withinHalfDegPct: number;
  worstBearing: number;
  /**
   * Error stats restricted to bins adjacent to a sharp reference step.
   *
   * `null` when the skyline has no step meeting the threshold — which is the
   * common case at an 8 km horizon, where distant ridgelines dominate and the
   * profile is smooth. Reporting 0 there would claim a measurement that was
   * never made.
   */
  discontinuityBinCount: number;
  atDiscontinuityP95: number | null;
  atDiscontinuityMax: number | null;
  awayFromDiscontinuityP95: number | null;
  /** Max error per 45° azimuth sector, indexed from north; null if empty. */
  byOctantMax: (number | null)[];
  /** Every absolute error, for pooling across points. */
  errors: number[];
}

/** A bin is "at a discontinuity" when the reference jumps sharply beside it. */
function discontinuityBins(reference: HorizonProfile, thresholdDeg = 0.5): Set<number> {
  const out = new Set<number>();
  for (let i = 0; i < BIN_COUNT; i += 1) {
    const a = reference.altitudeDeg[i];
    const b = reference.altitudeDeg[(i + 1) % BIN_COUNT];
    if (Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) >= thresholdDeg) {
      out.add(i);
      out.add((i + 1) % BIN_COUNT);
    }
  }
  return out;
}

export function compareAngles(
  candidate: HorizonProfile,
  reference: HorizonProfile,
  bearings: number[],
): AngularComparison {
  const errors: number[] = [];
  const atDisc: number[] = [];
  const away: number[] = [];
  const byOctant: number[][] = Array.from({ length: 8 }, () => []);
  const disc = discontinuityBins(reference);
  let worst = -1;
  let worstBearing = -1;

  for (const bearing of bearings) {
    const bin = Math.round(bearing / BIN_WIDTH_DEG) % BIN_COUNT;
    const r = reference.altitudeDeg[bin];
    const c = candidate.altitudeDeg[bin];
    if (!Number.isFinite(r) || !Number.isFinite(c)) continue;
    const e = Math.abs(c - r);
    errors.push(e);
    (disc.has(bin) ? atDisc : away).push(e);
    byOctant[Math.floor(bearing / 45) % 8].push(e);
    if (e > worst) {
      worst = e;
      worstBearing = bearing;
    }
  }

  const s = errorStats(errors);
  const orNull = (xs: number[], pick: (st: ReturnType<typeof errorStats>) => number) =>
    xs.length === 0 ? null : pick(errorStats(xs));

  return {
    compared: s.count,
    medianDeg: s.medianDeg,
    p95Deg: s.p95Deg,
    maxDeg: s.maxDeg,
    withinHalfDegPct: s.withinHalfDegPct,
    worstBearing,
    discontinuityBinCount: disc.size,
    atDiscontinuityP95: orNull(atDisc, (st) => st.p95Deg),
    atDiscontinuityMax: orNull(atDisc, (st) => st.maxDeg),
    awayFromDiscontinuityP95: orNull(away, (st) => st.p95Deg),
    byOctantMax: byOctant.map((xs) => orNull(xs, (st) => st.maxDeg)),
    errors,
  };
}

export interface ExposureComparison {
  perDate: { date: string; reference: number; candidate: number; errorMinutes: number }[];
  maxErrorMinutes: number;
}

export function compareExposure(
  point: ObsPoint,
  candidate: HorizonProfile,
  reference: HorizonProfile,
): ExposureComparison {
  const location = { latitude: point.latitude, longitude: point.longitude, height: 0 };
  const perDate = Object.entries(DATES).map(([name, date]) => {
    const timeline = sunTimeline(location, date, { utcOffsetHours: point.utcOffsetHours });
    const r = directSunMinutes(location, [], timeline, reference);
    const c = directSunMinutes(location, [], timeline, candidate);
    return { date: name, reference: r, candidate: c, errorMinutes: Math.abs(c - r) };
  });
  return {
    perDate,
    maxErrorMinutes: Math.max(...perDate.map((d) => d.errorMinutes)),
  };
}

export { BIN_COUNT, BIN_WIDTH_DEG, HORIZON_RADIUS, SITES, emptyStats, profileCoverage, horizonAltitudeAt, say, round, errorStats };
