/** Width and amount helpers. The amount step matches one correction's loudness against tones just below and above it. */

import { CORRECTION_MAX_BOOST_DB, CORRECTION_MAX_CUT_DB } from './canonicalEq'

export type CompareSides = 'both' | 'lower' | 'upper'

/** 0 = tone below, 1 = the problem tone, 2 = tone above. */
export type MatchSlot = 0 | 1 | 2

export const BURST_SEC = 0.4
export const BURST_GAP_SEC = 0.15
/** Extra silence after each round, so it is clear where the pattern starts. */
export const ROUND_PAUSE_SEC = 0.45

export const FIRST_STEP_DB = 2
export const LAST_STEP_DB = 0.5

/** Bandwidth in octaves of a peaking filter. */
export function bandwidthOct(q: number): number {
  return (2 / Math.LN2) * Math.asinh(1 / (2 * q))
}

/** Inverse of `bandwidthOct`. */
export function qFromBandwidthOct(oct: number): number {
  return 1 / (2 * Math.sinh((Math.LN2 / 2) * oct))
}

/** How far the side tones sit from the centre: outside the problem, but still nearby. */
export function sideDistanceOct(q: number): number {
  return Math.min(1, Math.max(1 / 3, bandwidthOct(q)))
}

export function matchSlots(sides: CompareSides): MatchSlot[] {
  if (sides === 'lower') return [0, 1]
  if (sides === 'upper') return [1, 2]
  return [0, 1, 2]
}

export function slotFreqHz(centerHz: number, q: number, slot: MatchSlot): number {
  return centerHz * Math.pow(2, (slot - 1) * sideDistanceOct(q))
}

export type MatchState = {
  gainDb: number
  stepDb: number
  /** Direction of the previous answer; 0 before the first one. */
  lastDirection: -1 | 0 | 1
}

export function startMatch(gainDb: number): MatchState {
  return { gainDb, stepDb: FIRST_STEP_DB, lastDirection: 0 }
}

/**
 * `direction` -1: the middle tone is too loud. +1: too quiet.
 * The step halves each time the answer changes direction.
 */
export function answerMatch(state: MatchState, direction: -1 | 1): MatchState {
  const reversed = state.lastDirection !== 0 && state.lastDirection !== direction
  const stepDb = reversed ? Math.max(LAST_STEP_DB, state.stepDb / 2) : state.stepDb
  const gainDb = Math.min(
    CORRECTION_MAX_BOOST_DB,
    Math.max(-CORRECTION_MAX_CUT_DB, state.gainDb + direction * stepDb),
  )
  return { gainDb, stepDb, lastDirection: direction }
}
