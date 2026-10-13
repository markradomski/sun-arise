/**
 * Terrain horizon profiles for direct-sun calculations.
 *
 * A profile answers one question: at a given compass bearing, how high must
 * the sun be before it clears the surrounding land? Comparing the sun's
 * altitude against that angle decides whether a point is in terrain shadow.
 *
 * Pure arithmetic over plain numbers. Nothing here knows about Cesium, terrain
 * providers, tiles or networks — a profile arrives already built, and this
 * module decides what it means. That keeps the judgement testable with
 * synthetic fixtures, exactly as the rest of the solar engine is.
 *
 * ## Conventions, fixed here so nothing downstream has to guess
 *
 * - **Azimuth** is degrees clockwise from true north, matching `SunSample`
 *   and the rest of the solar engine. Bin 0 is centred on due north.
 * - **Altitude** is degrees above the horizontal at the observer. Negative
 *   means the terrain in that direction falls away below the observer, which
 *   is normal on a hilltop.
 * - **Angles are degrees** throughout, never radians, matching `solarPosition`.
 * - **Visible** means the sun's altitude exceeds the horizon angle. Equality
 *   is treated as blocked, so a grazing sun is not credited as direct.
 * - A profile describes **terrain only**. Buildings are handled separately by
 *   the box occluders, and vegetation is not modelled at all.
 */

const DEG = Math.PI / 180;

/** Mean Earth radius, for the curvature correction. */
export const MEAN_EARTH_RADIUS_METERS = 6_371_008.8;

/**
 * Standard atmospheric refraction coefficient.
 *
 * Light bends towards the Earth, so distant terrain appears slightly lower
 * than geometry alone would put it. 0.13 is the usual survey value for a
 * standard atmosphere. It is configurable because it varies with the
 * temperature gradient, and over water it can vary a great deal.
 *
 * This is an assumption about the air, not a measurement of it.
 */
export const DEFAULT_REFRACTION_K = 0.13;

/** Azimuth bin width used unless a profile says otherwise. */
export const DEFAULT_AZIMUTH_BIN_DEG = 2;

/**
 * How far below a straight line of sight the curved surface falls at a given
 * distance, eased by refraction.
 *
 * A curvature correction only. It says nothing about the terrain, which varies
 * independently and must be sampled; the two are kept separate so neither is
 * mistaken for the other.
 *
 * Ported from the geodesy used by the camera tools, where it is covered by its
 * own tests. Reimplemented here rather than imported so that `src/solar/`
 * keeps no dependency outside itself.
 */
export function curvatureDropMeters(
  distanceMeters: number,
  refractionK = DEFAULT_REFRACTION_K,
): number {
  return (
    (distanceMeters * distanceMeters * (1 - refractionK)) /
    (2 * MEAN_EARTH_RADIUS_METERS)
  );
}

/**
 * Terrain horizon angle by azimuth.
 *
 * `altitudeDeg[i]` is the angle for the bin centred on
 * `i * (360 / binCount)` degrees. A bin holding `NaN` is **unknown**, not
 * flat: terrain in that direction was never established. Unknown bins do not
 * block the sun, because inventing an obstruction is as wrong as inventing
 * clear sky — but `profileCoverage` reports them so a caller can say so.
 */
export interface HorizonProfile {
  readonly altitudeDeg: Float32Array;
  readonly binCount: number;
  /** Degrees spanned by one bin. */
  readonly binWidthDeg: number;
  /**
   * Furthest terrain distance the profile considered, for honest reporting.
   * Terrain beyond this was not examined and cannot be reflected here.
   */
  readonly radiusMeters: number;
}

export interface HorizonProfileOptions {
  /** Defaults to `DEFAULT_AZIMUTH_BIN_DEG`. */
  binWidthDeg?: number;
  radiusMeters?: number;
}

/**
 * Builds a profile from one angle per bin.
 *
 * The array is copied, so later edits by the caller cannot change a profile
 * that has already been handed to the exposure engine.
 */
export function createHorizonProfile(
  altitudeDeg: ArrayLike<number>,
  options: HorizonProfileOptions = {},
): HorizonProfile {
  const binCount = altitudeDeg.length;
  if (binCount < 2) {
    throw new Error("A horizon profile needs at least two azimuth bins.");
  }
  return {
    altitudeDeg: Float32Array.from(altitudeDeg),
    binCount,
    binWidthDeg: options.binWidthDeg ?? 360 / binCount,
    radiusMeters: options.radiusMeters ?? Number.POSITIVE_INFINITY,
  };
}

/** A profile with no terrain anywhere: the sea horizon in every direction. */
export function flatHorizon(
  binWidthDeg = DEFAULT_AZIMUTH_BIN_DEG,
): HorizonProfile {
  const binCount = Math.round(360 / binWidthDeg);
  return createHorizonProfile(new Float32Array(binCount), { binWidthDeg });
}

/** Wraps any azimuth into [0, 360). */
export function normaliseAzimuth(azimuthDeg: number): number {
  const wrapped = azimuthDeg % 360;
  return wrapped < 0 ? wrapped + 360 : wrapped;
}

/**
 * Horizon angle at an arbitrary azimuth, interpolated between bin centres.
 *
 * Linear between neighbouring bins, wrapping across north so that 359° and 1°
 * interpolate through 0° rather than sweeping the long way round the compass.
 *
 * Returns `NaN` when either contributing bin is unknown. A half-known
 * interpolation would be a fabricated angle, which is worse than admitting
 * the gap.
 */
export function horizonAltitudeAt(
  profile: HorizonProfile,
  azimuthDeg: number,
): number {
  const { altitudeDeg, binCount } = profile;
  const position = (normaliseAzimuth(azimuthDeg) / 360) * binCount;

  const lower = Math.floor(position);
  const fraction = position - lower;
  const a = altitudeDeg[lower % binCount];
  const b = altitudeDeg[(lower + 1) % binCount];

  if (Number.isNaN(a) || Number.isNaN(b)) return Number.NaN;
  return a + (b - a) * fraction;
}

/**
 * Whether terrain stands above the sun at this bearing.
 *
 * A sun exactly on the horizon angle counts as blocked: at that point the
 * disc is bisected by the skyline and calling it direct sun overstates it.
 *
 * An unknown bin returns `false`. That is deliberately *not* a claim that the
 * sun is visible — it is the absence of a claim, and callers that need to
 * distinguish the two should consult `profileCoverage`.
 */
export function horizonBlocks(
  profile: HorizonProfile,
  azimuthDeg: number,
  altitudeDeg: number,
): boolean {
  const horizon = horizonAltitudeAt(profile, azimuthDeg);
  if (Number.isNaN(horizon)) return false;
  return altitudeDeg <= horizon;
}

/** Share of bins carrying a known angle, 0 to 1. */
export function profileCoverage(profile: HorizonProfile): number {
  let known = 0;
  for (let i = 0; i < profile.binCount; i += 1) {
    if (!Number.isNaN(profile.altitudeDeg[i])) known += 1;
  }
  return profile.binCount > 0 ? known / profile.binCount : 0;
}

/** True when every bin carries an angle. */
export function isProfileComplete(profile: HorizonProfile): boolean {
  return profileCoverage(profile) === 1;
}

/**
 * One terrain elevation on a bearing from the observer.
 *
 * Deliberately plain: whatever produced it — a real terrain provider or a
 * synthetic test fixture — presents the same shape.
 */
export interface HorizonSample {
  bearingDeg: number;
  distanceMeters: number;
  elevationMeters: number;
}

export interface BuildHorizonOptions extends HorizonProfileOptions {
  refractionK?: number;
}

/**
 * Builds a profile from sampled terrain around an observer.
 *
 * Each sample contributes the angle from the observer's eye to that piece of
 * ground, lowered by the curvature drop at its distance. The profile keeps the
 * greatest angle per bin, since the highest skyline in a direction is the one
 * that blocks the sun.
 *
 * Bins receiving no samples are left unknown rather than assumed flat.
 */
export function buildHorizonProfile(
  observerElevationMeters: number,
  samples: Iterable<HorizonSample>,
  options: BuildHorizonOptions = {},
): HorizonProfile {
  const binWidthDeg = options.binWidthDeg ?? DEFAULT_AZIMUTH_BIN_DEG;
  const refractionK = options.refractionK ?? DEFAULT_REFRACTION_K;
  const binCount = Math.round(360 / binWidthDeg);

  const altitudes = new Float32Array(binCount).fill(Number.NaN);
  let radius = 0;

  for (const sample of samples) {
    if (!(sample.distanceMeters > 0)) continue;
    if (!Number.isFinite(sample.elevationMeters)) continue;

    const rise =
      sample.elevationMeters -
      curvatureDropMeters(sample.distanceMeters, refractionK) -
      observerElevationMeters;
    const angle = Math.atan2(rise, sample.distanceMeters) / DEG;

    const bin = Math.floor(normaliseAzimuth(sample.bearingDeg) / binWidthDeg) % binCount;
    const current = altitudes[bin];
    if (Number.isNaN(current) || angle > current) altitudes[bin] = angle;
    if (sample.distanceMeters > radius) radius = sample.distanceMeters;
  }

  return createHorizonProfile(altitudes, {
    binWidthDeg,
    radiusMeters: options.radiusMeters ?? radius,
  });
}

/**
 * Terrain visibility for a batch of sample points.
 *
 * Indexed rather than keyed by position so that one profile can serve many
 * points without copying, which is what makes shared and clustered profiles
 * possible later without changing this interface.
 */
export interface SkyVisibility {
  /** The profile covering the point at `index`, or undefined if there is none. */
  profileFor(index: number): HorizonProfile | undefined;
}

/** Every point sees the same horizon. The simplest useful `SkyVisibility`. */
export function sharedVisibility(profile: HorizonProfile): SkyVisibility {
  return { profileFor: () => profile };
}
