import {
  DEFAULT_LOOP_OCT,
  DEFAULT_SEC_PER_OCT,
  DEFAULT_TONE_LEVEL_DB,
  SWEEP_DEFAULT_END_HZ,
  SWEEP_DEFAULT_START_HZ,
} from '../eq/sweep'

/** Treble-step choices that survive switching between wizard steps. */
export type SweepSettings = {
  startHz: number
  endHz: number
  secPerOct: number
  levelDb: number
  posHz: number
  /** Pause and open the guided steps after each mark. */
  guideAfterMark: boolean
  /** Reach of the loop around a spot, in octaves to each side. */
  loopOct: number
}

export function defaultSweepSettings(): SweepSettings {
  return {
    startHz: SWEEP_DEFAULT_START_HZ,
    endHz: SWEEP_DEFAULT_END_HZ,
    secPerOct: DEFAULT_SEC_PER_OCT,
    levelDb: DEFAULT_TONE_LEVEL_DB,
    posHz: SWEEP_DEFAULT_START_HZ,
    guideAfterMark: true,
    loopOct: DEFAULT_LOOP_OCT,
  }
}
