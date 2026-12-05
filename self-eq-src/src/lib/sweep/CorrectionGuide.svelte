<script lang="ts">
  import { onDestroy, onMount, untrack } from 'svelte'
  import type { PreviewAudioEngine } from '../audio/previewEngine'
  import {
    answerMatch,
    bandwidthOct,
    BURST_GAP_SEC,
    BURST_SEC,
    matchSlots,
    qFromBandwidthOct,
    ROUND_PAUSE_SEC,
    slotFreqHz,
    startMatch,
    type CompareSides,
    type MatchSlot,
  } from '../eq/amount'
  import { bandMagnitudeDb } from '../eq/biquadMagnitude'
  import { CORRECTION_MAX_BOOST_DB, type CanonicalEq, type EqBand } from '../eq/canonicalEq'
  import {
    LOOP_RANGES,
    LOOP_SEC_PER_OCT,
    REACTION_SEC,
    SWEEP_MAX_HZ,
    SWEEP_MIN_HZ,
    TEST_GAIN_DB,
    WIDTH_MAX_Q,
    WIDTH_MIN_Q,
  } from '../eq/sweep'
  import ZoomStrip from './ZoomStrip.svelte'
  import type { SweepSettings } from './settings'

  let {
    engine,
    eq,
    band,
    isNew,
    settings = $bindable(),
    prepare,
    onChange,
    onAccept,
    onRemove,
    onPreviewGain,
    onCursor,
  }: {
    engine: PreviewAudioEngine
    eq: CanonicalEq
    /** The correction being edited. */
    band: EqBand
    /** Just marked: cancelling discards it instead of restoring old values. */
    isNew: boolean
    settings: SweepSettings
    /** Starts audio and sets the tone level; false if audio is unavailable. */
    prepare: () => Promise<boolean>
    onChange: (patch: Partial<EqBand>) => void
    onAccept: () => void
    onRemove: () => void
    /** Hear this band at another gain (0 = uncorrected) without changing the profile; null = as is. */
    onPreviewGain: (gainDb: number | null) => void
    onCursor: (hz: number | null) => void
  } = $props()

  type Step = 'centre' | 'width' | 'amount' | 'check'
  const STEPS: { id: Step; title: string }[] = [
    { id: 'centre', title: 'Centre' },
    { id: 'width', title: 'Width' },
    { id: 'amount', title: 'Amount' },
    { id: 'check', title: 'Check' },
  ]

  /** Fine and coarse centre steps, in octaves. */
  const CENTRE_STEP = 1 / 192
  const CENTRE_STEP_COARSE = 1 / 48
  const WIDTH_FACTOR = 1.12
  const WIDTH_FACTOR_COARSE = 1.35
  const PULSE_SEC = 0.25
  const PULSE_GAP_SEC = 0.1

  /** The band as it was when this opened. */
  const original = untrack(() => ({ ...band }))
  const isPeak = original.gainDb <= 0
  const defaultQ = original.freqHz < 10000 ? 5 : 7

  let step = $state<Step>('centre')
  let reached = $state(untrack(() => (isNew ? 0 : STEPS.length - 1)))
  let playing = $state(false)
  /** Centre step: exaggerated filter over a loop instead of the bare pulsing tone. */
  let testing = $state(false)
  /** Check step: false = hear it without the correction. */
  let corrected = $state(true)
  let sides = $state<CompareSides>('both')
  let match = $state(untrack(() => startMatch(band.gainDb)))
  let activeSlot = $state<MatchSlot | null>(null)
  let playheadHz = $state<number | null>(null)
  let note = $state<string | null>(null)
  /** Middle of the close-up. Stays put while the centre moves, so the picture does not slide. */
  let anchorHz = $state(untrack(() => band.freqHz))
  /** Centre and width the amount was judged with; null until it has been judged. */
  let amountBasis = $state(untrack(() => (isNew ? null : { freqHz: band.freqHz, q: band.q })))

  let timer: ReturnType<typeof setTimeout> | null = null
  let raf = 0
  /** Bumped on every stop, so that a pending start or timer cannot revive an old sound. */
  let generation = 0

  const index = $derived(STEPS.findIndex((s) => s.id === step))
  const next = $derived(STEPS[index + 1])
  const previous = $derived(STEPS[index - 1])
  const windowLo = $derived(Math.max(SWEEP_MIN_HZ, anchorHz * Math.pow(2, -settings.loopOct)))
  const windowHi = $derived(Math.min(SWEEP_MAX_HZ, anchorHz * Math.pow(2, settings.loopOct)))
  const halfWidthOct = $derived(bandwidthOct(band.q) / 2)
  const amountStale = $derived(
    amountBasis !== null && (amountBasis.freqHz !== band.freqHz || amountBasis.q !== band.q),
  )
  const usesRange = $derived(step !== 'amount')

  function formatHz(hz: number): string {
    return hz >= 1000 ? `${(hz / 1000).toFixed(2)} kHz` : `${Math.round(hz)} Hz`
  }

  function formatGain(db: number): string {
    return `${db > 0 ? '+' : ''}${db.toFixed(1)} dB`
  }

  function stepValue(id: Step): string {
    if (id === 'centre') return formatHz(band.freqHz)
    if (id === 'width') return `Q ${band.q.toFixed(1)}`
    if (id === 'amount') return amountStale ? 'recheck' : formatGain(band.gainDb)
    return ''
  }

  // ---- Sound -----------------------------------------------------------------

  function previewGain(): number | null {
    if (step === 'centre') return testing ? (isPeak ? -TEST_GAIN_DB : TEST_GAIN_DB) : 0
    if (step === 'width') return 0
    if (step === 'check' && !corrected) return 0
    return null
  }

  function clearSound() {
    generation += 1
    if (timer !== null) clearTimeout(timer)
    timer = null
    cancelAnimationFrame(raf)
    activeSlot = null
  }

  function stop() {
    clearSound()
    playing = false
    playheadHz = null
    engine.stopTone()
    onCursor(null)
  }

  function showPlayhead(hz: number | null) {
    playheadHz = hz
    onCursor(hz)
  }

  /** Bare tone at the centre, pulsed so that the ear does not tune it out. */
  function pulse() {
    showPlayhead(band.freqHz)
    engine.playBurst(band.freqHz, 0, PULSE_SEC)
    timer = setTimeout(pulse, (PULSE_SEC + PULSE_GAP_SEC) * 1000)
  }

  function loop() {
    engine.startLoop(windowLo, windowHi, LOOP_SEC_PER_OCT)
    const follow = () => {
      showPlayhead(engine.getLoopHz())
      raf = requestAnimationFrame(follow)
    }
    raf = requestAnimationFrame(follow)
  }

  /** Side tones pass through the filter's skirts too; undo that so only the middle changes. */
  function offsetDbFor(slot: MatchSlot): number {
    if (slot === 1 || eq.eqBypass) return 0
    return -bandMagnitudeDb(band, slotFreqHz(band.freqHz, band.q, slot), engine.getSampleRate())
  }

  function matchRound(i: number) {
    const slots = matchSlots(sides)
    const slot = slots[i % slots.length]!
    const hz = slotFreqHz(band.freqHz, band.q, slot)
    activeSlot = slot
    showPlayhead(hz)
    engine.playBurst(hz, offsetDbFor(slot), BURST_SEC)
    const last = i % slots.length === slots.length - 1
    const wait = BURST_SEC + BURST_GAP_SEC + (last ? ROUND_PAUSE_SEC : 0)
    timer = setTimeout(() => matchRound(i + 1), wait * 1000)
  }

  /** (Re)start whatever the current step sounds like. */
  async function start() {
    clearSound()
    const mine = generation
    onPreviewGain(previewGain())
    if (!(await prepare()) || mine !== generation) return
    playing = true
    if (step === 'amount') matchRound(0)
    else if (step === 'centre' && !testing) pulse()
    else loop()
  }

  // Keep the compensation of a sounding side tone in step with the filter while it is adjusted.
  $effect(() => {
    if (!playing || step !== 'amount' || activeSlot === null) return
    engine.setToneOffsetDb(offsetDbFor(activeSlot))
  })

  // ---- Steps -----------------------------------------------------------------

  function goTo(id: Step) {
    if (step === 'amount') amountBasis = { freqHz: band.freqHz, q: band.q }
    step = id
    reached = Math.max(reached, STEPS.findIndex((s) => s.id === id))
    anchorHz = band.freqHz
    testing = false
    corrected = true
    note = null
    if (id === 'amount') match = startMatch(band.gainDb)
    void start()
  }

  function goNext() {
    if (next) goTo(next.id)
    else accept()
  }

  function goBack() {
    if (previous) goTo(previous.id)
  }

  function accept() {
    stop()
    onAccept()
  }

  function cancel() {
    stop()
    if (isNew) {
      onRemove()
      return
    }
    onChange({ freqHz: original.freqHz, q: original.q, gainDb: original.gainDb })
    onAccept()
  }

  function remove() {
    stop()
    onRemove()
  }

  // ---- Adjustments -------------------------------------------------------------

  function setCentre(hz: number) {
    onChange({ freqHz: Math.min(SWEEP_MAX_HZ, Math.max(SWEEP_MIN_HZ, hz)) })
  }

  /** Re-centre the close-up once the centre gets near its edge. */
  function followCentre(freqHz: number) {
    if (Math.abs(Math.log2(freqHz / anchorHz)) < settings.loopOct * 0.8) return
    anchorHz = freqHz
    if (playing && testing) void start()
  }

  function nudgeCentre(direction: -1 | 1, coarse: boolean) {
    const freqHz = band.freqHz * Math.pow(2, direction * (coarse ? CENTRE_STEP_COARSE : CENTRE_STEP))
    setCentre(freqHz)
    followCentre(freqHz)
  }

  function setQ(q: number) {
    const lo = Math.min(WIDTH_MIN_Q, original.q)
    const hi = Math.max(WIDTH_MAX_Q, original.q)
    onChange({ q: Math.min(hi, Math.max(lo, q)) })
    note = null
  }

  /** +1 = wider (lower Q). */
  function nudgeWidth(direction: -1 | 1, coarse: boolean) {
    const factor = coarse ? WIDTH_FACTOR_COARSE : WIDTH_FACTOR
    setQ(direction === 1 ? band.q / factor : band.q * factor)
  }

  function setHalfWidth(oct: number) {
    setQ(qFromBandwidthOct(2 * Math.max(1 / 48, oct)))
  }

  /** "The problem starts (or ends) here", pressed as the loop passes that point. */
  function markEdge() {
    const hz = engine.getLoopHz(REACTION_SEC)
    if (hz === null) {
      note = 'Press Space to start the loop, then mark an edge as the tone passes it.'
      return
    }
    const half = Math.abs(Math.log2(hz / band.freqHz))
    if (half < 1 / 24) {
      note = 'That was at the centre. Mark where the problem starts or ends.'
      return
    }
    setHalfWidth(half)
  }

  function answer(direction: -1 | 1) {
    // Start from the band's real gain, which sliders elsewhere may have changed.
    match = answerMatch({ ...match, gainDb: band.gainDb }, direction)
    onChange({ gainDb: match.gainDb })
    amountBasis = { freqHz: band.freqHz, q: band.q }
    if (!playing) void start()
  }

  function toggleTest() {
    if (step === 'centre') {
      testing = !testing
      anchorHz = band.freqHz
      void start()
    } else if (step === 'check') {
      corrected = !corrected
      // Only the filter changes; the loop carries on.
      onPreviewGain(previewGain())
    }
  }

  function pickRange(oct: number) {
    settings.loopOct = oct
    anchorHz = band.freqHz
    if (playing) void start()
  }

  function pickSides(value: CompareSides) {
    sides = value
    if (playing) void start()
  }

  function togglePlay() {
    if (playing) stop()
    else void start()
  }

  function onKeyDown(e: KeyboardEvent) {
    if (e.ctrlKey || e.metaKey || e.altKey) return
    const el = e.target as HTMLElement
    const input = el instanceof HTMLInputElement ? el : null
    if (el.tagName === 'SELECT' || el.tagName === 'TEXTAREA') return
    if (input && input.type !== 'checkbox' && input.type !== 'range') return
    // A focused slider keeps its own arrow keys.
    if (input?.type === 'range' && e.key.startsWith('Arrow')) return
    const onControl = el.tagName === 'BUTTON' || input?.type === 'checkbox'
    const key = e.key.length === 1 ? e.key.toLowerCase() : e.key

    if (key === 'ArrowLeft' || key === 'ArrowRight') {
      e.preventDefault()
      const direction = key === 'ArrowLeft' ? -1 : 1
      if (step === 'centre') nudgeCentre(direction, e.shiftKey)
      else if (step === 'width') nudgeWidth(direction, e.shiftKey)
    } else if (key === 'ArrowUp' || key === 'ArrowDown') {
      if (step !== 'amount') return
      e.preventDefault()
      if (!e.repeat) answer(key === 'ArrowUp' ? 1 : -1)
    } else if (e.repeat) {
      if (key === 'Backspace' || key === ' ') e.preventDefault()
    } else if (key === 'Enter' && !onControl) {
      e.preventDefault()
      goNext()
    } else if (key === 'Backspace') {
      e.preventDefault()
      goBack()
    } else if (key === ' ' && !onControl) {
      e.preventDefault()
      togglePlay()
    } else if (key === 'Escape') {
      e.preventDefault()
      cancel()
    } else if (key === 't') {
      toggleTest()
    } else if (key === 'm' && step === 'width') {
      markEdge()
    } else if (usesRange && (key === '1' || key === '2' || key === '3')) {
      pickRange(LOOP_RANGES[Number(key) - 1]!.oct)
    }
  }

  onMount(() => {
    // Whatever had focus before must not swallow Enter, Space or the arrows.
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
    void start()
    const onHidden = () => {
      if (document.hidden) stop()
    }
    document.addEventListener('visibilitychange', onHidden)
    return () => document.removeEventListener('visibilitychange', onHidden)
  })

  onDestroy(() => {
    stop()
    onPreviewGain(null)
  })
</script>

<svelte:window onkeydown={onKeyDown} />

<!-- Clicks must not leave a button focused, or Enter and Space would press it again. -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  class="guide"
  onmousedown={(e) => {
    if ((e.target as HTMLElement).closest('button')) e.preventDefault()
  }}
>
  <div class="top">
    <h3>{isPeak ? 'Peak' : 'Dip'} · {formatHz(band.freqHz)}</h3>
    <button type="button" class="small" onclick={cancel}>
      {isNew ? 'Discard' : 'Cancel changes'} <kbd>Esc</kbd>
    </button>
  </div>

  <ol class="steps">
    {#each STEPS as s, i (s.id)}
      <li>
        <button
          type="button"
          class="step"
          class:step-active={step === s.id}
          class:step-stale={s.id === 'amount' && amountStale}
          aria-current={step === s.id ? 'step' : undefined}
          onclick={() => goTo(s.id)}
        >
          <span>{step !== s.id && i <= reached ? '✓' : i + 1} {s.title}</span>
          <small>{i <= reached ? stepValue(s.id) : ''}</small>
        </button>
      </li>
    {/each}
  </ol>

  {#if step === 'centre'}
    <p class="question">Where is it {isPeak ? 'loudest' : 'quietest'}?</p>
    <p class="hint">
      {#if testing}
        A {TEST_GAIN_DB} dB {isPeak ? 'cut' : 'boost'} is on. Move it until the area sounds most even.
      {:else}
        Move the pulsing tone to the worst spot. The correction is off.
      {/if}
    </p>
  {:else if step === 'width'}
    <p class="question">Where does it start and stop {isPeak ? 'sticking out' : 'fading'}?</p>
    <p class="hint">
      The correction is off. Set the edges to match, or press <kbd>M</kbd> as the tone passes where it starts or
      ends.
    </p>
  {:else if step === 'amount'}
    <p class="question">Is the middle tone louder or quieter than its neighbours?</p>
    <p class="hint">If the neighbours differ from each other, aim for in between.</p>
  {:else}
    <p class="question">Does it sound more even with the correction?</p>
    <p class="hint">Switch it on and off while the loop runs.</p>
  {/if}

  {#if step === 'amount'}
    <div class="slots" aria-hidden="true">
      {#each matchSlots(sides) as slot (slot)}
        <span class="slot" class:slot-active={playing && activeSlot === slot}>
          {slot === 0 ? 'Below' : slot === 1 ? 'Middle' : 'Above'}
          <small>{formatHz(slotFreqHz(band.freqHz, band.q, slot))}</small>
        </span>
      {/each}
    </div>
    <p class="readout">{formatGain(band.gainDb)}</p>
    <div class="pair">
      <button type="button" class="big" onclick={() => answer(-1)}>
        <strong>Middle too loud</strong><kbd>↓</kbd>
      </button>
      <button type="button" class="big" onclick={() => answer(1)}>
        <strong>Middle too quiet</strong><kbd>↑</kbd>
      </button>
    </div>
    <p class="hint">Next step {match.stepDb} dB; it gets finer when you change direction.</p>
    {#if band.gainDb >= CORRECTION_MAX_BOOST_DB}
      <p class="warn" role="status">
        At the {CORRECTION_MAX_BOOST_DB} dB boost limit. A deep dip often cannot be filled; that is fine.
      </p>
    {/if}
    <div class="row" role="group" aria-label="Compare with">
      <span class="label">Compare with</span>
      {#each [['both', 'Both'], ['lower', 'Below only'], ['upper', 'Above only']] as const as [value, text] (value)}
        <button type="button" class="chip" class:chip-active={sides === value} onclick={() => pickSides(value)}>
          {text}
        </button>
      {/each}
    </div>
  {:else}
    <ZoomStrip
      loHz={windowLo}
      hiHz={windowHi}
      centerHz={band.freqHz}
      halfWidthOct={step === 'centre' ? null : halfWidthOct}
      {playheadHz}
      onDrag={step === 'centre'
        ? setCentre
        : step === 'width'
          ? (hz) => setHalfWidth(Math.abs(Math.log2(hz / band.freqHz)))
          : undefined}
      onDragEnd={() => step === 'centre' && followCentre(band.freqHz)}
    />

    {#if step === 'centre'}
      <div class="pair">
        <button type="button" class="big" onclick={(e) => nudgeCentre(-1, e.shiftKey)}>
          <strong>Lower</strong><kbd>←</kbd>
        </button>
        <button type="button" class="big" onclick={(e) => nudgeCentre(1, e.shiftKey)}>
          <strong>Higher</strong><kbd>→</kbd>
        </button>
      </div>
      <div class="row">
        <button type="button" class="chip" class:chip-active={testing} aria-pressed={testing} onclick={toggleTest}>
          Test with {TEST_GAIN_DB} dB <kbd>T</kbd>
        </button>
        <span class="hint inline">Shift + arrows for bigger steps</span>
      </div>
    {:else if step === 'width'}
      <div class="pair">
        <button type="button" class="big" onclick={(e) => nudgeWidth(-1, e.shiftKey)}>
          <strong>Narrower</strong><kbd>←</kbd>
        </button>
        <button type="button" class="big" onclick={(e) => nudgeWidth(1, e.shiftKey)}>
          <strong>Wider</strong><kbd>→</kbd>
        </button>
      </div>
      <div class="row">
        <button type="button" class="chip" onclick={markEdge}>Edge is here <kbd>M</kbd></button>
        <button type="button" class="chip" onclick={() => setQ(defaultQ)}>Use default width</button>
      </div>
    {:else}
      <div class="row">
        <button type="button" class="chip" class:chip-active={corrected} aria-pressed={corrected} onclick={toggleTest}>
          Correction {corrected ? 'on' : 'off'} <kbd>T</kbd>
        </button>
      </div>
    {/if}
  {/if}

  {#if note}
    <p class="warn" role="status">{note}</p>
  {/if}

  <div class="row">
    {#if usesRange}
      <span class="label">Range</span>
      {#each LOOP_RANGES as r, i (r.oct)}
        <button
          type="button"
          class="chip"
          class:chip-active={settings.loopOct === r.oct}
          onclick={() => pickRange(r.oct)}
        >
          {r.label} <kbd>{i + 1}</kbd>
        </button>
      {/each}
    {/if}
    <button type="button" class="chip" onclick={togglePlay}>
      {playing ? 'Pause sound' : 'Play sound'} <kbd>Space</kbd>
    </button>
  </div>

  <div class="nav">
    {#if previous}
      <button type="button" onclick={goBack}>← {previous.title} <kbd>⌫</kbd></button>
    {:else}
      <button type="button" class="danger" onclick={remove}>Remove</button>
    {/if}
    <button type="button" class="primary" onclick={goNext}>
      {next ? `Next: ${next.title}` : 'Accept'} <kbd>Enter</kbd>
    </button>
  </div>
</div>

<style>
  .guide {
    margin-bottom: 0.75rem;
    padding: 0.85rem 1rem;
    border: 1px solid var(--accent-border);
    border-radius: 8px;
  }

  .top,
  .nav {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 0.5rem;
  }

  .nav {
    margin-top: 0.75rem;
  }

  h3 {
    margin: 0;
    font-size: 1rem;
    color: var(--text-h);
  }

  .steps {
    display: grid;
    grid-template-columns: repeat(4, 1fr);
    gap: 0.3rem;
    list-style: none;
    margin: 0.6rem 0 0.75rem;
    padding: 0;
  }

  button {
    font: inherit;
    padding: 0.45rem 0.85rem;
    border-radius: 6px;
    border: 1px solid var(--border);
    background: var(--code-bg);
    color: var(--text-h);
    cursor: pointer;
  }

  button.step {
    display: flex;
    flex-direction: column;
    align-items: center;
    width: 100%;
    height: 100%;
    padding: 0.3rem 0.15rem;
    font-size: 0.82rem;
  }

  .step small {
    font-family: var(--mono);
    font-size: 0.7rem;
    color: var(--text);
    min-height: 1.1em;
  }

  .step-active {
    border-color: var(--accent);
    font-weight: 600;
  }

  .step-stale small {
    color: var(--accent);
    font-weight: 700;
  }

  button.primary,
  button.step-active,
  .chip-active {
    background: var(--accent-bg);
    border-color: var(--accent-border);
  }

  button.small {
    padding: 0.25rem 0.5rem;
    font-size: 0.8rem;
  }

  button.chip {
    font-size: 0.85rem;
    padding: 0.35rem 0.7rem;
    border-radius: 999px;
  }

  button.danger {
    border-color: #dc2626;
    color: #dc2626;
  }

  kbd {
    font-family: var(--mono);
    font-size: 0.72rem;
    color: var(--text);
    border: 1px solid var(--border);
    border-radius: 4px;
    padding: 0 0.25rem;
  }

  .question {
    margin: 0 0 0.2rem;
    font-weight: 600;
    color: var(--text-h);
  }

  .hint {
    margin: 0 0 0.6rem;
    font-size: 0.84rem;
    line-height: 1.45;
  }

  .hint.inline {
    margin: 0;
  }

  .warn {
    margin: 0 0 0.6rem;
    font-size: 0.84rem;
    font-weight: 600;
    color: var(--text-h);
  }

  .row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.4rem;
    margin-bottom: 0.5rem;
  }

  .label {
    font-size: 0.85rem;
    font-weight: 500;
    color: var(--text-h);
  }

  .pair {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 0.6rem;
    margin-bottom: 0.6rem;
  }

  button.big {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.2rem;
    padding: 0.7rem 0.5rem;
    touch-action: manipulation;
    user-select: none;
    -webkit-user-select: none;
  }

  .slots {
    display: flex;
    gap: 0.5rem;
    margin-bottom: 0.5rem;
  }

  .slot {
    flex: 1;
    display: flex;
    flex-direction: column;
    align-items: center;
    padding: 0.4rem;
    border: 1px solid var(--border);
    border-radius: 6px;
    font-size: 0.85rem;
    color: var(--text-h);
  }

  .slot small {
    font-family: var(--mono);
    color: var(--text);
  }

  .slot-active {
    background: var(--accent-bg);
    border-color: var(--accent);
  }

  .readout {
    margin: 0 0 0.5rem;
    text-align: center;
    font-family: var(--mono);
    font-size: 1.15rem;
    font-weight: 700;
    color: var(--text-h);
  }
</style>
