/** By-ear treble sweep: constant speed on a log frequency axis, plus peak / dip marking and the local loop. */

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

/** Assumed delay between hearing something and pressing. */
export const REACTION_SEC = 0.25
/** Speed of the up-and-down loop around one spot. */
export const LOOP_SEC_PER_OCT = 3
/** How far the loop reaches to each side, in octaves. */
export const LOOP_RANGES = [
  { oct: 1 / 3, label: '±⅓ oct' },
  { oct: 1 / 2, label: '±½ oct' },
  { oct: 1, label: '±1 oct' },
] as const
export const DEFAULT_LOOP_OCT = 1 / 2
/** Exaggerated amount used to test whether the centre is right. */
export const TEST_GAIN_DB = 6

export const ONE_CLICK_GAIN_DB = 4
export const WIDTH_MIN_Q = 1
export const WIDTH_MAX_Q = 12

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

/** Frequency of a loop that goes lo → hi → lo, `passSec` per direction. */
export function pingPongHz(loHz: number, hiHz: number, passSec: number, elapsedSec: number): number {
  const passes = Math.max(0, elapsedSec) / passSec
  const pass = Math.floor(passes)
  const t = passes - pass
  return loHz * Math.pow(hiHz / loHz, pass % 2 === 0 ? t : 1 - t)
}

/** A first guess from one tap. Centre, width and amount are refined afterwards. */
export function correctionFromTap(
  kind: CorrectionKind,
  toneHz: number,
  /** True while the sweep is moving by itself, so reaction time has to be subtracted. */
  moving: boolean,
  secPerOct: number,
): { freqHz: number; q: number; gainDb: number } {
  const freqHz = moving ? freqAfter(toneHz, -REACTION_SEC, secPerOct) : toneHz
  return {
    freqHz,
    q: freqHz < 10000 ? 5 : 7,
    gainDb: kind === 'peak' ? -ONE_CLICK_GAIN_DB : ONE_CLICK_GAIN_DB,
  }
}
