/**
 * Phase 3A terrain-sampling benchmark. Development only.
 *
 * Lives outside `src/` deliberately: `tsconfig.app.json` includes only `src`,
 * and Vite builds only the root `index.html`, so nothing here is typechecked
 * into or bundled with the production application. It is reachable from the
 * dev server at `/bench/index.html`.
 *
 * It reuses the production terrain sampler and the Phase 1 horizon module
 * unchanged, so what it measures is what production would do.
 */

import { configureIon, createTerrain, sampleElevations } from "../src/cesium/terrain";
import {
  buildHorizonProfile,
  type HorizonProfile,
  type HorizonSample,
} from "../src/solar/horizon";
import { directSunMinutes, sunTimeline } from "../src/solar/exposure";
import { Cartographic, GeographicTilingScheme, type TerrainProvider } from "cesium";

const DEG = Math.PI / 180;
const EARTH_RADIUS = 6_371_000;

export interface Site {
  id: string;
  name: string;
  latitude: number;
  longitude: number;
  /** Why this site is in the set. */
  rationale: string;
  utcOffsetHours: number;
}

/**
 * Reproducible sites spanning the topography the product has to survive.
 * Tasmanian where practical, with the current app default as a flat control.
 */
export const SITES: Site[] = [
  {
    id: "launceston-cbd",
    name: "Launceston CBD, TAS",
    latitude: -41.4388,
    longitude: 147.1347,
    rationale: "Flat urban river flat; the easy case, and the control for cost.",
    utcOffsetHours: 11,
  },
  {
    id: "trevallyn",
    name: "Trevallyn, Launceston TAS",
    latitude: -41.4406,
    longitude: 147.118,
    rationale: "Nearby hills above the gorge; near-field relief dominates.",
    utcOffsetHours: 11,
  },
  {
    id: "cataract-gorge",
    name: "Cataract Gorge rim, TAS",
    latitude: -41.4397,
    longitude: 147.1281,
    rationale: "Steep hillside with a sharp drop; worst case for profile sharing.",
    utcOffsetHours: 11,
  },
  {
    id: "st-patricks-valley",
    name: "St Patricks valley, near Mt Barrow TAS",
    latitude: -41.352,
    longitude: 147.397,
    rationale: "Valley ringed by ridges; blocks both morning and afternoon.",
    utcOffsetHours: 11,
  },
  {
    id: "hobart-kunanyi",
    name: "Hobart below kunanyi / Mt Wellington, TAS",
    latitude: -42.896,
    longitude: 147.237,
    rationale: "1,271 m mountain ~7 km west; the case that needs a long radius.",
    utcOffsetHours: 11,
  },
  {
    id: "the-domain",
    name: "The Domain, Sydney NSW",
    latitude: -33.870993,
    longitude: 151.215753,
    rationale: "The application's current default. Near-flat reference point.",
    utcOffsetHours: 11,
  },
];

export interface SamplingSpec {
  radiusMeters: number;
  binWidthDeg: number;
  distanceSteps: number;
  /** Uniform spacing, or denser near the observer. */
  spacing: "uniform" | "logarithmic";
  /** First sample distance for logarithmic spacing. */
  nearMeters?: number;
}

/** Great-circle offset, adequate at the ranges here. */
function offset(lat: number, lon: number, bearingDeg: number, distance: number) {
  const angular = distance / EARTH_RADIUS;
  const b = bearingDeg * DEG;
  const p1 = lat * DEG;
  const l1 = lon * DEG;
  const p2 = Math.asin(
    Math.sin(p1) * Math.cos(angular) + Math.cos(p1) * Math.sin(angular) * Math.cos(b),
  );
  const l2 =
    l1 +
    Math.atan2(
      Math.sin(b) * Math.sin(angular) * Math.cos(p1),
      Math.cos(angular) - Math.sin(p1) * Math.sin(p2),
    );
  return { latitude: p2 / DEG, longitude: l2 / DEG };
}

/** Distances along a bearing for a spec. */
export function distancesFor(spec: SamplingSpec): number[] {
  const { radiusMeters, distanceSteps, spacing } = spec;
  const out: number[] = [];
  const near = spec.nearMeters ?? 25;
  for (let i = 1; i <= distanceSteps; i += 1) {
    if (spacing === "uniform") {
      out.push((radiusMeters * i) / distanceSteps);
    } else {
      // Geometric from `near` to the radius: dense where small relief
      // subtends a large angle, sparse where it does not.
      const t = (i - 1) / Math.max(distanceSteps - 1, 1);
      out.push(near * Math.pow(radiusMeters / near, t));
    }
  }
  return out;
}

/** Positions a profile at this spec needs. */
export function positionsFor(
  site: { latitude: number; longitude: number },
  spec: SamplingSpec,
): { latitude: number; longitude: number; bearingDeg: number; distanceMeters: number }[] {
  const distances = distancesFor(spec);
  const out = [];
  for (let bearing = 0; bearing < 360; bearing += spec.binWidthDeg) {
    for (const d of distances) {
      const p = offset(site.latitude, site.longitude, bearing, d);
      out.push({ ...p, bearingDeg: bearing, distanceMeters: d });
    }
  }
  return out;
}

export interface ProfileResult {
  profile: HorizonProfile;
  positionsRequested: number;
  apiCalls: number;
  failedSamples: number;
  samplingMs: number;
  buildMs: number;
  totalMs: number;
  observerElevationMeters: number;
  approxBytes: number;
}

/**
 * Builds one profile from real terrain, timing IO and computation separately.
 *
 * `sampleElevations` batches into a single `sampleTerrainMostDetailed` call,
 * so `apiCalls` is 1 per chunk; chunking exists only to keep one request from
 * growing unbounded at large radii.
 */
export async function buildProfileFromTerrain(
  provider: TerrainProvider,
  site: { latitude: number; longitude: number },
  spec: SamplingSpec,
  chunkSize = 4_000,
): Promise<ProfileResult> {
  const positions = positionsFor(site, spec);

  const t0 = performance.now();
  const [observerElevation] = await sampleElevations(provider, [site]);
  const elevations: (number | undefined)[] = [];
  let apiCalls = 1;
  for (let i = 0; i < positions.length; i += chunkSize) {
    const chunk = positions.slice(i, i + chunkSize);
    elevations.push(...(await sampleElevations(provider, chunk)));
    apiCalls += 1;
  }
  const samplingMs = performance.now() - t0;

  const t1 = performance.now();
  let failed = 0;
  const samples: HorizonSample[] = [];
  positions.forEach((p, i) => {
    const elevation = elevations[i];
    if (elevation === undefined) {
      failed += 1;
      return;
    }
    samples.push({
      bearingDeg: p.bearingDeg,
      distanceMeters: p.distanceMeters,
      elevationMeters: elevation,
    });
  });
  const profile = buildHorizonProfile(observerElevation ?? 0, samples, {
    binWidthDeg: spec.binWidthDeg,
    radiusMeters: spec.radiusMeters,
  });
  const buildMs = performance.now() - t1;

  return {
    profile,
    positionsRequested: positions.length,
    apiCalls,
    failedSamples: failed,
    samplingMs,
    buildMs,
    totalMs: samplingMs + buildMs,
    observerElevationMeters: observerElevation ?? 0,
    approxBytes: profile.altitudeDeg.byteLength,
  };
}

export interface ErrorStats {
  count: number;
  medianDeg: number;
  p95Deg: number;
  maxDeg: number;
  withinHalfDegPct: number;
}

export function errorStats(errors: number[]): ErrorStats {
  if (errors.length === 0) {
    return { count: 0, medianDeg: 0, p95Deg: 0, maxDeg: 0, withinHalfDegPct: 0 };
  }
  const sorted = [...errors].sort((a, b) => a - b);
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))];
  return {
    count: errors.length,
    medianDeg: round(at(0.5), 3),
    p95Deg: round(at(0.95), 3),
    maxDeg: round(sorted[sorted.length - 1], 3),
    withinHalfDegPct: round(
      (errors.filter((e) => e <= 0.5).length / errors.length) * 100,
      1,
    ),
  };
}

/** Daily direct-sun minutes at a site under a horizon. */
export function dailyMinutes(
  site: Site,
  date: Date,
  profile: HorizonProfile | undefined,
): number {
  const point = { latitude: site.latitude, longitude: site.longitude, height: 0 };
  const timeline = sunTimeline(point, date, { utcOffsetHours: site.utcOffsetHours });
  return directSunMinutes(point, [], timeline, profile);
}

export function round(value: number, places = 2): number {
  const f = Math.pow(10, places);
  return Math.round(value * f) / f;
}

export async function makeProvider() {
  configureIon();
  const setup = await createTerrain();
  if (setup.status !== "READY") {
    throw new Error(
      `Terrain is ${setup.status} (${setup.providerName}). The benchmark needs real ` +
        `terrain; measuring the ellipsoid would report a flat world at zero cost.`,
    );
  }
  return setup;
}

/**
 * Terrain tile IO the browser actually issued.
 *
 * `sampleTerrainMostDetailed` hides its tile IO, and the Phase 1-2 measurements
 * suggested cost tracks tiles touched rather than sample count. Resource Timing
 * is the only place that distinction is visible from inside the page.
 *
 * Two traps, both hit while building this:
 *
 * 1. The resource buffer defaults to 250 entries. Once full it silently drops
 *    everything after, so counts must be reset before each measurement rather
 *    than differenced against a running total.
 * 2. `transferSize` is 0 for ion's responses — cross-origin without
 *    `Timing-Allow-Origin` — so bytes transferred cannot be measured from here
 *    and are not reported.
 */
export function resetTileCounters(): void {
  performance.setResourceTimingBufferSize(300_000);
  performance.clearResourceTimings();
}

export interface TileStats {
  /** HTTP requests issued, including repeats served from the browser cache. */
  requests: number;
  /** Distinct z/x/y tiles touched. */
  distinctTiles: number;
  /** Summed request duration; overlaps, so not wall-clock. */
  requestMs: number;
}

export function tileStats(): TileStats {
  const entries = performance
    .getEntriesByType("resource")
    .filter((e) => /\.terrain(\?|$)/.test(e.name)) as PerformanceResourceTiming[];
  const distinct = new Set<string>();
  let requestMs = 0;
  for (const e of entries) {
    const m = /\/(\d+)\/(\d+)\/(\d+)\.terrain/.exec(e.name);
    if (m) distinct.add(`${m[1]}/${m[2]}/${m[3]}`);
    requestMs += e.duration;
  }
  return { requests: entries.length, distinctTiles: distinct.size, requestMs: round(requestMs) };
}

/**
 * Distinct tiles a set of positions falls into, computed from the tiling
 * scheme rather than observed.
 *
 * This is the metric that decouples cost from site and radius: tile count is
 * deterministic, so if cost per cold tile is stable it predicts cold cost at
 * any radius without needing an uncontaminated cold timing for every case.
 */
export function tilesCovered(
  positions: { latitude: number; longitude: number }[],
  level: number,
): number {
  const scheme = new GeographicTilingScheme();
  const set = new Set<string>();
  for (const p of positions) {
    const xy = scheme.positionToTileXY(
      Cartographic.fromDegrees(p.longitude, p.latitude),
      level,
    );
    if (xy) set.add(`${xy.x}/${xy.y}`);
  }
  return set.size;
}

export { offset };
