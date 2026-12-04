import type { EqBand } from './canonicalEq'
import { bandToCoeffs } from './biquadMagnitude'

/**
 * The browser's shelf filters ignore Q and behave as Q = 1/√2. Shelves with any other Q need
 * an `IIRFilterNode`, whose coefficients are fixed once created.
 */
export function needsFixedCoefficients(band: EqBand): boolean {
  const shelf = band.type === 'lowshelf' || band.type === 'highshelf'
  return shelf && Math.abs(band.q - Math.SQRT1_2) > 0.01
}

/** Set (or glide to) the band's values on a native filter node. */
export function applyBandToBiquad(node: BiquadFilterNode, band: EqBand, glideAt?: number): void {
  node.type = band.type
  const values: [AudioParam, number][] = [
    [node.frequency, band.freqHz],
    [node.Q, band.q],
    [node.gain, band.type === 'notch' ? 0 : band.gainDb],
  ]
  for (const [param, value] of values) {
    if (glideAt === undefined) param.value = value
    else param.setTargetAtTime(value, glideAt, 0.015)
  }
}

export function createFilterNode(ctx: BaseAudioContext, band: EqBand): AudioNode | null {
  if (needsFixedCoefficients(band)) {
    const c = bandToCoeffs(band, ctx.sampleRate)
    return c ? ctx.createIIRFilter([c.b0, c.b1, c.b2], [1, c.a1, c.a2]) : null
  }
  const node = ctx.createBiquadFilter()
  applyBandToBiquad(node, band)
  return node
}
