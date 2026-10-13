import { describe, expect, it } from "vitest";
import {
  buildHorizonProfile,
  createHorizonProfile,
  curvatureDropMeters,
  DEFAULT_AZIMUTH_BIN_DEG,
  DEFAULT_REFRACTION_K,
  flatHorizon,
  horizonAltitudeAt,
  horizonBlocks,
  isProfileComplete,
  normaliseAzimuth,
  profileCoverage,
  sharedVisibility,
  type HorizonSample,
} from "./horizon";

const DEG = Math.PI / 180;

/**
 * Synthetic terrain as a continuous function of bearing and distance.
 *
 * The profile under test is built by sampling this at discrete bearings; the
 * reference below marches a ray against the same function. The two reach an
 * answer by genuinely different routes — one compares a stored maximum angle,
 * the other walks outward testing heights — so a mistake in binning,
 * interpolation or wrapping shows up as disagreement rather than cancelling out.
 */
type Terrain = (bearingDeg: number, distanceMeters: number) => number;

const FLAT: Terrain = () => 0;

/** A wall of height `h` spanning `[from, to]` degrees, starting at `at` metres. */
function wall(from: number, to: number, at: number, h: number, width = 400): Terrain {
  return (bearing, distance) => {
    const b = normaliseAzimuth(bearing);
    const inside =
      from <= to
        ? b >= from && b <= to
        : b >= from || b <= to; // wraps through north
    if (!inside) return 0;
    return distance >= at && distance <= at + width ? h : 0;
  };
}

function combine(...terrains: Terrain[]): Terrain {
  return (bearing, distance) =>
    Math.max(...terrains.map((t) => t(bearing, distance)));
}

/** Samples a terrain function onto the layout a real sampler would produce. */
function sampleTerrain(
  terrain: Terrain,
  { binWidthDeg = DEFAULT_AZIMUTH_BIN_DEG, radiusMeters = 8_000, steps = 160 } = {},
): HorizonSample[] {
  const samples: HorizonSample[] = [];
  for (let bearing = 0; bearing < 360; bearing += binWidthDeg) {
    for (let i = 1; i <= steps; i += 1) {
      const distanceMeters = (radiusMeters * i) / steps;
      samples.push({
        bearingDeg: bearing,
        distanceMeters,
        elevationMeters: terrain(bearing, distanceMeters),
      });
    }
  }
  return samples;
}

/**
 * Reference: marches outward along the sun's bearing and asks whether terrain
 * ever rises above the ray. Deliberately slow and deliberately unlike the
 * profile algorithm.
 */
function rayBlocked(
  terrain: Terrain,
  observerElevationMeters: number,
  azimuthDeg: number,
  altitudeDeg: number,
  { radiusMeters = 8_000, steps = 4_000, refractionK = DEFAULT_REFRACTION_K } = {},
): boolean {
  const slope = Math.tan(altitudeDeg * DEG);
  for (let i = 1; i <= steps; i += 1) {
    const d = (radiusMeters * i) / steps;
    const rayHeight = observerElevationMeters + d * slope;
    const ground = terrain(azimuthDeg, d) - curvatureDropMeters(d, refractionK);
    if (ground >= rayHeight) return true;
  }
  return false;
}

/** Highest terrain angle on a bearing, found by scanning rather than binning. */
function rayHorizonAngle(
  terrain: Terrain,
  observerElevationMeters: number,
  bearingDeg: number,
  { radiusMeters = 8_000, steps = 4_000, refractionK = DEFAULT_REFRACTION_K } = {},
): number {
  let best = -90;
  for (let i = 1; i <= steps; i += 1) {
    const d = (radiusMeters * i) / steps;
    const rise =
      terrain(bearingDeg, d) -
      curvatureDropMeters(d, refractionK) -
      observerElevationMeters;
    const angle = Math.atan2(rise, d) / DEG;
    if (angle > best) best = angle;
  }
  return best;
}

describe("conventions", () => {
  it("wraps azimuth into [0, 360)", () => {
    expect(normaliseAzimuth(0)).toBe(0);
    expect(normaliseAzimuth(360)).toBe(0);
    expect(normaliseAzimuth(-1)).toBeCloseTo(359, 9);
    expect(normaliseAzimuth(725)).toBeCloseTo(5, 9);
  });

  it("defaults to 2 degree bins, and allows finer", () => {
    expect(flatHorizon().binCount).toBe(180);
    expect(flatHorizon(1).binCount).toBe(360);
    expect(flatHorizon().binWidthDeg).toBe(DEFAULT_AZIMUTH_BIN_DEG);
  });

  it("refuses a profile too small to interpolate", () => {
    expect(() => createHorizonProfile([0])).toThrow(/at least two/i);
  });

  it("copies the angles, so a later edit cannot change a built profile", () => {
    const source = new Float32Array([1, 2, 3, 4]);
    const profile = createHorizonProfile(source);
    source[0] = 99;
    expect(profile.altitudeDeg[0]).toBe(1);
  });
});

describe("curvature", () => {
  it("drops with the square of distance", () => {
    const near = curvatureDropMeters(1_000);
    const far = curvatureDropMeters(2_000);
    expect(far / near).toBeCloseTo(4, 6);
  });

  it("drops less when refraction is included", () => {
    expect(curvatureDropMeters(10_000, 0)).toBeGreaterThan(
      curvatureDropMeters(10_000, DEFAULT_REFRACTION_K),
    );
  });

  it("matches the standard formula at 10 km", () => {
    // d²(1−k)/2R = 1e8 × 0.87 / 12_742_017.6
    expect(curvatureDropMeters(10_000)).toBeCloseTo(6.83, 2);
  });
});

describe("lookup and interpolation", () => {
  it("reads bin centres back exactly", () => {
    const profile = createHorizonProfile([0, 10, 20, 30]); // 90 degree bins
    expect(horizonAltitudeAt(profile, 0)).toBeCloseTo(0, 6);
    expect(horizonAltitudeAt(profile, 90)).toBeCloseTo(10, 6);
    expect(horizonAltitudeAt(profile, 180)).toBeCloseTo(20, 6);
    expect(horizonAltitudeAt(profile, 270)).toBeCloseTo(30, 6);
  });

  it("interpolates linearly between bins", () => {
    const profile = createHorizonProfile([0, 10, 20, 30]);
    expect(horizonAltitudeAt(profile, 45)).toBeCloseTo(5, 6);
    expect(horizonAltitudeAt(profile, 135)).toBeCloseTo(15, 6);
  });

  it("wraps through north rather than sweeping the long way", () => {
    // Last bin 30, first bin 0: halfway from 270 to 360 must be 15, and
    // crossing 0 must continue into the first bin, not jump backwards.
    const profile = createHorizonProfile([0, 10, 20, 30]);
    expect(horizonAltitudeAt(profile, 315)).toBeCloseTo(15, 6);
    expect(horizonAltitudeAt(profile, 359)).toBeCloseTo(30 - 30 * (359 - 270) / 90 + 0, 0);
    expect(horizonAltitudeAt(profile, 360)).toBeCloseTo(horizonAltitudeAt(profile, 0), 9);
  });

  it("accepts azimuths outside [0, 360)", () => {
    const profile = createHorizonProfile([0, 10, 20, 30]);
    expect(horizonAltitudeAt(profile, -90)).toBeCloseTo(30, 6);
    expect(horizonAltitudeAt(profile, 450)).toBeCloseTo(10, 6);
  });
});

describe("visibility decision", () => {
  it("is blocked below the horizon and clear above it", () => {
    const profile = createHorizonProfile([5, 5, 5, 5]);
    expect(horizonBlocks(profile, 0, 4.9)).toBe(true);
    expect(horizonBlocks(profile, 0, 5.1)).toBe(false);
  });

  it("treats a sun exactly on the horizon as blocked", () => {
    const profile = createHorizonProfile([5, 5, 5, 5]);
    // The disc is bisected by the skyline; crediting it as direct overstates it.
    expect(horizonBlocks(profile, 0, 5)).toBe(true);
  });

  it("is stable either side of the boundary by a hundredth of a degree", () => {
    const profile = createHorizonProfile([12.34, 12.34, 12.34, 12.34]);
    expect(horizonBlocks(profile, 180, 12.33)).toBe(true);
    expect(horizonBlocks(profile, 180, 12.35)).toBe(false);
  });

  it("lets the sun through a flat horizon at any positive altitude", () => {
    const flat = flatHorizon();
    for (const altitude of [0.1, 5, 45, 89]) {
      expect(horizonBlocks(flat, 123, altitude)).toBe(false);
    }
  });
});

describe("incomplete data", () => {
  it("reports coverage and completeness", () => {
    expect(isProfileComplete(flatHorizon())).toBe(true);
    const gappy = createHorizonProfile([0, Number.NaN, 0, 0]);
    expect(isProfileComplete(gappy)).toBe(false);
    expect(profileCoverage(gappy)).toBeCloseTo(0.75, 9);
  });

  it("returns NaN rather than inventing an angle across a gap", () => {
    const gappy = createHorizonProfile([0, Number.NaN, 0, 0]);
    expect(Number.isNaN(horizonAltitudeAt(gappy, 90))).toBe(true);
    expect(Number.isNaN(horizonAltitudeAt(gappy, 45))).toBe(true);
  });

  it("does not block on unknown terrain, and does not claim clear either", () => {
    const gappy = createHorizonProfile([0, Number.NaN, 0, 0]);
    // False here is the absence of a claim. Coverage is how a caller tells.
    expect(horizonBlocks(gappy, 90, 1)).toBe(false);
    expect(profileCoverage(gappy)).toBeLessThan(1);
  });

  it("leaves unsampled bins unknown rather than assuming flat ground", () => {
    const profile = buildHorizonProfile(0, [
      { bearingDeg: 0, distanceMeters: 500, elevationMeters: 50 },
    ]);
    expect(profileCoverage(profile)).toBeLessThan(0.02);
    expect(Number.isNaN(horizonAltitudeAt(profile, 180))).toBe(true);
  });

  it("ignores samples with no distance or a non-finite elevation", () => {
    const profile = buildHorizonProfile(0, [
      { bearingDeg: 0, distanceMeters: 0, elevationMeters: 100 },
      { bearingDeg: 0, distanceMeters: -5, elevationMeters: 100 },
      { bearingDeg: 0, distanceMeters: 500, elevationMeters: Number.NaN },
    ]);
    expect(profileCoverage(profile)).toBe(0);
  });
});

describe("synthetic terrain fixtures", () => {
  const OBSERVER = 0;

  it("1. flat terrain gives a zero horizon and blocks nothing", () => {
    const profile = buildHorizonProfile(OBSERVER, sampleTerrain(FLAT));
    expect(isProfileComplete(profile)).toBe(true);
    for (const bearing of [0, 90, 180, 270]) {
      // Flat ground falls away with curvature, so the angle is slightly below 0.
      expect(horizonAltitudeAt(profile, bearing)).toBeLessThanOrEqual(0);
      expect(horizonBlocks(profile, bearing, 1)).toBe(false);
    }
  });

  it("2. a hill to the east blocks the morning sun only", () => {
    const terrain = wall(75, 105, 500, 200);
    const profile = buildHorizonProfile(OBSERVER, sampleTerrain(terrain));
    // Sun in the east at 10 degrees: behind a 200 m hill 500 m away (~21.8deg).
    expect(horizonBlocks(profile, 90, 10)).toBe(true);
    // Same altitude in the west is untouched.
    expect(horizonBlocks(profile, 270, 10)).toBe(false);
    // High enough and even the east is clear.
    expect(horizonBlocks(profile, 90, 25)).toBe(false);
  });

  it("3. a hill to the west blocks the afternoon sun only", () => {
    const terrain = wall(255, 285, 500, 200);
    const profile = buildHorizonProfile(OBSERVER, sampleTerrain(terrain));
    expect(horizonBlocks(profile, 270, 10)).toBe(true);
    expect(horizonBlocks(profile, 90, 10)).toBe(false);
  });

  it("4. a narrow ridge blocks only the bearings it spans", () => {
    const terrain = wall(178, 182, 400, 150);
    const profile = buildHorizonProfile(OBSERVER, sampleTerrain(terrain));
    expect(horizonBlocks(profile, 180, 15)).toBe(true);
    expect(horizonBlocks(profile, 160, 15)).toBe(false);
    expect(horizonBlocks(profile, 200, 15)).toBe(false);
  });

  it("5. a narrow gap between ridges lets the sun through", () => {
    // Two walls with a 6 degree gap centred on 180.
    const terrain = combine(wall(150, 177, 400, 150), wall(183, 210, 400, 150));
    const profile = buildHorizonProfile(OBSERVER, sampleTerrain(terrain));
    expect(horizonBlocks(profile, 180, 15)).toBe(false);
    expect(horizonBlocks(profile, 170, 15)).toBe(true);
    expect(horizonBlocks(profile, 190, 15)).toBe(true);
  });

  it("6. an elevated observer sees a depressed horizon", () => {
    const terrain = wall(0, 359.999, 1_000, 20);
    const high = buildHorizonProfile(300, sampleTerrain(terrain));
    const low = buildHorizonProfile(0, sampleTerrain(terrain));
    expect(horizonAltitudeAt(high, 90)).toBeLessThan(0);
    expect(horizonAltitudeAt(low, 90)).toBeGreaterThan(0);
    expect(horizonBlocks(high, 90, 1)).toBe(false);
  });

  it("7. a horizon straddling north is continuous across the boundary", () => {
    const terrain = wall(350, 10, 500, 200); // wraps through 0
    const profile = buildHorizonProfile(OBSERVER, sampleTerrain(terrain));
    expect(horizonBlocks(profile, 355, 10)).toBe(true);
    expect(horizonBlocks(profile, 0, 10)).toBe(true);
    expect(horizonBlocks(profile, 5, 10)).toBe(true);
    expect(horizonBlocks(profile, 180, 10)).toBe(false);
  });

  it("8. a sun at the horizon angle is handled deterministically", () => {
    const terrain = wall(85, 95, 500, 200);
    const profile = buildHorizonProfile(OBSERVER, sampleTerrain(terrain));
    const angle = horizonAltitudeAt(profile, 90);
    expect(horizonBlocks(profile, 90, angle)).toBe(true);
    expect(horizonBlocks(profile, 90, angle + 0.001)).toBe(false);
  });
});

describe("agreement with the ray-marched reference", () => {
  const OBSERVER = 0;
  const CASES: { name: string; terrain: Terrain }[] = [
    { name: "flat", terrain: FLAT },
    { name: "eastern hill", terrain: wall(75, 105, 500, 200) },
    { name: "western hill", terrain: wall(255, 285, 500, 200) },
    { name: "encircling ridge", terrain: wall(0, 359.999, 1_200, 120) },
    { name: "two ridges with a gap", terrain: combine(wall(150, 177, 400, 150), wall(183, 210, 400, 150)) },
    { name: "distant range", terrain: wall(200, 260, 5_000, 900) },
  ];

  it("matches horizon angles within half a degree at sampled bearings", () => {
    const failures: string[] = [];
    let worst = 0;

    for (const { name, terrain } of CASES) {
      const profile = buildHorizonProfile(OBSERVER, sampleTerrain(terrain));
      for (let bearing = 0; bearing < 360; bearing += DEFAULT_AZIMUTH_BIN_DEG) {
        const mine = horizonAltitudeAt(profile, bearing);
        const reference = rayHorizonAngle(terrain, OBSERVER, bearing);
        const error = Math.abs(mine - reference);
        if (error > worst) worst = error;
        if (error > 0.5) failures.push(`${name} @ ${bearing}deg: ${error.toFixed(3)}deg`);
      }
    }

    // Report rather than weaken: a breach names the bearing it happened at.
    expect(failures).toEqual([]);
    expect(worst).toBeLessThan(0.5);
  });

  /**
   * A bearing sits on a terrain edge when the horizon angle changes sharply
   * across one bin. Bin-centred sampling cannot resolve where inside that bin
   * the edge falls, so a disagreement there is the known cost of the approach
   * rather than a fault in it.
   */
  function nearTerrainEdge(
    profile: ReturnType<typeof buildHorizonProfile>,
    bearingDeg: number,
  ): boolean {
    const w = profile.binWidthDeg;
    const before = horizonAltitudeAt(profile, bearingDeg - w);
    const after = horizonAltitudeAt(profile, bearingDeg + w);
    return Math.abs(after - before) > 1;
  }

  it("agrees with the reference except at terrain edges, and bounds that", () => {
    const awayFromEdges: string[] = [];
    const atEdges: string[] = [];
    let tested = 0;

    for (const { name, terrain } of CASES) {
      const profile = buildHorizonProfile(OBSERVER, sampleTerrain(terrain));
      for (let bearing = 1; bearing < 360; bearing += 7) {
        for (const altitude of [2, 5, 10, 20, 35, 60]) {
          const horizon = horizonAltitudeAt(profile, bearing);
          // Skip the band where altitude resolution alone decides the answer.
          if (Math.abs(altitude - horizon) < 0.5) continue;
          tested += 1;
          const mine = horizonBlocks(profile, bearing, altitude);
          const reference = rayBlocked(terrain, OBSERVER, bearing, altitude);
          if (mine === reference) continue;
          const entry = `${name} @ ${bearing}deg/${altitude}deg`;
          (nearTerrainEdge(profile, bearing) ? atEdges : awayFromEdges).push(entry);
        }
      }
    }

    // Away from an edge, any disagreement is a real defect.
    expect(awayFromEdges).toEqual([]);

    // At an edge, disagreement is expected but must stay rare. Measured at
    // 2 degree bins: 3 of 1500+ comparisons, all within one bin of a wall end.
    const rate = atEdges.length / Math.max(tested, 1);
    expect(rate).toBeLessThan(0.01);
  });

  it("resolves terrain edges more tightly at 1 degree bins", () => {
    // The aliasing above is a property of bin width, not of the algorithm, so
    // halving the bin must narrow the band in which it can occur.
    const terrain = combine(wall(150, 177, 400, 150), wall(183, 210, 400, 150));
    const coarse = buildHorizonProfile(OBSERVER, sampleTerrain(terrain, { binWidthDeg: 2 }), { binWidthDeg: 2 });
    const fine = buildHorizonProfile(OBSERVER, sampleTerrain(terrain, { binWidthDeg: 1 }), { binWidthDeg: 1 });

    const edgeError = (p: ReturnType<typeof buildHorizonProfile>) =>
      Math.abs(horizonAltitudeAt(p, 211) - rayHorizonAngle(terrain, OBSERVER, 211));

    expect(fine.binCount).toBe(360);
    expect(edgeError(fine)).toBeLessThanOrEqual(edgeError(coarse));
  });
});

describe("SkyVisibility", () => {
  it("shares one profile across every index", () => {
    const profile = flatHorizon();
    const visibility = sharedVisibility(profile);
    expect(visibility.profileFor(0)).toBe(profile);
    expect(visibility.profileFor(9_999)).toBe(profile);
  });
});
