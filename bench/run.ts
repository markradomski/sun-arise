/**
 * Phase 3A benchmark stages. Development only — see `terrainHorizon.ts`.
 *
 * Each stage is separately callable from the console so a long matrix can be
 * run in pieces and partial results survive a failure. Results accumulate on
 * `window.BENCH.results`.
 */

import {
  SITES,
  buildProfileFromTerrain,
  dailyMinutes,
  distancesFor,
  errorStats,
  makeProvider,
  offset,
  positionsFor,
  resetTileCounters,
  round,
  tileStats,
  tilesCovered,
  type ProfileResult,
  type SamplingSpec,
  type Site,
  type TileStats,
} from "./terrainHorizon";
import {
  createHorizonProfile,
  curvatureDropMeters,
  horizonAltitudeAt,
  type HorizonProfile,
} from "../src/solar/horizon";
import { sunTimeline } from "../src/solar/exposure";
import type { TerrainProvider } from "cesium";

const MIDSUMMER = new Date(Date.UTC(2025, 11, 21, 0, 0, 0));
const MIDWINTER = new Date(Date.UTC(2025, 5, 21, 0, 0, 0));

/** The candidate the design proposes, against which the others are varied. */
const BASELINE: SamplingSpec = {
  radiusMeters: 8_000,
  binWidthDeg: 2,
  distanceSteps: 50,
  spacing: "logarithmic",
};

let provider: TerrainProvider | undefined;
const log: string[] = [];

function say(line: string) {
  log.push(line);
  console.log(line);
}

async function terrain(): Promise<TerrainProvider> {
  if (!provider) {
    const setup = await makeProvider();
    provider = setup.provider;
    say(`terrain provider: ${setup.providerName} (${setup.status})`);
  }
  return provider;
}

/**
 * Cost metrics with tile IO attributed to this measurement alone.
 *
 * Counters are reset rather than differenced: the resource buffer silently
 * stops recording once full, which made every differenced count read zero.
 */
async function measured(
  site: Site,
  spec: SamplingSpec,
): Promise<ProfileResult & TileStats & { tilesAtL15: number }> {
  resetTileCounters();
  const result = await buildProfileFromTerrain(await terrain(), site, spec);
  return {
    ...result,
    ...tileStats(),
    tilesAtL15: tilesCovered(positionsFor(site, spec), 15),
  };
}

function describe(spec: SamplingSpec): string {
  const near = spec.nearMeters ?? 25;
  return (
    `${spec.radiusMeters / 1000}km/${spec.binWidthDeg}deg/${spec.distanceSteps}` +
    `${spec.spacing[0]}${near === 25 ? "" : `/n${near}`}`
  );
}

export interface CostRow {
  site: string;
  spec: string;
  positions: number;
  apiCalls: number;
  requests: number;
  distinctTiles: number;
  tilesAtL15: number;
  samplingMs: number;
  buildMs: number;
  totalMs: number;
  failedSamples: number;
  profileBytes: number;
  pass: "first" | "repeat";
}

function costRow(
  site: Site,
  spec: SamplingSpec,
  r: Awaited<ReturnType<typeof measured>>,
  pass: "first" | "repeat",
): CostRow {
  return {
    site: site.id,
    spec: describe(spec),
    positions: r.positionsRequested,
    apiCalls: r.apiCalls,
    requests: r.requests,
    distinctTiles: r.distinctTiles,
    tilesAtL15: r.tilesAtL15,
    samplingMs: round(r.samplingMs),
    buildMs: round(r.buildMs, 2),
    totalMs: round(r.totalMs),
    failedSamples: r.failedSamples,
    profileBytes: r.approxBytes,
    pass,
  };
}

/* ------------------------------------------------------------------ *
 * Stage 1 — cost by radius
 * ------------------------------------------------------------------ */

/**
 * Cost by radius at a site.
 *
 * "first" is the first measurement of that spec in this page, not a true cold
 * cache: tiles fetched for a smaller radius are still resident when a larger
 * one runs, and nearby sites share tiles. `stageColdOnce` is the uncontaminated
 * figure; this stage is for the repeat cost and the tile counts, which are
 * clean, and for the marginal cost of growing the radius, which is the pattern
 * production would actually follow.
 */
export async function stageRadius(siteIds = SITES.map((s) => s.id)) {
  const radii = [2_000, 4_000, 8_000, 12_000];
  const rows: CostRow[] = [];

  for (const site of SITES.filter((s) => siteIds.includes(s.id))) {
    for (const radiusMeters of radii) {
      const spec = { ...BASELINE, radiusMeters };
      const first = await measured(site, spec);
      rows.push(costRow(site, spec, first, "first"));
      const repeat = await measured(site, spec);
      rows.push(costRow(site, spec, repeat, "repeat"));
      say(
        `${site.id} ${describe(spec)}: first ${round(first.totalMs)}ms ` +
          `(${first.requests} reqs, ${first.distinctTiles} tiles) repeat ` +
          `${round(repeat.totalMs)}ms (${repeat.requests} reqs) | L15 coverage ` +
          `${first.tilesAtL15} tiles, build ${round(first.buildMs, 2)}ms, ` +
          `failed ${first.failedSamples}/${first.positionsRequested}`,
      );
    }
  }
  return rows;
}

/**
 * Cold cost calibrated across locations that share no tiles.
 *
 * A 0.5° x 0.7° grid over Tasmania is roughly 55 km between probes, so even a
 * 12 km radius cannot overlap its neighbour, and none of the named sites have
 * been sampled within 12 km of them. Radii are cycled across the grid so each
 * radius gets several independent first-touch measurements, which separates
 * cost per cold tile from the site it happened to be measured at.
 */
export async function stageColdProbes(latOffset = 0, lonOffset = 0) {
  const radii = [2_000, 4_000, 8_000, 12_000];
  const probes: { latitude: number; longitude: number }[] = [];
  for (let lat = -43.2 + latOffset; lat <= -41.2; lat += 0.5) {
    for (let lon = 145.4 + lonOffset; lon <= 147.6; lon += 0.7) {
      probes.push({ latitude: round(lat, 4), longitude: round(lon, 4) });
    }
  }

  const rows: (CostRow & { msPerTile: number })[] = [];
  for (let i = 0; i < probes.length; i += 1) {
    const radiusMeters = radii[i % radii.length];
    const spec = { ...BASELINE, radiusMeters };
    const site: Site = {
      id: `probe-${probes[i].latitude}-${probes[i].longitude}`,
      name: "cold probe",
      ...probes[i],
      rationale: "Untouched tiles; calibrates cold cost per tile.",
      utcOffsetHours: 11,
    };
    const r = await measured(site, spec);
    const msPerTile = round(r.totalMs / Math.max(r.distinctTiles, 1), 2);
    rows.push({ ...costRow(site, spec, r, "first"), msPerTile });
    say(
      `cold probe ${site.id} ${describe(spec)}: ${round(r.totalMs)}ms, ` +
        `${r.requests} reqs, ${r.distinctTiles} tiles, ${msPerTile}ms/tile ` +
        `(L15 coverage ${r.tilesAtL15})`,
    );
  }

  for (const radiusMeters of radii) {
    const at = rows.filter((r) => r.spec === describe({ ...BASELINE, radiusMeters }));
    const mean = (xs: number[]) => round(xs.reduce((a, b) => a + b, 0) / xs.length, 1);
    say(
      `COLD SUMMARY ${radiusMeters / 1000}km: n=${at.length} mean ${mean(at.map((r) => r.totalMs))}ms, ` +
        `mean ${mean(at.map((r) => r.distinctTiles))} tiles, mean ${mean(at.map((r) => r.msPerTile))}ms/tile`,
    );
  }
  return rows;
}

/* ------------------------------------------------------------------ *
 * Stage 2 — angular resolution and distance spacing
 * ------------------------------------------------------------------ */

export async function stageVariants(siteIds = SITES.map((s) => s.id)) {
  const variants: SamplingSpec[] = [
    BASELINE,
    { ...BASELINE, binWidthDeg: 1 },
    { ...BASELINE, spacing: "uniform" },
    { ...BASELINE, spacing: "uniform", distanceSteps: 100 },
    { ...BASELINE, distanceSteps: 100 },
  ];
  const rows: CostRow[] = [];
  const profiles: Record<string, HorizonProfile> = {};

  for (const site of SITES.filter((s) => siteIds.includes(s.id))) {
    for (const spec of variants) {
      const first = await measured(site, spec);
      rows.push(costRow(site, spec, first, "first"));
      const repeat = await measured(site, spec);
      rows.push(costRow(site, spec, repeat, "repeat"));
      profiles[`${site.id}|${describe(spec)}`] = first.profile;
      say(
        `${site.id} ${describe(spec)}: first ${round(first.totalMs)}ms repeat ` +
          `${round(repeat.totalMs)}ms positions ${first.positionsRequested} ` +
          `tiles ${first.tilesAtL15} build ${round(first.buildMs, 2)}ms`,
      );
    }
  }
  return { rows, profiles };
}

/* ------------------------------------------------------------------ *
 * Stage 3 — accuracy against a much finer real-terrain reference
 * ------------------------------------------------------------------ */

/** Bearings the sun actually occupies at a site, padded, on the 2° grid. */
function solarBearings(site: Site, binWidthDeg = 2): number[] {
  const point = { latitude: site.latitude, longitude: site.longitude, height: 0 };
  const azimuths = [MIDSUMMER, MIDWINTER].flatMap((d) =>
    sunTimeline(point, d, { utcOffsetHours: site.utcOffsetHours }).samples.map(
      (s) => s.azimuthDeg,
    ),
  );
  const bins = new Set<number>();
  for (const a of azimuths) {
    const centre = Math.round(a / binWidthDeg) * binWidthDeg;
    // Pad either side: a candidate bin's error can come from its neighbour.
    for (let k = -2; k <= 2; k += 1) {
      bins.add((((centre + k * binWidthDeg) % 360) + 360) % 360);
    }
  }
  return [...bins].sort((a, b) => a - b);
}

/**
 * Reference radial distances: finer than any candidate at every range.
 *
 * Geometric 5 m → 500 m so near relief is resolved better than the densest
 * candidate, then uniform 25 m to the radius so a far ridge cannot be stepped
 * over. This is a comparative reference, not ground truth: it shares the
 * curvature model and is still a sampled approximation of the terrain mesh.
 */
function referenceDistances(radiusMeters: number): number[] {
  const out: number[] = [];
  const nearSteps = 200;
  for (let i = 0; i < nearSteps; i += 1) {
    out.push(5 * Math.pow(100, i / (nearSteps - 1)));
  }
  for (let d = 525; d <= radiusMeters; d += 25) out.push(d);
  return out;
}

export interface AccuracyRow {
  site: string;
  spec: string;
  comparedBearings: number;
  medianDeg: number;
  p95Deg: number;
  maxDeg: number;
  withinHalfDegPct: number;
  summerMinutesRef: number;
  summerMinutesCandidate: number;
  winterMinutesRef: number;
  winterMinutesCandidate: number;
  worstMinuteError: number;
}

export async function stageAccuracy(siteIds = SITES.map((s) => s.id), radiusMeters = 12_000) {
  const { sampleElevations } = await import("../src/cesium/terrain");
  const rows: AccuracyRow[] = [];

  const specs: SamplingSpec[] = [
    BASELINE,
    { ...BASELINE, binWidthDeg: 1 },
    { ...BASELINE, radiusMeters: 2_000 },
    { ...BASELINE, radiusMeters: 4_000 },
    { ...BASELINE, radiusMeters: 12_000 },
    { ...BASELINE, spacing: "uniform" },
    { ...BASELINE, distanceSteps: 100 },
    // Near-field reach, isolated: the reference starts at 5 m and every
    // candidate above starts at 25 m, which is the only thing they all share.
    { ...BASELINE, nearMeters: 5 },
    { ...BASELINE, nearMeters: 10 },
    { ...BASELINE, nearMeters: 5, distanceSteps: 70 },
  ];

  for (const site of SITES.filter((s) => siteIds.includes(s.id))) {
    const bearings = solarBearings(site);
    const distances = referenceDistances(radiusMeters);

    // Dense reference scan over the solar arc only. Outside that arc the sun
    // never appears, so a reference there would cost tiles and change nothing.
    const t0 = performance.now();
    const [observer] = await sampleElevations(await terrain(), [site]);
    const refAngle = new Map<number, number>();
    for (const bearing of bearings) {
      const positions = distances.map((d) => offset(site.latitude, site.longitude, bearing, d));
      const elevations: (number | undefined)[] = [];
      for (let i = 0; i < positions.length; i += 4_000) {
        elevations.push(...(await sampleElevations(await terrain(), positions.slice(i, i + 4_000))));
      }
      let best = -90;
      elevations.forEach((elevation, i) => {
        if (elevation === undefined) return;
        const d = distances[i];
        const rise = elevation - curvatureDropMeters(d) - (observer ?? 0);
        const angle = (Math.atan2(rise, d) * 180) / Math.PI;
        if (angle > best) best = angle;
      });
      refAngle.set(bearing, best);
    }
    const refMs = performance.now() - t0;
    say(
      `${site.id} reference: ${bearings.length} bearings x ${distances.length} steps ` +
        `= ${bearings.length * distances.length} positions in ${round(refMs)}ms`,
    );

    // A reference profile: measured angles inside the solar arc, unknown
    // outside it. Unknown bins do not block, and the sun is never there.
    const refProfile = (() => {
      const bins = new Float32Array(180).fill(Number.NaN);
      for (const [bearing, angle] of refAngle) bins[Math.round(bearing / 2) % 180] = angle;
      return createHorizonProfile(bins, { binWidthDeg: 2, radiusMeters });
    })();

    const summerRef = dailyMinutes(site, MIDSUMMER, refProfile);
    const winterRef = dailyMinutes(site, MIDWINTER, refProfile);

    for (const spec of specs) {
      const built = await measured(site, spec);
      const errors: number[] = [];
      for (const [bearing, refValue] of refAngle) {
        const got = horizonAltitudeAt(built.profile, bearing);
        if (!Number.isFinite(got)) continue;
        errors.push(Math.abs(got - refValue));
      }
      const stats = errorStats(errors);
      const summer = dailyMinutes(site, MIDSUMMER, built.profile);
      const winter = dailyMinutes(site, MIDWINTER, built.profile);

      rows.push({
        site: site.id,
        spec: describe(spec),
        comparedBearings: stats.count,
        medianDeg: stats.medianDeg,
        p95Deg: stats.p95Deg,
        maxDeg: stats.maxDeg,
        withinHalfDegPct: stats.withinHalfDegPct,
        summerMinutesRef: summerRef,
        summerMinutesCandidate: summer,
        winterMinutesRef: winterRef,
        winterMinutesCandidate: winter,
        worstMinuteError: Math.max(
          Math.abs(summer - summerRef),
          Math.abs(winter - winterRef),
        ),
      });
      say(
        `${site.id} ${describe(spec)}: median ${stats.medianDeg}deg p95 ${stats.p95Deg}deg ` +
          `max ${stats.maxDeg}deg within0.5 ${stats.withinHalfDegPct}% | ` +
          `summer ${summer}/${summerRef}min winter ${winter}/${winterRef}min`,
      );
    }
  }
  return rows;
}

/* ------------------------------------------------------------------ *
 * Stage 4 — how far one profile can be shared
 * ------------------------------------------------------------------ */

export interface ClusterRow {
  site: string;
  offsetMeters: number;
  bearingDeg: number;
  medianDeg: number;
  p95Deg: number;
  maxDeg: number;
  summerMinuteDelta: number;
  winterMinuteDelta: number;
}

export async function stageClustering(siteIds = SITES.map((s) => s.id)) {
  const distances = [25, 50, 100, 250];
  const bearings = [0, 90, 180, 270];
  const rows: ClusterRow[] = [];

  for (const site of SITES.filter((s) => siteIds.includes(s.id))) {
    const centre = await measured(site, BASELINE);
    const centreSummer = dailyMinutes(site, MIDSUMMER, centre.profile);
    const centreWinter = dailyMinutes(site, MIDWINTER, centre.profile);

    for (const distance of distances) {
      for (const bearing of bearings) {
        const moved = offset(site.latitude, site.longitude, bearing, distance);
        const movedSite: Site = { ...site, ...moved };
        const own = await measured(movedSite, BASELINE);

        const errors: number[] = [];
        for (let b = 0; b < 360; b += 2) {
          const a = horizonAltitudeAt(centre.profile, b);
          const c = horizonAltitudeAt(own.profile, b);
          if (Number.isFinite(a) && Number.isFinite(c)) errors.push(Math.abs(a - c));
        }
        const stats = errorStats(errors);

        // What sharing the centre profile would cost at the moved point.
        const shared = dailyMinutes(movedSite, MIDSUMMER, centre.profile);
        const exact = dailyMinutes(movedSite, MIDSUMMER, own.profile);
        const sharedW = dailyMinutes(movedSite, MIDWINTER, centre.profile);
        const exactW = dailyMinutes(movedSite, MIDWINTER, own.profile);

        rows.push({
          site: site.id,
          offsetMeters: distance,
          bearingDeg: bearing,
          medianDeg: stats.medianDeg,
          p95Deg: stats.p95Deg,
          maxDeg: stats.maxDeg,
          summerMinuteDelta: shared - exact,
          winterMinuteDelta: sharedW - exactW,
        });
      }
      const atDistance = rows.filter((r) => r.site === site.id && r.offsetMeters === distance);
      say(
        `${site.id} share at ${distance}m: max angle ` +
          `${round(Math.max(...atDistance.map((r) => r.maxDeg)), 2)}deg, worst minutes ` +
          `${Math.max(...atDistance.map((r) => Math.abs(r.summerMinuteDelta)))} summer / ` +
          `${Math.max(...atDistance.map((r) => Math.abs(r.winterMinuteDelta)))} winter ` +
          `(centre ${centreSummer}/${centreWinter}min)`,
      );
    }
  }
  return rows;
}

/* ------------------------------------------------------------------ *
 * Stage 5 — projected cost of a 500 m field
 * ------------------------------------------------------------------ */

export interface FieldProjection {
  site: string;
  clusterSpacingMeters: number;
  profiles: number;
  positions: number;
  measuredColdMs: number;
  measuredWarmMs: number;
  projectedColdMs: number;
  projectedWarmMs: number;
  profileMemoryKB: number;
}

/**
 * Measures a real 3x3 block of profiles at a cluster spacing and scales to the
 * full 500 m field, rather than multiplying a single-profile figure: after the
 * first profile the surrounding tiles are resident, so a naive multiplication
 * overstates the cost by a large factor.
 */
export async function stageFieldProjection(siteIds = SITES.map((s) => s.id)) {
  const spacings = [25, 50, 100];
  const fieldMeters = 500;
  const rows: FieldProjection[] = [];

  for (const site of SITES.filter((s) => siteIds.includes(s.id))) {
    for (const clusterSpacingMeters of spacings) {
      const perSide = Math.round(fieldMeters / clusterSpacingMeters) + 1;
      const profiles = perSide * perSide;

      const block: { latitude: number; longitude: number }[] = [];
      for (let ix = -1; ix <= 1; ix += 1) {
        for (let iy = -1; iy <= 1; iy += 1) {
          const east = offset(site.latitude, site.longitude, 90, ix * clusterSpacingMeters);
          const p = offset(east.latitude, east.longitude, 0, iy * clusterSpacingMeters);
          block.push(p);
        }
      }

      const t0 = performance.now();
      let positions = 0;
      for (const p of block) {
        const r = await measured({ ...site, ...p }, BASELINE);
        positions += r.positionsRequested;
      }
      const coldMs = performance.now() - t0;

      const t1 = performance.now();
      for (const p of block) await measured({ ...site, ...p }, BASELINE);
      const warmMs = performance.now() - t1;

      const perProfileCold = coldMs / block.length;
      const perProfileWarm = warmMs / block.length;

      rows.push({
        site: site.id,
        clusterSpacingMeters,
        profiles,
        positions: (positions / block.length) * profiles,
        measuredColdMs: round(coldMs),
        measuredWarmMs: round(warmMs),
        projectedColdMs: round(perProfileCold * profiles),
        projectedWarmMs: round(perProfileWarm * profiles),
        profileMemoryKB: round((profiles * 180 * 4) / 1024, 1),
      });
      say(
        `${site.id} field@${clusterSpacingMeters}m: ${profiles} profiles, projected ` +
          `${round((perProfileCold * profiles) / 1000, 1)}s cold / ` +
          `${round((perProfileWarm * profiles) / 1000, 1)}s warm, ` +
          `${round((profiles * 180 * 4) / 1024, 1)}KB`,
      );
    }
  }
  return rows;
}

/* ------------------------------------------------------------------ *
 * Stage 5b — feasibility probe: one shared height grid
 * ------------------------------------------------------------------ */

/** Local metres-per-degree, adequate over a few tens of kilometres. */
function metresPerDegree(latitudeDeg: number) {
  const p = latitudeDeg * (Math.PI / 180);
  return {
    lat: 111_132.92 - 559.82 * Math.cos(2 * p) + 1.175 * Math.cos(4 * p),
    lon: 111_412.84 * Math.cos(p) - 93.5 * Math.cos(3 * p),
  };
}

export interface GridAlternative {
  site: string;
  gridSpacingMeters: number;
  gridSamples: number;
  gridSampleMs: number;
  distinctTiles: number;
  requests: number;
  profiles: number;
  profileComputeMs: number;
  totalMs: number;
  gridMemoryKB: number;
  agreementMedianDeg: number;
  agreementP95Deg: number;
  agreementMaxDeg: number;
  minuteDeltaMax: number;
}

/**
 * Measures the alternative the per-profile results point at: sample terrain
 * once over the whole field plus its horizon radius, then ray-march every
 * profile from that grid in memory.
 *
 * This is a feasibility probe, not an implementation. It exists because the
 * per-profile cost is dominated by repeated tile IO — Cesium re-requests every
 * tile on every sampling call — and a shared grid covers the same tiles once.
 * Agreement against the per-point profiles is reported so the saving is not
 * mistaken for a free lunch.
 */
export async function stageGridAlternative(
  siteId: string,
  gridSpacingMeters = 30,
  clusterSpacingMeters = 25,
  fieldMeters = 500,
  radiusMeters = 8_000,
): Promise<GridAlternative> {
  const { sampleElevations } = await import("../src/cesium/terrain");
  const site = SITES.find((s) => s.id === siteId);
  if (!site) throw new Error(`unknown site ${siteId}`);

  const half = fieldMeters / 2 + radiusMeters;
  const per = metresPerDegree(site.latitude);
  const n = Math.round((2 * half) / gridSpacingMeters) + 1;

  const positions: { latitude: number; longitude: number }[] = [];
  for (let iy = 0; iy < n; iy += 1) {
    const north = -half + iy * gridSpacingMeters;
    for (let ix = 0; ix < n; ix += 1) {
      const east = -half + ix * gridSpacingMeters;
      positions.push({
        latitude: site.latitude + north / per.lat,
        longitude: site.longitude + east / per.lon,
      });
    }
  }

  resetTileCounters();
  const t0 = performance.now();
  const heights = new Float32Array(n * n);
  for (let i = 0; i < positions.length; i += 20_000) {
    const slice = await sampleElevations(await terrain(), positions.slice(i, i + 20_000));
    slice.forEach((h, k) => {
      heights[i + k] = h === undefined ? Number.NaN : h;
    });
  }
  const gridSampleMs = performance.now() - t0;
  const io = tileStats();

  /** Bilinear height at local metre offsets, NaN outside the grid. */
  const heightAt = (east: number, north: number): number => {
    const fx = (east + half) / gridSpacingMeters;
    const fy = (north + half) / gridSpacingMeters;
    const x0 = Math.floor(fx);
    const y0 = Math.floor(fy);
    if (x0 < 0 || y0 < 0 || x0 + 1 >= n || y0 + 1 >= n) return Number.NaN;
    const tx = fx - x0;
    const ty = fy - y0;
    const h00 = heights[y0 * n + x0];
    const h10 = heights[y0 * n + x0 + 1];
    const h01 = heights[(y0 + 1) * n + x0];
    const h11 = heights[(y0 + 1) * n + x0 + 1];
    return (
      h00 * (1 - tx) * (1 - ty) + h10 * tx * (1 - ty) + h01 * (1 - tx) * ty + h11 * tx * ty
    );
  };

  const distances = distancesFor({ ...BASELINE, radiusMeters });
  const fieldPoints: { east: number; north: number }[] = [];
  const perSide = Math.round(fieldMeters / clusterSpacingMeters) + 1;
  for (let iy = 0; iy < perSide; iy += 1) {
    for (let ix = 0; ix < perSide; ix += 1) {
      fieldPoints.push({
        east: -fieldMeters / 2 + ix * clusterSpacingMeters,
        north: -fieldMeters / 2 + iy * clusterSpacingMeters,
      });
    }
  }

  const t1 = performance.now();
  const built: HorizonProfile[] = fieldPoints.map((p) => {
    const observer = heightAt(p.east, p.north);
    const bins = new Float32Array(180).fill(Number.NaN);
    for (let b = 0; b < 180; b += 1) {
      const bearing = b * 2 * (Math.PI / 180);
      const sin = Math.sin(bearing);
      const cos = Math.cos(bearing);
      let best = Number.NaN;
      for (const d of distances) {
        const h = heightAt(p.east + d * sin, p.north + d * cos);
        if (!Number.isFinite(h)) continue;
        const rise = h - curvatureDropMeters(d) - observer;
        const angle = (Math.atan2(rise, d) * 180) / Math.PI;
        if (!(angle <= best)) best = angle;
      }
      bins[b] = best;
    }
    return createHorizonProfile(bins, { binWidthDeg: 2, radiusMeters });
  });
  const profileComputeMs = performance.now() - t1;

  // Agreement against the per-point path, at a sample of field points.
  const checkIndices = [0, Math.floor(fieldPoints.length / 2), fieldPoints.length - 1];
  const errors: number[] = [];
  let minuteDeltaMax = 0;
  for (const index of checkIndices) {
    const p = fieldPoints[index];
    const at = {
      latitude: site.latitude + p.north / per.lat,
      longitude: site.longitude + p.east / per.lon,
    };
    const direct = await buildProfileFromTerrain(await terrain(), at, {
      ...BASELINE,
      radiusMeters,
    });
    for (let b = 0; b < 360; b += 2) {
      const a = horizonAltitudeAt(built[index], b);
      const c = horizonAltitudeAt(direct.profile, b);
      if (Number.isFinite(a) && Number.isFinite(c)) errors.push(Math.abs(a - c));
    }
    const movedSite: Site = { ...site, ...at };
    minuteDeltaMax = Math.max(
      minuteDeltaMax,
      Math.abs(
        dailyMinutes(movedSite, MIDSUMMER, built[index]) -
          dailyMinutes(movedSite, MIDSUMMER, direct.profile),
      ),
      Math.abs(
        dailyMinutes(movedSite, MIDWINTER, built[index]) -
          dailyMinutes(movedSite, MIDWINTER, direct.profile),
      ),
    );
  }
  const stats = errorStats(errors);

  const row: GridAlternative = {
    site: site.id,
    gridSpacingMeters,
    gridSamples: n * n,
    gridSampleMs: round(gridSampleMs),
    distinctTiles: io.distinctTiles,
    requests: io.requests,
    profiles: fieldPoints.length,
    profileComputeMs: round(profileComputeMs),
    totalMs: round(gridSampleMs + profileComputeMs),
    gridMemoryKB: round((n * n * 4) / 1024, 1),
    agreementMedianDeg: stats.medianDeg,
    agreementP95Deg: stats.p95Deg,
    agreementMaxDeg: stats.maxDeg,
    minuteDeltaMax,
  };
  say(
    `GRID ${site.id} @${gridSpacingMeters}m: ${n}x${n}=${n * n} samples in ` +
      `${round(gridSampleMs)}ms (${io.distinctTiles} tiles, ${io.requests} reqs), ` +
      `${fieldPoints.length} profiles in ${round(profileComputeMs)}ms, total ` +
      `${round((gridSampleMs + profileComputeMs) / 1000, 2)}s, ${round((n * n * 4) / 1024, 1)}KB | ` +
      `agreement median ${stats.medianDeg}deg p95 ${stats.p95Deg}deg max ${stats.maxDeg}deg, ` +
      `worst ${minuteDeltaMax}min`,
  );
  return row;
}

/* ------------------------------------------------------------------ *
 * Stage 6 — failure behaviour
 * ------------------------------------------------------------------ */

export async function stageFailures() {
  // Open ocean: real terrain data exists but is uniform; and a point where the
  // profile is entirely below the observer. Both must produce usable profiles
  // rather than throwing or silently reporting a flat horizon.
  const cases: Site[] = [
    {
      id: "southern-ocean",
      name: "Southern Ocean, no relief",
      latitude: -50,
      longitude: 145,
      rationale: "Uniform bathymetry; checks a legitimately empty horizon.",
      utcOffsetHours: 11,
    },
    {
      id: "kunanyi-summit",
      name: "kunanyi summit, TAS",
      latitude: -42.8961,
      longitude: 147.2372,
      rationale: "Hilltop: every bin should be negative, not zero.",
      utcOffsetHours: 11,
    },
  ];

  const out: Record<string, unknown>[] = [];
  for (const site of cases) {
    try {
      const r = await measured(site, BASELINE);
      const angles = [...r.profile.altitudeDeg];
      const finite = angles.filter((a) => Number.isFinite(a));
      out.push({
        site: site.id,
        ok: true,
        failedSamples: r.failedSamples,
        unknownBins: angles.length - finite.length,
        minDeg: round(Math.min(...finite), 2),
        maxDeg: round(Math.max(...finite), 2),
        totalMs: round(r.totalMs),
      });
      say(
        `${site.id}: ${r.failedSamples} failed samples, ${angles.length - finite.length} ` +
          `unknown bins, angles ${round(Math.min(...finite), 2)}..${round(Math.max(...finite), 2)}deg`,
      );
    } catch (error) {
      out.push({ site: site.id, ok: false, error: String(error) });
      say(`${site.id}: THREW ${String(error)}`);
    }
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * Entry point
 * ------------------------------------------------------------------ */

export const results: Record<string, unknown> = {};

export async function runAll(siteIds?: string[]) {
  const ids = siteIds ?? SITES.map((s) => s.id);
  results.sites = SITES.filter((s) => ids.includes(s.id));
  results.baseline = BASELINE;
  results.coldProbes = await stageColdProbes();
  results.radius = await stageRadius(ids);
  results.variants = (await stageVariants(ids)).rows;
  results.accuracy = await stageAccuracy(ids);
  results.clustering = await stageClustering(ids);
  results.field = await stageFieldProjection(ids);
  results.grid = [];
  for (const id of ids) {
    (results.grid as GridAlternative[]).push(await stageGridAlternative(id));
  }
  results.failures = await stageFailures();
  results.log = log;
  say("done");
  return results;
}

export { SITES, BASELINE, distancesFor, positionsFor, log };
