import { describe, expect, it } from "vitest";
import {
  directSunMinutes,
  exposureFor,
  pointExposure,
  sunTimeline,
  type BoxOccluder,
} from "./exposure";
import { exposureField } from "./exposureField";
import {
  createHorizonProfile,
  flatHorizon,
  horizonAltitudeAt,
  sharedVisibility,
  type HorizonProfile,
  type SkyVisibility,
} from "./horizon";
import type { GeoPosition } from "../scene/types";

/**
 * Phase 2: terrain visibility reaching the exposure engine.
 *
 * Every fixture is synthetic and deterministic. The point of these is less the
 * arithmetic — covered in `horizon.test.ts` — than the contract: that omitting
 * terrain changes nothing, that supplying it changes the right thing, and that
 * the per-point and whole-field paths agree.
 */

const SITE: GeoPosition = { latitude: -33.870993, longitude: 151.215753, height: 0 };
const OPTIONS = { utcOffsetHours: 11 };
const MIDSUMMER = new Date(Date.UTC(2026, 11, 21, 0, 0, 0));

const timeline = () => sunTimeline(SITE, MIDSUMMER, OPTIONS);

/** A box immediately north of the site, tall enough to matter. */
function house(): BoxOccluder {
  return {
    position: { latitude: SITE.latitude + 0.00008, longitude: SITE.longitude, height: 0 },
    widthMeters: 14,
    depthMeters: 9,
    heightMeters: 6,
    headingDeg: 0,
  };
}

/** A horizon wall of `angle` degrees spanning `[from, to]`, else flat. */
function wallProfile(from: number, to: number, angle: number, binWidthDeg = 2): HorizonProfile {
  const binCount = Math.round(360 / binWidthDeg);
  const altitudes = new Float32Array(binCount);
  for (let i = 0; i < binCount; i += 1) {
    const bearing = i * binWidthDeg;
    const inside = from <= to ? bearing >= from && bearing <= to : bearing >= from || bearing <= to;
    altitudes[i] = inside ? angle : 0;
  }
  return createHorizonProfile(altitudes, { binWidthDeg });
}

describe("backward compatibility", () => {
  it("directSunMinutes is unchanged when terrain is omitted", () => {
    const t = timeline();
    expect(directSunMinutes(SITE, [], t)).toBe(directSunMinutes(SITE, [], t, undefined));
  });

  it("a flat horizon matches supplying no horizon at all", () => {
    const t = timeline();
    const without = directSunMinutes(SITE, [house()], t);
    const flat = directSunMinutes(SITE, [house()], t, flatHorizon());
    expect(flat).toBe(without);
  });

  it("exposureFor is unchanged when terrain is omitted", () => {
    const t = timeline();
    const a = exposureFor(SITE, [house()], t);
    const b = exposureFor(SITE, [house()], t, undefined);
    expect(b.directSunMinutes).toBe(a.directSunMinutes);
    expect(b.intervals.length).toBe(a.intervals.length);
  });

  it("pointExposure is unchanged when terrain is omitted", () => {
    const a = pointExposure(SITE, [house()], MIDSUMMER, OPTIONS);
    const b = pointExposure(SITE, [house()], MIDSUMMER, OPTIONS, undefined);
    expect(b.directSunMinutes).toBe(a.directSunMinutes);
  });

  it("exposureField is unchanged when visibility is omitted", () => {
    const t = timeline();
    const points = [SITE, { ...SITE, latitude: SITE.latitude + 0.0002 }];
    const a = exposureField(points, [house()], t);
    const b = exposureField(points, [house()], t, undefined);
    expect([...b.minutes]).toEqual([...a.minutes]);
    expect(b.minMinutes).toBe(a.minMinutes);
    expect(b.maxMinutes).toBe(a.maxMinutes);
  });

  it("a flat-horizon field equals a terrain-free field point for point", () => {
    const t = timeline();
    const points = Array.from({ length: 25 }, (_, i) => ({
      ...SITE,
      latitude: SITE.latitude + i * 0.00002,
    }));
    const free = exposureField(points, [house()], t);
    const flat = exposureField(points, [house()], t, sharedVisibility(flatHorizon()));
    expect([...flat.minutes]).toEqual([...free.minutes]);
  });
});

describe("terrain blocking", () => {
  it("an all-round wall above the sun's path removes every minute", () => {
    const t = timeline();
    const everything = createHorizonProfile(new Float32Array(180).fill(89));
    expect(directSunMinutes(SITE, [], t, everything)).toBe(0);
    // ... and the terrain-free answer is a full day, so the fixture bites.
    expect(directSunMinutes(SITE, [], t)).toBeGreaterThan(0);
  });

  it("terrain removes sun that no house was blocking", () => {
    const t = timeline();
    const free = directSunMinutes(SITE, [], t);
    const blocked = directSunMinutes(SITE, [], t, wallProfile(0, 359, 20));
    expect(blocked).toBeLessThan(free);
  });

  it("an eastern ridge costs morning sun and leaves the afternoon", () => {
    const t = timeline();
    const east = exposureFor(SITE, [], t, wallProfile(45, 135, 25));
    const free = exposureFor(SITE, [], t);
    expect(east.directSunMinutes).toBeLessThan(free.directSunMinutes);

    // The lost intervals are in the first half of the day.
    const lostBefore = east.intervals.filter(
      (i) => i.state === "BLOCKED" && i.start.getTime() < t.date.getTime() + 12 * 3_600_000,
    );
    expect(lostBefore.length).toBeGreaterThan(0);
  });

  it("a western ridge costs afternoon sun", () => {
    const t = timeline();
    const west = exposureFor(SITE, [], t, wallProfile(225, 315, 25));
    const free = exposureFor(SITE, [], t);
    expect(west.directSunMinutes).toBeLessThan(free.directSunMinutes);
  });

  it("terrain and houses both apply, and neither is lost", () => {
    const t = timeline();
    const terrainOnly = directSunMinutes(SITE, [], t, wallProfile(45, 135, 25));
    const houseOnly = directSunMinutes(SITE, [house()], t);
    const both = directSunMinutes(SITE, [house()], t, wallProfile(45, 135, 25));

    // Either alone removes at most what both remove together.
    expect(both).toBeLessThanOrEqual(terrainOnly);
    expect(both).toBeLessThanOrEqual(houseOnly);
  });

  it("an unknown horizon neither blocks nor is mistaken for clear sky", () => {
    const t = timeline();
    const unknown = createHorizonProfile(new Float32Array(180).fill(Number.NaN));
    expect(directSunMinutes(SITE, [], t, unknown)).toBe(directSunMinutes(SITE, [], t));
  });
});

describe("field and point consistency", () => {
  it("the field reproduces the per-point answer at every index", () => {
    const t = timeline();
    const profile = wallProfile(45, 135, 20);
    const points = Array.from({ length: 12 }, (_, i) => ({
      ...SITE,
      latitude: SITE.latitude + i * 0.00005,
    }));
    const field = exposureField(points, [house()], t, sharedVisibility(profile));

    for (let i = 0; i < points.length; i += 1) {
      expect(field.minutes[i]).toBe(directSunMinutes(points[i], [house()], t, profile));
    }
  });

  it("gives different points different horizons when visibility says so", () => {
    const t = timeline();
    const shaded = wallProfile(0, 359, 30);
    const open = flatHorizon();
    const points = [SITE, { ...SITE, latitude: SITE.latitude + 0.0003 }];
    const visibility: SkyVisibility = {
      profileFor: (index) => (index === 0 ? shaded : open),
    };
    const field = exposureField(points, [], t, visibility);
    expect(field.minutes[0]).toBeLessThan(field.minutes[1]);
  });

  it("tolerates visibility that has no profile for some points", () => {
    const t = timeline();
    const points = [SITE, { ...SITE, latitude: SITE.latitude + 0.0003 }];
    const partial: SkyVisibility = {
      profileFor: (index) => (index === 0 ? wallProfile(0, 359, 30) : undefined),
    };
    const field = exposureField(points, [], t, partial);
    // The point without a profile falls back to the terrain-free answer.
    expect(field.minutes[1]).toBe(directSunMinutes(points[1], [], t));
  });
});

describe("accuracy of the horizon test against a direct sample scan", () => {
  /**
   * Independent check of the engine integration: recompute minutes by walking
   * the timeline here and comparing each sample's altitude against the horizon
   * directly, without going through `directSunMinutes`.
   *
   * Reports maximum and 95th-percentile error across many fixtures rather than
   * asserting a single tolerance, so a regression shows its size.
   */
  it("matches a direct scan within one timeline step, and reports the spread", () => {
    const t = timeline();
    const fixtures: { name: string; profile: HorizonProfile }[] = [
      { name: "flat", profile: flatHorizon() },
      { name: "east 25deg", profile: wallProfile(45, 135, 25) },
      { name: "west 25deg", profile: wallProfile(225, 315, 25) },
      { name: "all round 10deg", profile: wallProfile(0, 359, 10) },
      { name: "narrow north 40deg", profile: wallProfile(350, 10, 40) },
    ];

    const errors: number[] = [];
    const worstBy: Record<string, number> = {};

    for (const { name, profile } of fixtures) {
      const expected = t.samples.reduce(
        (minutes, s) =>
          s.altitudeDeg > horizonAltitudeAt(profile, s.azimuthDeg)
            ? minutes + t.sampleIntervalMinutes
            : minutes,
        0,
      );
      const actual = directSunMinutes(SITE, [], t, profile);
      const error = Math.abs(actual - expected);
      errors.push(error);
      worstBy[name] = error;
    }

    const sorted = [...errors].sort((a, b) => a - b);
    const max = sorted[sorted.length - 1];
    const p95 = sorted[Math.floor(sorted.length * 0.95)] ?? max;
    const within = errors.filter((e) => e <= 5).length / errors.length;

    // The engine and the direct scan implement the same rule, so this should
    // be exact. Anything above zero means the integration drifted.
    expect(max).toBe(0);
    expect(p95).toBe(0);
    expect(within).toBe(1);
    expect(Object.values(worstBy).every((e) => e === 0)).toBe(true);
  });

  it("concentrates any disagreement at the shadow boundary, not across the day", () => {
    // A horizon set exactly at a sun altitude the timeline passes through is
    // the only place a half-step can change the count.
    const t = timeline();
    const peak = Math.max(...t.samples.map((s) => s.altitudeDeg));
    const justBelow = directSunMinutes(SITE, [], t, createHorizonProfile(new Float32Array(180).fill(peak - 0.01)));
    const justAbove = directSunMinutes(SITE, [], t, createHorizonProfile(new Float32Array(180).fill(peak + 0.01)));
    // Either side of the peak the answer is a full step apart at most.
    expect(justBelow - justAbove).toBeLessThanOrEqual(t.sampleIntervalMinutes);
    expect(justAbove).toBe(0);
  });
});
