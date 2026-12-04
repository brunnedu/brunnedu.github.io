/**
 * Canonical EQ document: single source of truth for preview graph, persistence, and Peace export (Phase 7).
 */

import { preampDbFromCascadePeak } from './biquadMagnitude'
import {
  defaultLoudnessMatchDb,
  LOUDNESS_TEST_FREQS,
  loudnessCorrectionPeakingQ,
  type LoudnessMatchGains,
  type LoudnessMatchQMode,
  type LoudnessSignalMode,
} from './loudness'

export const CANONICAL_VERSION = 2 as const

/** By-ear treble corrections: peaking bands, boost or cut, ids prefixed `sw-`. */
export const MAX_CORRECTIONS = 12
export const CORRECTION_MAX_BOOST_DB = 6
export const CORRECTION_MAX_CUT_DB = 24

export type { LoudnessMatchGains, LoudnessMatchQMode, LoudnessSignalMode }
export { defaultLoudnessMatchDb, LOUDNESS_TEST_FREQS } from './loudness'

export type BiquadKind = 'lowshelf' | 'highshelf' | 'peaking' | 'notch'

export type EqBand = {
  /** Stable id for UI keys and round-trip */
  id: string
  type: BiquadKind
  freqHz: number
  gainDb: number
  q: number
}

export type EqMeta = {
  headphoneName?: string
  createdAt?: string
}

/**
 * - `preampDb`: headroom trim (typically ≤ 0), maps to Peace `Preamp:` / first digital gain.
 * - `userMasterGainDb`: kept in JSON for compatibility; preview always uses 0 (system volume only).
 */
/** Pivot frequency for Phase 1 spectral tilt (paired shelves). */
export const TILT_PIVOT_HZ = 1000

/** Shelf Q for tilt bands. 1/√2 is exactly what the browser's native shelf filters do. */
export const TILT_SHELF_Q = Math.SQRT1_2

export type CanonicalEq = {
  version: typeof CANONICAL_VERSION
  meta: EqMeta
  preampDb: number
  userMasterGainDb: number
  /**
   * Macro tilt: lowshelf at pivot with `-tiltDb/2` and highshelf at pivot with `+tiltDb/2` dB.
   * Positive → brighter (more treble vs bass); negative → darker.
   */
  tiltDb: number
  /** When true, preview skips preamp + all biquads (flat pink at master gain). */
  eqBypass: boolean
  /** Stimulus for Phase 2 loudness matching UI (default narrowband = 1/3 octave). */
  loudnessSignalMode: LoudnessSignalMode
  /** Width of `__lm_*` peaking bands (Feedback 1: broader default = standard). */
  loudnessMatchQMode: LoudnessMatchQMode
  /** Peaking gains (dB) at 2k / 3k / 4k / 6k merged into the DSP chain (cuts only, ≤ 0). */
  loudnessMatchDb: LoudnessMatchGains
  /** Treble corrections marked by ear (`type: 'peaking'`, ids `sw-*`). */
  corrections: EqBand[]
  bands: EqBand[]
  /**
   * Band ids from `allBandsForChain` (including `__tilt_*`, `__lm_*`, `sw-*`) skipped in preview, plot, and Peace export.
   */
  disabledChainIds: string[]
}

export function newBandId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `b-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`
}

/** Processing order: shelves → peaking (by fc) → notches (by fc). */
/**
 * Synthetic shelf pair for tilt, always before user `bands` in the DSP chain.
 */
export function expandTiltBands(tiltDb: number): EqBand[] {
  if (Math.abs(tiltDb) < 0.01) return []
  const half = tiltDb / 2
  return [
    {
      id: '__tilt_low',
      type: 'lowshelf',
      freqHz: TILT_PIVOT_HZ,
      gainDb: -half,
      q: TILT_SHELF_Q,
    },
    {
      id: '__tilt_high',
      type: 'highshelf',
      freqHz: TILT_PIVOT_HZ,
      gainDb: half,
      q: TILT_SHELF_Q,
    },
  ]
}

/** Virtual peaking bands for loudness-match corrections (sorted with user peaking by frequency). */
export function loudnessPeakingBands(
  eq: Pick<CanonicalEq, 'loudnessSignalMode' | 'loudnessMatchQMode' | 'loudnessMatchDb'>,
): EqBand[] {
  const q = loudnessCorrectionPeakingQ(eq.loudnessSignalMode, eq.loudnessMatchQMode)
  return LOUDNESS_TEST_FREQS.map((fc) => ({
    id: `__lm_${fc}`,
    type: 'peaking' as const,
    freqHz: fc,
    gainDb: eq.loudnessMatchDb[fc],
    q,
  }))
}

/** Full preview/export band list: tilt, then user + loudness + sweep notches in policy order. */
export function allBandsForChain(eq: CanonicalEq): EqBand[] {
  const tilt = expandTiltBands(eq.tiltDb)
  const lm = loudnessPeakingBands(eq)
  const rest = sortBandsForChain([...eq.bands, ...lm, ...eq.corrections])
  return [...tilt, ...rest]
}

/** Bands that contribute to audio, magnitude, and Peace export (respects `disabledChainIds`). */
export function bandsForChainActive(eq: CanonicalEq): EqBand[] {
  const skip = new Set(eq.disabledChainIds ?? [])
  return allBandsForChain(eq).filter((b) => !skip.has(b.id))
}

export function sortBandsForChain(bands: EqBand[]): EqBand[] {
  const rank = (t: BiquadKind): number => {
    if (t === 'lowshelf') return 0
    if (t === 'highshelf') return 1
    if (t === 'peaking') return 2
    return 3
  }
  return [...bands].sort((a, b) => {
    const d = rank(a.type) - rank(b.type)
    return d !== 0 ? d : a.freqHz - b.freqHz
  })
}

/**
 * Legacy: negative preamp from max positive **band gainDb** only (ignores overlap on the curve).
 * Prefer `preampDbFromCascadePeak` from `./biquadMagnitude` for headroom.
 */
export function computePreampDb(bands: Pick<EqBand, 'gainDb'>[]): number {
  let maxBoost = 0
  for (const b of bands) {
    if (b.gainDb > maxBoost) maxBoost = b.gainDb
  }
  return maxBoost > 0 ? -maxBoost : 0
}

export function withAutoPreamp(eq: CanonicalEq): CanonicalEq {
  const loudnessMatchDb = { ...eq.loudnessMatchDb }
  for (const f of LOUDNESS_TEST_FREQS) {
    loudnessMatchDb[f] = Math.min(0, loudnessMatchDb[f])
  }
  const patched = { ...eq, loudnessMatchDb, userMasterGainDb: 0 }
  return { ...patched, preampDb: preampDbFromCascadePeak(patched) }
}

export function defaultCanonicalEq(): CanonicalEq {
  return {
    version: CANONICAL_VERSION,
    meta: {},
    preampDb: 0,
    userMasterGainDb: 0,
    tiltDb: 0,
    eqBypass: false,
    loudnessSignalMode: 'narrowband',
    loudnessMatchQMode: 'standard',
    loudnessMatchDb: defaultLoudnessMatchDb(),
    corrections: [],
    bands: [
      {
        id: newBandId(),
        type: 'peaking',
        freqHz: 3000,
        gainDb: 0,
        q: 1,
      },
    ],
    disabledChainIds: [],
  }
}

/** JSON shape on disk (same as CanonicalEq; `id` optional for hand-written files). */
type EqBandJson = {
  id?: string
  type: string
  freqHz: number
  gainDb: number
  q: number
}

type CanonicalJson = {
  version?: number
  meta?: EqMeta
  preampDb?: number
  userMasterGainDb?: number
  tiltDb?: number
  eqBypass?: boolean
  loudnessSignalMode?: string
  loudnessMatchQMode?: string
  loudnessMatchDb?: Record<string, number>
  corrections?: EqBandJson[]
  /** Version 1 only: up to 3 cut-only notches. */
  sweepNotches?: EqBandJson[]
  bands?: EqBandJson[]
  disabledChainIds?: unknown[]
}

const KINDS: Set<string> = new Set(['lowshelf', 'highshelf', 'peaking', 'notch'])

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n))
}

export class CanonicalEqParseError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CanonicalEqParseError'
  }
}

export function parseCanonicalEqJson(text: string): CanonicalEq {
  let raw: CanonicalJson
  try {
    raw = JSON.parse(text) as CanonicalJson
  } catch {
    throw new CanonicalEqParseError('Invalid JSON')
  }
  if (raw.version !== 1 && raw.version !== CANONICAL_VERSION) {
    throw new CanonicalEqParseError(`Unsupported version: ${raw.version ?? 'missing'}`)
  }

  const userMasterGainDb = Number(raw.userMasterGainDb ?? 0)
  if (!Number.isFinite(userMasterGainDb)) throw new CanonicalEqParseError('Invalid userMasterGainDb')

  const tiltDb = Number(raw.tiltDb ?? 0)
  if (!Number.isFinite(tiltDb)) throw new CanonicalEqParseError('Invalid tiltDb')

  const eqBypass = Boolean(raw.eqBypass)

  const modeRaw = String(raw.loudnessSignalMode ?? 'narrowband')
  const loudnessSignalMode: LoudnessSignalMode =
    modeRaw === 'tone' ? 'tone' : 'narrowband'

  const qModeRaw = String(raw.loudnessMatchQMode ?? 'standard')
  const loudnessMatchQMode: LoudnessMatchQMode =
    qModeRaw === 'narrow' || qModeRaw === 'wide' ? qModeRaw : 'standard'

  const loudnessMatchDb = defaultLoudnessMatchDb()
  if (raw.loudnessMatchDb && typeof raw.loudnessMatchDb === 'object') {
    for (const f of LOUDNESS_TEST_FREQS) {
      const key = String(f)
      const v = Number((raw.loudnessMatchDb as Record<string, unknown>)[key])
      if (Number.isFinite(v)) loudnessMatchDb[f] = clamp(v, -24, 0)
    }
  }

  /** Version 1 notches were previewed and exported as peaking cuts, so they load unchanged in sound. */
  const rawCorrections: unknown = raw.version === 1 ? raw.sweepNotches : raw.corrections
  const corrections: EqBand[] = []
  const renamedIds = new Map<string, string>()
  if (rawCorrections !== undefined) {
    if (!Array.isArray(rawCorrections)) throw new CanonicalEqParseError('Invalid corrections')
    if (rawCorrections.length > MAX_CORRECTIONS) {
      throw new CanonicalEqParseError(`At most ${MAX_CORRECTIONS} corrections allowed`)
    }
    for (let i = 0; i < rawCorrections.length; i++) {
      const b = rawCorrections[i] as EqBandJson
      if (!b || typeof b !== 'object') throw new CanonicalEqParseError(`Invalid correction at ${i}`)
      const freqHz = Number(b.freqHz)
      const gainDb = Number(b.gainDb)
      const q = Number(b.q)
      if (![freqHz, gainDb, q].every(Number.isFinite)) {
        throw new CanonicalEqParseError(`Invalid correction numerics at ${i}`)
      }
      const given = typeof b.id === 'string' ? b.id : ''
      const id = given.startsWith('sw-') ? given : `sw-${given || newBandId()}`
      if (given && given !== id) renamedIds.set(given, id)
      corrections.push({
        id,
        type: 'peaking',
        freqHz: clamp(freqHz, 1, 24000),
        gainDb: clamp(gainDb, -CORRECTION_MAX_CUT_DB, CORRECTION_MAX_BOOST_DB),
        q: clamp(q, 0.0001, 100),
      })
    }
  }

  let disabledChainIds: string[] = []
  if (raw.disabledChainIds !== undefined) {
    if (!Array.isArray(raw.disabledChainIds)) throw new CanonicalEqParseError('Invalid disabledChainIds')
    disabledChainIds = raw.disabledChainIds
      .filter((x): x is string => typeof x === 'string' && x.length > 0)
      .slice(0, 128)
      .map((id) => renamedIds.get(id) ?? id)
  }

  if (!Array.isArray(raw.bands)) throw new CanonicalEqParseError('Missing bands array')

  const bands: EqBand[] = []
  for (let i = 0; i < raw.bands.length; i++) {
    const b = raw.bands[i]
    if (!b || typeof b !== 'object') throw new CanonicalEqParseError(`Invalid band at index ${i}`)
    if (!KINDS.has(String(b.type))) {
      throw new CanonicalEqParseError(`Invalid band type at index ${i}: ${b.type}`)
    }
    const freqHz = Number(b.freqHz)
    const gainDb = Number(b.gainDb)
    const q = Number(b.q)
    if (![freqHz, gainDb, q].every(Number.isFinite)) {
      throw new CanonicalEqParseError(`Invalid numeric fields at index ${i}`)
    }
    bands.push({
      id: typeof b.id === 'string' && b.id.length > 0 ? b.id : newBandId(),
      type: b.type as BiquadKind,
      freqHz: clamp(freqHz, 1, 24000),
      gainDb: clamp(gainDb, -48, 48),
      q: clamp(q, 0.0001, 100),
    })
  }

  const eq: CanonicalEq = {
    version: CANONICAL_VERSION,
    meta: raw.meta && typeof raw.meta === 'object' ? { ...raw.meta } : {},
    preampDb: 0,
    userMasterGainDb: clamp(userMasterGainDb, -60, 24),
    tiltDb: clamp(tiltDb, -18, 18),
    eqBypass,
    loudnessSignalMode,
    loudnessMatchQMode,
    loudnessMatchDb,
    corrections,
    bands,
    disabledChainIds,
  }
  return withAutoPreamp(eq)
}

export function serializeCanonicalEq(eq: CanonicalEq, pretty = true): string {
  const normalized = withAutoPreamp(eq)
  const out = {
    version: normalized.version,
    meta: normalized.meta,
    preampDb: normalized.preampDb,
    userMasterGainDb: normalized.userMasterGainDb,
    tiltDb: normalized.tiltDb,
    eqBypass: normalized.eqBypass,
    loudnessSignalMode: normalized.loudnessSignalMode,
    loudnessMatchQMode: normalized.loudnessMatchQMode,
    loudnessMatchDb: { ...normalized.loudnessMatchDb },
    corrections: normalized.corrections.map(({ id, type, freqHz, gainDb, q }) => ({
      id,
      type,
      freqHz,
      gainDb,
      q,
    })),
    bands: normalized.bands.map(({ id, type, freqHz, gainDb, q }) => ({
      id,
      type,
      freqHz,
      gainDb,
      q,
    })),
    ...(normalized.disabledChainIds.length > 0
      ? { disabledChainIds: [...normalized.disabledChainIds] }
      : {}),
  }
  return pretty ? `${JSON.stringify(out, null, 2)}\n` : `${JSON.stringify(out)}\n`
}
