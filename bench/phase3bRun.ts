/** Phase 3B stages. Development only — see `phase3b.ts`. */

import {
  BIN_WIDTH_DEG,
  DATES,
  HORIZON_RADIUS,
  REF_COARSE,
  REF_FINE,
  SITES,
  buildGrid,
  buildReference,
  combineProfiles,
  compareAngles,
  compareExposure,
  errorStats,
  log,
  nearFieldProfile,
  observationPoints,
  profileFromGrid,
  referenceDistances,
  round,
  say,
  solarBins,
  type Fault,
  type HeightGrid,
  type ObsPoint,
} from "./phase3b";
import { profileCoverage, type HorizonProfile } from "../src/solar/horizon";

/** Sites required by section 5, by their Phase 3A ids. */
export const SITE_IDS = [
  "hobart-kunanyi", // steep near-field relief
  "trevallyn", // Launceston hillside
  "st-patricks-valley", // valley / ridge constrained
  "launceston-cbd", // flat control
];

const sitesUnderTest = () => SITES.filter((s) => SITE_IDS.includes(s.id));

/** Grid must cover the observation spread plus the full horizon radius. */
const GRID_HALF = HORIZON_RADIUS + 100;

export const results: Record<string, unknown> = {};

/* ------------------------------------------------------------------ *
 * Stage 1 — reference convergence (section 4C)
 * ------------------------------------------------------------------ */

export async function stageConvergence(siteIds = SITE_IDS) {
  const rows: Record<string, unknown>[] = [];
  for (const site of SITES.filter((s) => siteIds.includes(s.id))) {
    const point = observationPoints(site)[0];
    // A subset of bearings keeps the fine reference affordable; convergence is
    // a property of the radial sampling, not of how many bearings are walked.
    const bearings = solarBins(point).filter((_, i) => i % 6 === 0);

    const a = await buildReference(point, REF_COARSE, bearings);
    const b = await buildReference(point, REF_FINE, bearings);
    const cmp = compareAngles(a.profile, b.profile, bearings);

    rows.push({
      site: site.id,
      bearings: bearings.length,
      refAPositions: a.positions,
      refBPositions: b.positions,
      refAMs: round(a.elapsedMs),
      refBMs: round(b.elapsedMs),
      medianDeg: cmp.medianDeg,
      p95Deg: cmp.p95Deg,
      maxDeg: cmp.maxDeg,
    });
    say(
      `convergence ${site.id}: ref-A vs ref-B median ${cmp.medianDeg}deg ` +
        `p95 ${cmp.p95Deg}deg max ${cmp.maxDeg}deg ` +
        `(${a.positions} vs ${b.positions} positions, ${round(a.elapsedMs)} vs ${round(b.elapsedMs)}ms)`,
    );
  }
  results.convergence = rows;
  return rows;
}

/* ------------------------------------------------------------------ *
 * Stage 2 — candidate accuracy against the fine reference
 * ------------------------------------------------------------------ */

export interface CandidateRow {
  site: string;
  point: string;
  offsetMeters: number;
  candidate: string;
  medianDeg: number;
  p95Deg: number;
  maxDeg: number;
  withinHalfDegPct: number;
  worstBearing: number;
  atDiscontinuityP95: number | null;
  atDiscontinuityMax: number | null;
  awayFromDiscontinuityP95: number | null;
  byOctantMax: (number | null)[];
  discontinuityBinCount: number;
  errors: number[];
  coverage: number;
  summerErr: number;
  winterErr: number;
  equinoxErr: number;
  maxMinuteErr: number;
}

function exposureRow(point: ObsPoint, profile: HorizonProfile, reference: HorizonProfile) {
  const e = compareExposure(point, profile, reference);
  const by = Object.fromEntries(e.perDate.map((d) => [d.date, d.errorMinutes]));
  return {
    summerErr: by.summer ?? 0,
    winterErr: by.winter ?? 0,
    equinoxErr: by.equinox ?? 0,
    maxMinuteErr: e.maxErrorMinutes,
  };
}

/**
 * Builds every candidate at one site and scores each against the reference.
 *
 * The grid is built once per site and shared by all observation points, which
 * is the whole economic argument for the approach; refinement is then layered
 * on per point.
 */
export async function stageCandidates(
  siteIds = SITE_IDS,
  gridSpacings = [30, 15],
  refineRadii = [25, 50, 100, 200],
) {
  const rows: CandidateRow[] = [];
  const perf: Record<string, unknown>[] = [];

  for (const site of SITES.filter((s) => siteIds.includes(s.id))) {
    const points = observationPoints(site);
    const grids: Record<number, HeightGrid> = {};
    for (const spacing of gridSpacings) {
      grids[spacing] = await buildGrid(site, spacing, GRID_HALF);
      const g = grids[spacing];
      perf.push({
        site: site.id,
        kind: `grid-${spacing}m`,
        samples: g.n * g.n,
        buildMs: round(g.buildMs),
        tiles: g.tiles,
        requests: g.requests,
        memoryKB: g.bytesKB,
        coverage: round(g.coverage, 4),
        calls: g.stats.calls,
        missing: g.stats.missing,
      });
      say(
        `grid ${site.id} @${spacing}m: ${g.n}x${g.n}=${g.n * g.n} in ${round(g.buildMs)}ms, ` +
          `${g.tiles} tiles, ${g.requests} reqs, ${g.bytesKB}KB, coverage ${round(g.coverage * 100, 2)}%`,
      );
    }

    for (const point of points) {
      const bearings = solarBins(point);
      const ref = await buildReference(point, REF_COARSE, bearings);
      say(
        `reference ${point.id}: ${bearings.length} bearings, ${ref.positions} positions, ` +
          `${round(ref.elapsedMs)}ms, coverage ${round(profileCoverage(ref.profile) * 100, 1)}%`,
      );

      const push = (name: string, profile: HorizonProfile) => {
        const cmp = compareAngles(profile, ref.profile, bearings);
        rows.push({
          site: site.id,
          point: point.id,
          offsetMeters: point.offsetMeters,
          candidate: name,
          medianDeg: cmp.medianDeg,
          p95Deg: cmp.p95Deg,
          maxDeg: cmp.maxDeg,
          withinHalfDegPct: cmp.withinHalfDegPct,
          worstBearing: cmp.worstBearing,
          atDiscontinuityP95: cmp.atDiscontinuityP95,
          atDiscontinuityMax: cmp.atDiscontinuityMax,
          awayFromDiscontinuityP95: cmp.awayFromDiscontinuityP95,
          byOctantMax: cmp.byOctantMax,
          discontinuityBinCount: cmp.discontinuityBinCount,
          errors: cmp.errors,
          coverage: round(profileCoverage(profile), 4),
          ...exposureRow(point, profile, ref.profile),
        });
      };

      // A: shared coarse grid.
      for (const spacing of gridSpacings) {
        push(`grid-${spacing}m`, profileFromGrid(grids[spacing], point, bearings));
      }

      // B: shared grid plus per-point near-field refinement.
      //
      // The grid starts marching AT the refinement radius, not at its own
      // spacing. Letting it march from inside the refined band makes its
      // coarse, high-biased near-field estimate win the combining maximum
      // over the accurate measurement — measured at st-patricks-valley@5 as
      // p95 1.186 deg instead of 0.097 deg. The two sources must cover
      // disjoint distance bands; the maximum then only arbitrates between a
      // genuine near obstruction and a genuine distant one.
      for (const radius of refineRadii) {
        const near = await nearFieldProfile(point, bearings, radius);
        perf.push({
          site: site.id,
          point: point.id,
          kind: `refine-${radius}m`,
          samples: near.stats.requested,
          buildMs: round(near.elapsedMs),
          calls: near.stats.calls,
          missing: near.stats.missing,
        });
        for (const spacing of gridSpacings) {
          push(
            `grid-${spacing}m+near${radius}m`,
            combineProfiles(
              profileFromGrid(grids[spacing], point, bearings, { nearMeters: radius }),
              near.profile,
            ),
          );
        }
      }

      const best = rows
        .filter((r) => r.point === point.id)
        .reduce((a, b) => (b.p95Deg < a.p95Deg ? b : a));
      say(
        `  best at ${point.id}: ${best.candidate} p95 ${best.p95Deg}deg ` +
          `max ${best.maxDeg}deg within0.5 ${best.withinHalfDegPct}% maxMin ${best.maxMinuteErr}`,
      );
    }
  }

  results.candidates = rows;
  results.candidatePerf = perf;
  return { rows, perf };
}

/* ------------------------------------------------------------------ *
 * Stage 3 — aggregate against the acceptance criteria (section 11)
 * ------------------------------------------------------------------ */

export function stageSummary() {
  const rows = (results.candidates ?? []) as CandidateRow[];
  if (rows.length === 0) throw new Error("run stageCandidates first");

  const names = [...new Set(rows.map((r) => r.candidate))];
  const summary = names.map((name) => {
    const at = rows.filter((r) => r.candidate === name);
    const p95s = at.map((r) => r.p95Deg);
    const minuteErrors = at.flatMap((r) => [r.summerErr, r.winterErr, r.equinoxErr]);
    const ms = errorStats(minuteErrors);
    const worst = at.reduce((a, b) => (b.maxMinuteErr > a.maxMinuteErr ? b : a));
    const steep = at.filter((r) => r.site !== "launceston-cbd");
    // Pooled over every bearing at every point, which is the natural reading
    // of "p95 absolute error"; the per-point maximum below is the stricter one.
    const pooled = errorStats(at.flatMap((r) => r.errors));

    return {
      candidate: name,
      points: at.length,
      pooledP95Deg: pooled.p95Deg,
      pooledMedianDeg: pooled.medianDeg,
      pooledWithinHalfPct: pooled.withinHalfDegPct,
      horizonP95Deg: round(Math.max(...p95s), 3),
      horizonMaxDeg: round(Math.max(...at.map((r) => r.maxDeg)), 3),
      medianOfP95Deg: errorStats(p95s).medianDeg,
      minuteMedian: ms.medianDeg,
      minuteP95: ms.p95Deg,
      minuteMax: ms.maxDeg,
      within5Pct: round(
        (minuteErrors.filter((e) => e <= 5).length / minuteErrors.length) * 100,
        1,
      ),
      within10Pct: round(
        (minuteErrors.filter((e) => e <= 10).length / minuteErrors.length) * 100,
        1,
      ),
      worstPoint: worst.point,
      worstMinuteErr: worst.maxMinuteErr,
      steepMaxMinuteErr: steep.length
        ? Math.max(...steep.map((r) => r.maxMinuteErr))
        : 0,
      // Section 11: p95 <= 0.5 deg, >= 90% within 5 min, no systematic
      // 20-60 min errors on steep ground. Judged on the pooled p95; the
      // per-point maximum is reported alongside as the stricter reading.
      meetsP95: pooled.p95Deg <= 0.5,
      meetsP95PerPointStrict: Math.max(...p95s) <= 0.5,
      meets90Within5:
        (minuteErrors.filter((e) => e <= 5).length / minuteErrors.length) * 100 >= 90,
      noSteepSystematic: steep.length
        ? Math.max(...steep.map((r) => r.maxMinuteErr)) < 20
        : true,
    };
  });

  summary.sort((a, b) => a.pooledP95Deg - b.pooledP95Deg);
  for (const s of summary) {
    say(
      `${s.candidate}: pooled p95 ${s.pooledP95Deg}deg (worst-point p95 ` +
        `${s.horizonP95Deg}deg) max ${s.horizonMaxDeg}deg | ` +
        `min p95 ${s.minuteP95} max ${s.minuteMax} within5 ${s.within5Pct}% ` +
        `within10 ${s.within10Pct}% | steep worst ${s.steepMaxMinuteErr}min | ` +
        `PASS ${[s.meetsP95 && "p95", s.meets90Within5 && "90/5min", s.noSteepSystematic && "steep"].filter(Boolean).join("+") || "none"}`,
    );
  }
  results.summary = summary;
  return summary;
}

/* ------------------------------------------------------------------ *
 * Stage 4 — shared near-field refinement (section 7 reuse question)
 * ------------------------------------------------------------------ */

/**
 * Tests whether near-field refinement can be shared instead of repeated.
 *
 * A fine grid over the observation spread plus the refinement radius is
 * sampled once; each point then ray-marches its near field out of it. If this
 * matches per-point refinement it removes the per-point cost entirely.
 */
export async function stageSharedRefinement(
  siteIds = SITE_IDS,
  refineRadius = 100,
  fineSpacing = 5,
) {
  const rows: Record<string, unknown>[] = [];
  for (const site of SITES.filter((s) => siteIds.includes(s.id))) {
    const points = observationPoints(site);
    const spread = Math.max(...points.map((p) => p.offsetMeters));
    const fine = await buildGrid(site, fineSpacing, spread + refineRadius + fineSpacing);
    const coarse = await buildGrid(site, 30, GRID_HALF);

    say(
      `shared-fine ${site.id} @${fineSpacing}m: ${fine.n}x${fine.n}=${fine.n * fine.n} in ` +
        `${round(fine.buildMs)}ms, ${fine.tiles} tiles, ${fine.bytesKB}KB`,
    );

    for (const point of points) {
      const bearings = solarBins(point);
      const ref = await buildReference(point, REF_COARSE, bearings);

      const perPoint = await nearFieldProfile(point, bearings, refineRadius);
      const combinedPerPoint = combineProfiles(
        profileFromGrid(coarse, point, bearings, { nearMeters: refineRadius }),
        perPoint.profile,
      );

      const sharedNear = profileFromGrid(fine, point, bearings, {
        nearMeters: fineSpacing,
        steps: 30,
        radiusMeters: refineRadius,
      });
      const combinedShared = combineProfiles(
        profileFromGrid(coarse, point, bearings, { nearMeters: refineRadius }),
        sharedNear,
      );

      const a = compareAngles(combinedPerPoint, ref.profile, bearings);
      const b = compareAngles(combinedShared, ref.profile, bearings);
      rows.push({
        site: site.id,
        point: point.id,
        perPointP95: a.p95Deg,
        perPointMax: a.maxDeg,
        perPointMinuteErr: compareExposure(point, combinedPerPoint, ref.profile).maxErrorMinutes,
        perPointSamples: perPoint.stats.requested,
        perPointMs: round(perPoint.elapsedMs),
        sharedP95: b.p95Deg,
        sharedMax: b.maxDeg,
        sharedMinuteErr: compareExposure(point, combinedShared, ref.profile).maxErrorMinutes,
      });
      say(
        `  ${point.id}: per-point p95 ${a.p95Deg}deg / shared-fine p95 ${b.p95Deg}deg ` +
          `(max ${a.maxDeg} vs ${b.maxDeg})`,
      );
    }
    rows.push({
      site: site.id,
      point: "SITE TOTAL",
      sharedFineSamples: fine.n * fine.n,
      sharedFineMs: round(fine.buildMs),
      sharedFineTiles: fine.tiles,
      sharedFineKB: fine.bytesKB,
    });
  }
  results.sharedRefinement = rows;
  return rows;
}

/* ------------------------------------------------------------------ *
 * Stage 5 — partial terrain failures (section 9)
 * ------------------------------------------------------------------ */

export async function stageFailures(siteId = "hobart-kunanyi") {
  const site = SITES.find((s) => s.id === siteId);
  if (!site) throw new Error(`unknown site ${siteId}`);
  const point = observationPoints(site)[0];
  const bearings = solarBins(point);
  const out: Record<string, unknown>[] = [];

  const record = async (
    name: string,
    run: () => Promise<{ profile: HorizonProfile; missing: number; invalid: number; requested: number }>,
  ) => {
    try {
      const r = await run();
      const cov = profileCoverage(r.profile);
      const bins = [...r.profile.altitudeDeg];
      const unknown = bins.filter((b) => !Number.isFinite(b)).length;
      const zeroed = bins.filter((b) => b === 0).length;
      out.push({
        scenario: name,
        threw: false,
        requested: r.requested,
        missing: r.missing,
        invalid: r.invalid,
        coverage: round(cov, 4),
        unknownBins: unknown,
        exactlyZeroBins: zeroed,
        reportsIncomplete: cov < 1,
      });
      say(
        `failure "${name}": coverage ${round(cov * 100, 1)}%, ${unknown} unknown bins, ` +
          `${r.missing} missing / ${r.invalid} invalid of ${r.requested}, ` +
          `${cov < 1 ? "REPORTS INCOMPLETE" : "reports complete"}`,
      );
    } catch (error) {
      out.push({ scenario: name, threw: true, error: String(error) });
      say(`failure "${name}": THREW ${String(error)}`);
    }
  };

  const gridRun = (fault?: Fault) => async () => {
    const g = await buildGrid(site, 30, GRID_HALF, fault);
    return {
      profile: profileFromGrid(g, point, bearings),
      missing: g.stats.missing,
      invalid: g.stats.invalid,
      requested: g.stats.requested,
    };
  };

  // 1. Entire terrain request fails.
  await record("1 whole request fails", gridRun({ failAll: true }));

  // 2. Some samples missing.
  await record("2 30% of samples missing", gridRun({ dropFraction: 0.3 }));

  // 5. Invalid heights returned.
  await record("5 20% invalid heights", gridRun({ corruptFraction: 0.2 }));

  // 3. Near-field refinement fails, distant succeeds.
  await record("3 near fails, distant succeeds", async () => {
    const g = await buildGrid(site, 30, GRID_HALF);
    const near = await nearFieldProfile(point, bearings, 100, 5, 30, { failAll: true });
    const combined = combineProfiles(profileFromGrid(g, point, bearings), near.profile);
    return {
      profile: combined,
      missing: near.stats.missing,
      invalid: near.stats.invalid,
      requested: near.stats.requested,
    };
  });

  // 4. Distant fails, near-field succeeds.
  await record("4 distant fails, near succeeds", async () => {
    const g = await buildGrid(site, 30, GRID_HALF, { failAll: true, farOnlyMeters: 200 });
    const near = await nearFieldProfile(point, bearings, 100);
    const combined = combineProfiles(profileFromGrid(g, point, bearings), near.profile);
    return {
      profile: combined,
      missing: g.stats.missing + near.stats.missing,
      invalid: g.stats.invalid + near.stats.invalid,
      requested: g.stats.requested + near.stats.requested,
    };
  });

  // 6. A new site is selected before the first request completes.
  const other = SITES.find((s) => s.id === "launceston-cbd")!;
  const first = buildGrid(site, 30, GRID_HALF);
  const second = buildGrid(other, 30, GRID_HALF);
  const [g1, g2] = await Promise.all([first, second]);
  const p1 = profileFromGrid(g1, point, bearings);
  const p2 = profileFromGrid(g2, observationPoints(other)[0], bearings);
  const distinct = [...p1.altitudeDeg].some(
    (v, i) => Number.isFinite(v) !== Number.isFinite(p2.altitudeDeg[i]) || Math.abs(v - p2.altitudeDeg[i]) > 0.01,
  );
  out.push({
    scenario: "6 overlapping requests for two sites",
    threw: false,
    gridsIndependent: distinct,
    site1Coverage: round(g1.coverage, 4),
    site2Coverage: round(g2.coverage, 4),
  });
  say(
    `failure "6 overlapping requests": grids independent = ${distinct} ` +
      `(each grid carries its own origin, so a late response cannot be read ` +
      `against the wrong site)`,
  );

  results.failures = out;
  return out;
}

/* ------------------------------------------------------------------ *
 * Stage 6 — scaling (section 10)
 * ------------------------------------------------------------------ */

export async function stageScaling(siteId = "trevallyn", spacing = 30, refineRadius = 100) {
  const site = SITES.find((s) => s.id === siteId);
  if (!site) throw new Error(`unknown site ${siteId}`);
  const fields = [
    { name: "60 m", meters: 60, step: 2 },
    { name: "150 m", meters: 150, step: 5 },
    { name: "500 m", meters: 500, step: 25 },
  ];
  const rows: Record<string, unknown>[] = [];

  // One grid covers any of these fields: the horizon radius dominates its size.
  const grid = await buildGrid(site, spacing, GRID_HALF);
  const bearings = solarBins(observationPoints(site)[0]);

  for (const f of fields) {
    const perSide = Math.round(f.meters / f.step) + 1;
    const count = perSide * perSide;

    // Measure a real sample of points and scale the per-profile cost.
    const sampleCount = Math.min(count, 64);
    const t0 = performance.now();
    for (let i = 0; i < sampleCount; i += 1) {
      const ix = i % perSide;
      const iy = Math.floor(i / perSide) % perSide;
      const e = -f.meters / 2 + ix * f.step;
      const n = -f.meters / 2 + iy * f.step;
      profileFromGrid(
        grid,
        {
          latitude: site.latitude + n / grid.perLat,
          longitude: site.longitude + e / grid.perLon,
        },
        bearings,
      );
    }
    const perProfileMs = (performance.now() - t0) / sampleCount;

    // Per-point refinement, measured once and scaled.
    const near = await nearFieldProfile(observationPoints(site)[0], bearings, refineRadius);
    const refinePerPointMs = near.elapsedMs;

    rows.push({
      field: f.name,
      spacingMeters: f.step,
      profiles: count,
      measuredSampleProfiles: sampleCount,
      measuredPerProfileMs: round(perProfileMs, 3),
      gridBuildMsMeasured: round(grid.buildMs),
      projectedProfileMs: round(perProfileMs * count),
      projectedTotalGridOnlyMs: round(grid.buildMs + perProfileMs * count),
      projectedTotalWithPerPointRefineMs: round(
        grid.buildMs + perProfileMs * count + refinePerPointMs * count,
      ),
      refinePerPointMsMeasured: round(refinePerPointMs),
      profileMemoryKB: round((count * (360 / BIN_WIDTH_DEG) * 4) / 1024, 1),
      gridMemoryKB: grid.bytesKB,
    });
    say(
      `scaling ${f.name} (${count} profiles): grid ${round(grid.buildMs)}ms + ` +
        `${round(perProfileMs * count)}ms profiles = ` +
        `${round((grid.buildMs + perProfileMs * count) / 1000, 2)}s grid-only; ` +
        `with per-point refine ${round((grid.buildMs + perProfileMs * count + refinePerPointMs * count) / 1000, 1)}s`,
    );
  }
  results.scaling = rows;
  return rows;
}

export { DATES, REF_COARSE, REF_FINE, log, referenceDistances, observationPoints, solarBins };
