/** By-ear treble sweep: constant speed on a log frequency axis, plus peak / dip marking. */

export const SWEEP_DEFAULT_START_HZ = 1000
export const SWEEP_DEFAULT_END_HZ = 18000
export const SWEEP_MIN_HZ = 200
export const SWEEP_MAX_HZ = 20000

export const SWEEP_SPEED_PRESETS = [6, 8, 12, 16] as const
export const DEFAULT_SEC_PER_OCT = 8

export const TONE_MIN_LEVEL_DB = -50
export const TONE_MAX_LEVEL_DB = -10
export const DEFAULT_TONE_LEVEL_DB = -20

/** Preview preamp held during the treble step, so adding a boost does not change the volume. */
export const SWEEP_HEADROOM_DB = -9

/** Assumed delay between hearing something and pressing or releasing. */
export const REACTION_SEC = 0.25
/** Shorter presses count as a tap. */
export const TAP_MAX_SEC = 0.35

export const ONE_CLICK_GAIN_DB = 4
export const MARK_MIN_Q = 1.5
export const MARK_MAX_Q = 10

export type CorrectionKind = 'peak' | 'dip'

export function octavesBetween(fromHz: number, toHz: number): number {
  return Math.log2(toHz / fromHz)
}

export function freqAfter(fromHz: number, elapsedSec: number, secPerOct: number): number {
  return fromHz * Math.pow(2, elapsedSec / secPerOct)
}

export function sweepSeconds(fromHz: number, toHz: number, secPerOct: number): number {
  return Math.max(0, octavesBetween(fromHz, toHz)) * secPerOct
}

/** Slider position 0…1 ↔ frequency on a log axis. */
export function freqAtPosition(t: number, startHz: number, endHz: number): number {
  return startHz * Math.pow(endHz / startHz, Math.min(1, Math.max(0, t)))
}

export function positionOfFreq(hz: number, startHz: number, endHz: number): number {
  return Math.min(1, Math.max(0, Math.log(hz / startHz) / Math.log(endHz / startHz)))
}

export type PressPoint = {
  /** Tone frequency at the moment of the press or release. */
  hz: number
  /** True while the sweep is moving by itself, so reaction time has to be subtracted. */
  moving: boolean
}

function compensate(point: PressPoint, secPerOct: number): number {
  return point.moving ? freqAfter(point.hz, -REACTION_SEC, secPerOct) : point.hz
}

/**
 * Tap → one band at the press frequency with a preset width.
 * Hold → centre and width from the press and release frequencies.
 */
export function correctionFromPress(
  kind: CorrectionKind,
  press: PressPoint,
  release: PressPoint,
  heldSec: number,
  secPerOct: number,
): { freqHz: number; q: number; gainDb: number } {
  const gainDb = kind === 'peak' ? -ONE_CLICK_GAIN_DB : ONE_CLICK_GAIN_DB
  const a = compensate(press, secPerOct)
  const b = compensate(release, secPerOct)
  const lo = Math.min(a, b)
  const hi = Math.max(a, b)
  if (heldSec < TAP_MAX_SEC || octavesBetween(lo, hi) < 1 / 24) {
    return { freqHz: a, q: a < 10000 ? 5 : 7, gainDb }
  }
  const fc = Math.sqrt(lo * hi)
  return { freqHz: fc, q: Math.min(MARK_MAX_Q, Math.max(MARK_MIN_Q, fc / (hi - lo))), gainDb }
}
