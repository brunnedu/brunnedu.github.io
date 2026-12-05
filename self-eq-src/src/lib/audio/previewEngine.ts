/** Convert decibels to linear gain (Web Audio `GainNode.gain`). */
export function dbToLinear(db: number): number {
  return Math.pow(10, db / 20)
}

/**
 * Paul Kellet-style pink noise into an `AudioBuffer`, peak-normalized for headroom.
 */
export function createPinkNoiseBuffer(ctx: BaseAudioContext, durationSec: number): AudioBuffer {
  const sampleRate = ctx.sampleRate
  const frames = Math.floor(sampleRate * durationSec)
  const buffer = ctx.createBuffer(1, frames, sampleRate)
  const data = buffer.getChannelData(0)
  let b0 = 0
  let b1 = 0
  let b2 = 0
  let b3 = 0
  let b4 = 0
  let b5 = 0
  let b6 = 0
  for (let i = 0; i < frames; i++) {
    const white = Math.random() * 2 - 1
    b0 = 0.99886 * b0 + white * 0.0555179
    b1 = 0.99332 * b1 + white * 0.0750759
    b2 = 0.969 * b2 + white * 0.153852
    b3 = 0.8665 * b3 + white * 0.3104856
    b4 = 0.55 * b4 + white * 0.5329522
    b5 = -0.7616 * b5 - white * 0.016898
    const out = b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362
    b6 = white * 0.115926
    data[i] = out
  }
  let peak = 0
  for (let i = 0; i < frames; i++) peak = Math.max(peak, Math.abs(data[i]))
  if (peak > 0) {
    const scale = 0.2 / peak
    for (let i = 0; i < frames; i++) data[i] *= scale
  }
  return buffer
}

/** Looping white noise for narrowband loudness stimuli (peak-normalized). */
export function createWhiteNoiseBuffer(ctx: BaseAudioContext, durationSec: number): AudioBuffer {
  const sampleRate = ctx.sampleRate
  const frames = Math.floor(sampleRate * durationSec)
  const buffer = ctx.createBuffer(1, frames, sampleRate)
  const data = buffer.getChannelData(0)
  for (let i = 0; i < frames; i++) data[i] = Math.random() * 2 - 1
  let peak = 0
  for (let i = 0; i < frames; i++) peak = Math.max(peak, Math.abs(data[i]))
  if (peak > 0) {
    const scale = 0.25 / peak
    for (let i = 0; i < frames; i++) data[i] *= scale
  }
  return buffer
}

import { bandsForChainActive, type CanonicalEq, type EqBand } from '../eq/canonicalEq'
import {
  LOUDNESS_REFERENCE_HZ,
  thirdOctaveBandpassQ,
  type LoudnessCalUi,
} from '../eq/loudness'
import { DEFAULT_TONE_LEVEL_DB, freqAfter, pingPongHz, sweepSeconds } from '../eq/sweep'
import { applyBandToBiquad, createFilterNode, needsFixedCoefficients } from '../eq/applyBandToBiquad'

export type ToneStatus = { mode: 'off' | 'hold' | 'sweep' | 'loop'; hz: number }

/** One built filter cascade with its own output gain, so a replacement can be crossfaded in. */
type EqChain = { signature: string; input: AudioNode; output: GainNode; nodes: AudioNode[] }

const CROSSFADE_SEC = 0.02
const TONE_FADE_IN_SEC = 0.08
const TONE_FADE_OUT_SEC = 0.03
/** Passes scheduled ahead for a loop; several minutes, far longer than anyone listens. */
const LOOP_PASSES = 200

function rampTo(param: AudioParam, value: number, now: number, durationSec: number): void {
  const from = param.value
  param.cancelScheduledValues(now)
  param.setValueAtTime(from, now)
  param.linearRampToValueAtTime(value, now + durationSec)
}

/**
 * Preview: pink + optional calibration tones → preamp → PEQ → master (or bypass).
 */
export class PreviewAudioEngine {
  private ctx: AudioContext | null = null
  private masterGain: GainNode | null = null
  private preampGain: GainNode | null = null
  private bypassGain: GainNode | null = null
  private pinkMute: GainNode | null = null
  private pinkSource: AudioBufferSourceNode | null = null
  private chain: EqChain | null = null

  private whiteSource: AudioBufferSourceNode | null = null
  private bpFilter: BiquadFilterNode | null = null
  private whiteTrim: GainNode | null = null
  private nbGate: GainNode | null = null
  private osc: OscillatorNode | null = null
  private toneTrim: GainNode | null = null
  private toneGate: GainNode | null = null
  private lmMerge: GainNode | null = null
  private calMute: GainNode | null = null

  private toneOsc: OscillatorNode | null = null
  /** On/off envelope of the sweep tone. */
  private toneEnvelope: GainNode | null = null
  /** Per-tone level offset used when matching the amount; 0 dB otherwise. */
  private toneOffset: GainNode | null = null
  /** User-set level of the sweep tone. */
  private toneLevel: GainNode | null = null
  private toneLevelDb = DEFAULT_TONE_LEVEL_DB
  private toneMode: ToneStatus['mode'] = 'off'
  private loop: { loHz: number; hiHz: number; passSec: number; t0: number } | null = null
  private toneHz = 1000
  private sweep: { fromHz: number; t0: number; endT: number; secPerOct: number; toHz: number } | null = null

  private musicMute: GainNode | null = null
  private musicSource: AudioBufferSourceNode | null = null

  private masterGainDb = 0
  private pinkAudible = false
  /** While true, pink is forced silent so calibration tones are audible. */
  private pinkSuppressedForCal = false

  getMasterGainDb(): number {
    return this.masterGainDb
  }

  isPinkAudible(): boolean {
    return this.pinkAudible
  }

  getContextState(): AudioContextState {
    return this.ctx?.state ?? 'suspended'
  }

  /** Sample rate for magnitude plot / export notes (default 48 kHz before context exists). */
  getSampleRate(): number {
    return this.ctx?.sampleRate ?? 48000
  }

  async decodeMusicFile(arrayBuffer: ArrayBuffer): Promise<AudioBuffer> {
    await this.ensureReady()
    if (!this.ctx) throw new Error('AudioContext missing')
    return await this.ctx.decodeAudioData(arrayBuffer.slice(0))
  }

  async ensureReady(): Promise<void> {
    const AC = globalThis.AudioContext ?? (globalThis as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (!AC) throw new Error('Web Audio API not supported')
    if (!this.ctx) {
      this.ctx = new AC()
      this.buildGraph()
    }
    if (this.ctx.state === 'suspended') {
      await this.ctx.resume()
    }
  }

  private buildGraph(): void {
    if (!this.ctx) return

    this.masterGain = this.ctx.createGain()
    this.masterGain.gain.value = dbToLinear(this.masterGainDb)
    this.masterGain.connect(this.ctx.destination)

    this.preampGain = this.ctx.createGain()
    this.preampGain.gain.value = 1

    // Bypass shares the preamp, so flat and EQ'd sound are compared at the same level.
    this.bypassGain = this.ctx.createGain()
    this.bypassGain.gain.value = 0
    this.preampGain.connect(this.bypassGain)
    this.bypassGain.connect(this.masterGain)

    this.pinkMute = this.ctx.createGain()
    this.pinkMute.gain.value = 0
    this.pinkMute.connect(this.preampGain)

    const pinkBuffer = createPinkNoiseBuffer(this.ctx, 4)
    const pinkSrc = this.ctx.createBufferSource()
    pinkSrc.buffer = pinkBuffer
    pinkSrc.loop = true
    pinkSrc.connect(this.pinkMute)
    pinkSrc.start(0)
    this.pinkSource = pinkSrc

    const qBp = thirdOctaveBandpassQ()
    const whiteBuf = createWhiteNoiseBuffer(this.ctx, 2)
    this.whiteSource = this.ctx.createBufferSource()
    this.whiteSource.buffer = whiteBuf
    this.whiteSource.loop = true

    this.bpFilter = this.ctx.createBiquadFilter()
    this.bpFilter.type = 'bandpass'
    this.bpFilter.frequency.value = LOUDNESS_REFERENCE_HZ
    this.bpFilter.Q.value = qBp

    this.whiteTrim = this.ctx.createGain()
    this.whiteTrim.gain.value = 0.38

    this.nbGate = this.ctx.createGain()
    this.nbGate.gain.value = 1

    this.whiteSource.connect(this.bpFilter)
    this.bpFilter.connect(this.whiteTrim)
    this.whiteTrim.connect(this.nbGate)

    this.osc = this.ctx.createOscillator()
    this.osc.type = 'sine'
    this.osc.frequency.value = LOUDNESS_REFERENCE_HZ
    this.osc.start(0)

    this.toneTrim = this.ctx.createGain()
    this.toneTrim.gain.value = 0.14

    this.toneGate = this.ctx.createGain()
    this.toneGate.gain.value = 0

    this.osc.connect(this.toneTrim)
    this.toneTrim.connect(this.toneGate)

    this.lmMerge = this.ctx.createGain()
    this.lmMerge.gain.value = 1
    this.nbGate.connect(this.lmMerge)
    this.toneGate.connect(this.lmMerge)

    this.calMute = this.ctx.createGain()
    this.calMute.gain.value = 0
    this.lmMerge.connect(this.calMute)
    this.calMute.connect(this.preampGain)

    this.toneOsc = this.ctx.createOscillator()
    this.toneOsc.type = 'sine'
    this.toneOsc.frequency.value = this.toneHz
    this.toneOsc.start(0)

    this.toneEnvelope = this.ctx.createGain()
    this.toneEnvelope.gain.value = 0
    this.toneOffset = this.ctx.createGain()
    this.toneLevel = this.ctx.createGain()
    this.toneLevel.gain.value = dbToLinear(this.toneLevelDb)
    this.toneOsc.connect(this.toneEnvelope)
    this.toneEnvelope.connect(this.toneOffset)
    this.toneOffset.connect(this.toneLevel)
    this.toneLevel.connect(this.preampGain)

    this.musicMute = this.ctx.createGain()
    this.musicMute.gain.value = 0
    this.musicMute.connect(this.preampGain)

    this.whiteSource.start(0)
  }

  /**
   * Updates filter values in place where possible. The cascade is only rebuilt (and crossfaded)
   * when its structure changes. `preampDb` may be lower than `eq.preampDb` to hold a fixed level.
   */
  applyCanonicalEq(eq: CanonicalEq, preampDb: number = eq.preampDb): void {
    if (!this.ctx || !this.preampGain || !this.bypassGain || !this.masterGain) return
    const now = this.ctx.currentTime

    this.preampGain.gain.setTargetAtTime(dbToLinear(preampDb), now, 0.015)

    const bands = bandsForChainActive(eq)
    const signature = bands
      .map((b) => (needsFixedCoefficients(b) ? `${b.id}:${b.type}:${b.freqHz}:${b.q}:${b.gainDb}` : `${b.id}:${b.type}`))
      .join('|')

    if (this.chain?.signature !== signature) {
      this.replaceChain(bands, signature)
    } else {
      let i = 0
      for (const band of bands) {
        const node = this.chain.nodes[i++]
        if (node instanceof BiquadFilterNode) applyBandToBiquad(node, band, now)
      }
    }

    rampTo(this.bypassGain.gain, eq.eqBypass ? 1 : 0, now, CROSSFADE_SEC)
    rampTo(this.chain!.output.gain, eq.eqBypass ? 0 : 1, now, CROSSFADE_SEC)
  }

  private replaceChain(bands: EqBand[], signature: string): void {
    if (!this.ctx || !this.preampGain || !this.masterGain) return
    const output = this.ctx.createGain()
    output.gain.value = 0
    output.connect(this.masterGain)

    const nodes = bands
      .map((band) => createFilterNode(this.ctx!, band))
      .filter((n): n is AudioNode => n !== null)
    for (let i = 0; i < nodes.length - 1; i++) nodes[i]!.connect(nodes[i + 1]!)
    nodes[nodes.length - 1]?.connect(output)
    const input = nodes[0] ?? output
    this.preampGain.connect(input)

    const old = this.chain
    this.chain = { signature, input, output, nodes }
    if (!old) return
    rampTo(old.output.gain, 0, this.ctx.currentTime, CROSSFADE_SEC)
    setTimeout(() => {
      try {
        this.preampGain?.disconnect(old.input)
      } catch {
        /* already disconnected */
      }
      for (const n of old.nodes) n.disconnect()
      old.output.disconnect()
    }, CROSSFADE_SEC * 1000 + 80)
  }

  /**
   * Phase 4 loudness calibration: reference 1 kHz vs test bands, narrowband or sine.
   * Tones are summed with pink at the preamp input and run through the same EQ as pink.
   */
  applyLoudnessCal(ui: LoudnessCalUi): void {
    if (!this.ctx || !this.bpFilter || !this.osc || !this.nbGate || !this.toneGate || !this.calMute) return

    const now = this.ctx.currentTime
    const freqHz = ui.route === 'reference' ? LOUDNESS_REFERENCE_HZ : ui.testFreq

    this.bpFilter.frequency.setTargetAtTime(freqHz, now, 0.02)
    this.osc.frequency.setTargetAtTime(freqHz, now, 0.02)

    const wantNb = ui.signalMode === 'narrowband' ? 1 : 0
    const wantTone = ui.signalMode === 'tone' ? 1 : 0
    this.nbGate.gain.setTargetAtTime(wantNb, now, 0.025)
    this.toneGate.gain.setTargetAtTime(wantTone, now, 0.025)

    this.pinkSuppressedForCal = ui.playing
    this.rampPinkMute()

    const calTarget = ui.playing ? 1 : 0
    this.calMute.gain.cancelScheduledValues(now)
    this.calMute.gain.setValueAtTime(this.calMute.gain.value, now)
    this.calMute.gain.linearRampToValueAtTime(calTarget, now + 0.03)
  }

  setMasterGainDb(db: number): void {
    this.masterGainDb = db
    if (this.masterGain) {
      this.masterGain.gain.value = dbToLinear(db)
    }
  }

  setUserMasterFromCanonical(userMasterGainDb: number): void {
    this.setMasterGainDb(userMasterGainDb)
  }

  setPinkAudible(audible: boolean): void {
    this.pinkAudible = audible
    this.rampPinkMute()
  }

  setToneLevelDb(db: number): void {
    this.toneLevelDb = db
    if (this.toneLevel && this.ctx) {
      this.toneLevel.gain.setTargetAtTime(dbToLinear(db), this.ctx.currentTime, 0.015)
    }
  }

  /** Steady sine at `hz`, for exploring by hand. */
  holdTone(hz: number): void {
    if (!this.ctx || !this.toneOsc || !this.toneEnvelope) return
    const now = this.ctx.currentTime
    this.setToneOffsetDb(0)
    const wasSilent = this.getToneStatus().mode === 'off'
    this.toneOsc.frequency.cancelScheduledValues(now)
    if (wasSilent) this.toneOsc.frequency.setValueAtTime(hz, now)
    else this.toneOsc.frequency.setTargetAtTime(hz, now, 0.008)
    rampTo(this.toneEnvelope.gain, 1, now, TONE_FADE_IN_SEC)
    this.sweep = null
    this.loop = null
    this.toneHz = hz
    this.toneMode = 'hold'
    this.rampPinkMute()
  }

  /** Exponential sweep at constant speed. Fades out by itself at `toHz`. */
  startSweep(fromHz: number, toHz: number, secPerOct: number): void {
    if (!this.ctx || !this.toneOsc || !this.toneEnvelope) return
    const now = this.ctx.currentTime
    const duration = Math.max(0.2, sweepSeconds(fromHz, toHz, secPerOct))
    const endT = now + duration
    this.setToneOffsetDb(0)

    this.toneOsc.frequency.cancelScheduledValues(now)
    this.toneOsc.frequency.setValueAtTime(fromHz, now)
    this.toneOsc.frequency.exponentialRampToValueAtTime(toHz, endT)

    const gain = this.toneEnvelope.gain
    rampTo(gain, 1, now, TONE_FADE_IN_SEC)
    gain.setValueAtTime(1, Math.max(now + TONE_FADE_IN_SEC, endT - TONE_FADE_OUT_SEC))
    gain.linearRampToValueAtTime(0, Math.max(now + TONE_FADE_IN_SEC + TONE_FADE_OUT_SEC, endT))

    this.loop = null
    this.sweep = { fromHz, toHz, secPerOct, t0: now, endT }
    this.toneMode = 'sweep'
    this.rampPinkMute()
  }

  /** Continuous up-and-down sweep between two frequencies until stopped. */
  startLoop(loHz: number, hiHz: number, secPerOct: number): void {
    if (!this.ctx || !this.toneOsc || !this.toneEnvelope) return
    const now = this.ctx.currentTime
    const passSec = Math.max(0.2, sweepSeconds(loHz, hiHz, secPerOct))
    this.setToneOffsetDb(0)

    const frequency = this.toneOsc.frequency
    frequency.cancelScheduledValues(now)
    frequency.setValueAtTime(loHz, now)
    for (let i = 1; i <= LOOP_PASSES; i++) {
      frequency.exponentialRampToValueAtTime(i % 2 === 1 ? hiHz : loHz, now + i * passSec)
    }
    rampTo(this.toneEnvelope.gain, 1, now, TONE_FADE_IN_SEC)

    this.sweep = null
    this.loop = { loHz, hiHz, passSec, t0: now }
    this.toneMode = 'loop'
    this.rampPinkMute()
  }

  /** Where the loop was `secondsAgo`, or null when no loop is running. */
  getLoopHz(secondsAgo = 0): number | null {
    if (!this.ctx || !this.loop) return null
    const { loHz, hiHz, passSec, t0 } = this.loop
    return pingPongHz(loHz, hiHz, passSec, this.ctx.currentTime - t0 - secondsAgo)
  }

  /** Level offset of the current tone, on top of the user-set tone level. */
  setToneOffsetDb(db: number): void {
    if (!this.ctx || !this.toneOffset) return
    const now = this.ctx.currentTime
    this.toneOffset.gain.cancelScheduledValues(now)
    this.toneOffset.gain.setTargetAtTime(dbToLinear(db), now, 0.015)
  }

  /** One short sine with soft edges, for tone-by-tone comparison. */
  playBurst(hz: number, offsetDb: number, durationSec: number): void {
    if (!this.ctx || !this.toneOsc || !this.toneEnvelope || !this.toneOffset) return
    const now = this.ctx.currentTime
    const fade = TONE_FADE_OUT_SEC
    // Fade out whatever is still sounding before jumping to the new frequency.
    rampTo(this.toneEnvelope.gain, 0, now, fade)
    const start = now + fade + 0.005

    this.toneOsc.frequency.cancelScheduledValues(now)
    this.toneOsc.frequency.setValueAtTime(hz, start)
    this.toneOffset.gain.cancelScheduledValues(now)
    this.toneOffset.gain.setValueAtTime(dbToLinear(offsetDb), start)

    const gain = this.toneEnvelope.gain
    gain.setValueAtTime(0, start)
    gain.linearRampToValueAtTime(1, start + fade)
    gain.setValueAtTime(1, start + durationSec - fade)
    gain.linearRampToValueAtTime(0, start + durationSec)

    this.sweep = null
    this.loop = null
    this.toneHz = hz
    this.toneMode = 'hold'
    this.rampPinkMute()
  }

  stopTone(): void {
    if (!this.ctx || !this.toneOsc || !this.toneEnvelope || this.toneMode === 'off') return
    const now = this.ctx.currentTime
    const { hz } = this.getToneStatus()
    this.toneOsc.frequency.cancelScheduledValues(now)
    this.toneOsc.frequency.setValueAtTime(hz, now)
    rampTo(this.toneEnvelope.gain, 0, now, TONE_FADE_OUT_SEC)
    this.sweep = null
    this.loop = null
    this.toneHz = hz
    this.toneMode = 'off'
    this.rampPinkMute()
  }

  /** Current tone state from the audio clock; used for the cursor and for marking. */
  getToneStatus(): ToneStatus {
    const loopHz = this.getLoopHz()
    if (loopHz !== null) this.toneHz = loopHz
    if (this.ctx && this.sweep) {
      const { fromHz, toHz, secPerOct, t0, endT } = this.sweep
      if (this.ctx.currentTime >= endT) {
        this.sweep = null
        this.toneHz = toHz
        this.toneMode = 'off'
        this.rampPinkMute()
      } else {
        this.toneHz = freqAfter(fromHz, this.ctx.currentTime - t0, secPerOct)
      }
    }
    return { mode: this.toneMode, hz: this.toneHz }
  }

  /** Replace looping music with decoded buffer (stereo mixed to graph input). */
  loadUserMusic(buffer: AudioBuffer): void {
    if (!this.ctx || !this.musicMute) return
    try {
      this.musicSource?.stop()
    } catch {
      /* noop */
    }
    this.musicSource = null
    const src = this.ctx.createBufferSource()
    src.buffer = buffer
    src.loop = true
    src.connect(this.musicMute)
    src.start(0)
    this.musicSource = src
  }

  setMusicAudible(audible: boolean): void {
    if (!this.musicMute || !this.ctx) return
    const now = this.ctx.currentTime
    const g = audible ? 0.22 : 0
    this.musicMute.gain.cancelScheduledValues(now)
    this.musicMute.gain.setValueAtTime(this.musicMute.gain.value, now)
    this.musicMute.gain.linearRampToValueAtTime(g, now + 0.04)
  }

  stopUserMusic(): void {
    try {
      this.musicSource?.stop()
    } catch {
      /* noop */
    }
    this.musicSource = null
    if (this.musicMute && this.ctx) {
      const now = this.ctx.currentTime
      this.musicMute.gain.cancelScheduledValues(now)
      this.musicMute.gain.setValueAtTime(0, now)
    }
  }

  private rampPinkMute(): void {
    if (!this.pinkMute || !this.ctx) return
    const now = this.ctx.currentTime
    const effective = this.pinkAudible && !this.pinkSuppressedForCal && this.toneMode === 'off'
    const target = effective ? 1 : 0
    this.pinkMute.gain.cancelScheduledValues(now)
    this.pinkMute.gain.setValueAtTime(this.pinkMute.gain.value, now)
    this.pinkMute.gain.linearRampToValueAtTime(target, now + 0.02)
  }

  dispose(): void {
    try {
      this.pinkSource?.stop()
    } catch {
      /* already stopped */
    }
    try {
      this.whiteSource?.stop()
    } catch {
      /* noop */
    }
    try {
      this.musicSource?.stop()
    } catch {
      /* noop */
    }
    this.ctx?.close()
    this.ctx = null
    this.pinkSource = null
    this.whiteSource = null
    this.musicSource = null
    this.osc = null
    this.toneOsc = null
    this.chain = null
    this.masterGain = null
    this.preampGain = null
    this.bypassGain = null
    this.pinkMute = null
    this.bpFilter = null
    this.whiteTrim = null
    this.nbGate = null
    this.toneTrim = null
    this.toneGate = null
    this.lmMerge = null
    this.calMute = null
    this.toneEnvelope = null
    this.toneOffset = null
    this.toneLevel = null
    this.musicMute = null
    this.sweep = null
    this.loop = null
    this.toneMode = 'off'
    this.pinkAudible = false
    this.pinkSuppressedForCal = false
  }
}
