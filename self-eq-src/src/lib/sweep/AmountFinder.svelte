<script lang="ts">
  import { onDestroy, onMount, untrack } from 'svelte'
  import type { PreviewAudioEngine } from '../audio/previewEngine'
  import {
    answerMatch,
    BURST_GAP_SEC,
    BURST_SEC,
    CHECK_PASS_SEC,
    CHECK_PAUSE_SEC,
    matchSlots,
    ROUND_PAUSE_SEC,
    sideDistanceOct,
    slotFreqHz,
    startMatch,
    type CompareSides,
    type MatchSlot,
  } from '../eq/amount'
  import { bandMagnitudeDb } from '../eq/biquadMagnitude'
  import { CORRECTION_MAX_BOOST_DB, type CanonicalEq, type EqBand } from '../eq/canonicalEq'
  import { MARK_MAX_Q, MARK_MIN_Q, SWEEP_MAX_HZ, SWEEP_MIN_HZ } from '../eq/sweep'

  let {
    engine,
    eq,
    band,
    prepare,
    onChange,
    onDone,
    onRemove,
    onMuteInPreview,
    onCursor,
  }: {
    engine: PreviewAudioEngine
    eq: CanonicalEq
    /** The correction being tuned. */
    band: EqBand
    /** Starts audio and sets the tone level; false if audio is unavailable. */
    prepare: () => Promise<boolean>
    onChange: (patch: Partial<EqBand>) => void
    onDone: () => void
    onRemove: () => void
    /** Hear the chain without this band, leaving the profile itself unchanged. */
    onMuteInPreview: (muted: boolean) => void
    onCursor: (hz: number | null) => void
  } = $props()

  type Mode = 'match' | 'check'

  /** The band as it was when this panel opened, for "Undo changes". */
  const original = untrack(() => ({ ...band }))

  let mode = $state<Mode>('match')
  let playing = $state(false)
  let sides = $state<CompareSides>('both')
  let match = $state(untrack(() => startMatch(band.gainDb)))
  let activeSlot = $state<MatchSlot | null>(null)
  let checkCorrected = $state(true)

  let timer: ReturnType<typeof setTimeout> | null = null
  let raf = 0
  /** Bumped on every stop, so that a pending start or timer cannot revive an old loop. */
  let generation = 0

  const title = $derived(band.gainDb > 0 ? 'Dip' : 'Peak')
  const atBoostLimit = $derived(band.gainDb >= CORRECTION_MAX_BOOST_DB)

  function formatHz(hz: number): string {
    return hz >= 1000 ? `${(hz / 1000).toFixed(2)} kHz` : `${Math.round(hz)} Hz`
  }

  /**
   * Side tones pass through the filter's skirts too. Undo that, so that only the middle tone
   * changes while the amount is adjusted.
   */
  function offsetDbFor(slot: MatchSlot): number {
    if (slot === 1 || eq.eqBypass) return 0
    return -bandMagnitudeDb(band, slotFreqHz(band.freqHz, band.q, slot), engine.getSampleRate())
  }

  // Keep the compensation of a sounding side tone in step with the filter while it is adjusted.
  $effect(() => {
    if (!playing || mode !== 'match' || activeSlot === null) return
    engine.setToneOffsetDb(offsetDbFor(activeSlot))
  })

  function clearLoop() {
    generation += 1
    if (timer !== null) clearTimeout(timer)
    timer = null
    cancelAnimationFrame(raf)
    activeSlot = null
  }

  function stop() {
    clearLoop()
    playing = false
    engine.stopTone()
    onMuteInPreview(false)
    onCursor(null)
  }

  function matchRound(index: number) {
    const slots = matchSlots(sides)
    const slot = slots[index % slots.length]!
    const hz = slotFreqHz(band.freqHz, band.q, slot)
    activeSlot = slot
    onCursor(hz)
    engine.playBurst(hz, offsetDbFor(slot), BURST_SEC)
    const last = index % slots.length === slots.length - 1
    const wait = BURST_SEC + BURST_GAP_SEC + (last ? ROUND_PAUSE_SEC : 0)
    timer = setTimeout(() => matchRound(index + 1), wait * 1000)
  }

  function checkPass(corrected: boolean) {
    checkCorrected = corrected
    onMuteInPreview(!corrected)
    const half = sideDistanceOct(band.q)
    const from = Math.max(SWEEP_MIN_HZ, band.freqHz * Math.pow(2, -half))
    const to = Math.min(SWEEP_MAX_HZ, band.freqHz * Math.pow(2, half))
    engine.startSweep(from, to, CHECK_PASS_SEC / Math.log2(to / from))

    cancelAnimationFrame(raf)
    const follow = () => {
      const status = engine.getToneStatus()
      onCursor(status.mode === 'off' ? null : status.hz)
      if (status.mode !== 'off') raf = requestAnimationFrame(follow)
    }
    raf = requestAnimationFrame(follow)
    timer = setTimeout(() => checkPass(!corrected), (CHECK_PASS_SEC + CHECK_PAUSE_SEC) * 1000)
  }

  async function start(next: Mode = mode) {
    clearLoop()
    const mine = generation
    mode = next
    onMuteInPreview(false)
    if (!(await prepare()) || mine !== generation) return
    playing = true
    if (next === 'match') matchRound(0)
    else checkPass(true)
  }

  function answer(direction: -1 | 1) {
    // Start from the band's real gain, which the sliders elsewhere may have changed.
    match = answerMatch({ ...match, gainDb: band.gainDb }, direction)
    onChange({ gainDb: match.gainDb })
    if (!playing || mode !== 'match') void start('match')
  }

  function moveCentre(direction: -1 | 1) {
    const freqHz = Math.min(
      SWEEP_MAX_HZ,
      Math.max(SWEEP_MIN_HZ, band.freqHz * Math.pow(2, direction / 48)),
    )
    onChange({ freqHz })
  }

  function changeWidth(factor: number) {
    const q = Math.min(Math.max(MARK_MAX_Q, band.q), Math.max(Math.min(MARK_MIN_Q, band.q), band.q * factor))
    onChange({ q })
  }

  function pickSides(next: CompareSides) {
    sides = next
    if (playing && mode === 'match') void start('match')
  }

  function undo() {
    onChange({ freqHz: original.freqHz, q: original.q, gainDb: original.gainDb })
    match = startMatch(original.gainDb)
  }

  function done() {
    stop()
    onDone()
  }

  function onKeyDown(e: KeyboardEvent) {
    if (e.ctrlKey || e.metaKey || e.altKey) return
    const el = e.target as HTMLElement
    if (el instanceof HTMLInputElement && el.type !== 'checkbox') return

    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      if (!e.repeat) answer(e.key === 'ArrowDown' ? -1 : 1)
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault()
      moveCentre(e.key === 'ArrowLeft' ? -1 : 1)
    } else if (e.key === 'Enter' && el.tagName !== 'BUTTON') {
      e.preventDefault()
      done()
    } else if (e.key === 'Escape') {
      undo()
      done()
    } else if (e.key === ' ' && el.tagName !== 'BUTTON' && !(el instanceof HTMLInputElement)) {
      e.preventDefault()
      if (playing) stop()
      else void start()
    }
  }

  onMount(() => {
    void start('match')
    const onHidden = () => {
      if (document.hidden) stop()
    }
    document.addEventListener('visibilitychange', onHidden)
    return () => document.removeEventListener('visibilitychange', onHidden)
  })

  onDestroy(stop)
</script>

<svelte:window onkeydown={onKeyDown} />

<div class="finder" role="group" aria-label="Amount finder">
  <h3>{title} at {formatHz(band.freqHz)}</h3>
  <p class="readout">
    <strong>{band.gainDb > 0 ? '+' : ''}{band.gainDb.toFixed(1)} dB</strong> · Q {band.q.toFixed(1)}
  </p>

  <div class="row" role="group" aria-label="Listening mode">
    <button type="button" class="chip" class:chip-active={mode === 'match'} onclick={() => void start('match')}>
      1 · Match
    </button>
    <button type="button" class="chip" class:chip-active={mode === 'check'} onclick={() => void start('check')}>
      2 · Check
    </button>
    <button type="button" class="small" onclick={() => (playing ? stop() : void start())}>
      {playing ? 'Stop sound' : 'Play'}
    </button>
  </div>

  {#if mode === 'match'}
    <p class="hint">
      Judge the <strong>middle</strong> tone against its neighbours until it no longer stands out. If the
      neighbours differ from each other, aim for in between.
    </p>
    <div class="slots" aria-hidden="true">
      {#each matchSlots(sides) as slot (slot)}
        <span class="slot" class:slot-active={playing && activeSlot === slot}>
          {slot === 0 ? 'Below' : slot === 1 ? 'Middle' : 'Above'}
          <small>{formatHz(slotFreqHz(band.freqHz, band.q, slot))}</small>
        </span>
      {/each}
    </div>
    <div class="answers">
      <button type="button" class="answer" onclick={() => answer(-1)}>
        <strong>Middle too loud</strong><span>key ↓</span>
      </button>
      <button type="button" class="answer" onclick={() => answer(1)}>
        <strong>Middle too quiet</strong><span>key ↑</span>
      </button>
    </div>
    <p class="meta">Next step: {match.stepDb} dB. It gets finer each time you change direction.</p>
    {#if atBoostLimit}
      <p class="warn" role="status">
        At the {CORRECTION_MAX_BOOST_DB} dB boost limit. A deep dip often cannot be filled; leaving some of it is
        fine.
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
    <p class="hint">
      A short sweep across the area, alternating with and without this correction. With it, the area should
      sound more even.
    </p>
    <p class="check-state" role="status">
      {#if !playing}
        Stopped
      {:else if checkCorrected}
        With correction
      {:else}
        Without correction
      {/if}
    </p>
  {/if}

  <div class="row">
    <span class="label">Centre</span>
    <button type="button" class="small" onclick={() => moveCentre(-1)}>← lower</button>
    <button type="button" class="small" onclick={() => moveCentre(1)}>higher →</button>
  </div>
  <div class="row">
    <span class="label">Width</span>
    <button type="button" class="small" onclick={() => changeWidth(1 / 1.25)}>wider</button>
    <button type="button" class="small" onclick={() => changeWidth(1.25)}>narrower</button>
  </div>

  <div class="row finish">
    <button type="button" class="primary" onclick={done}>Sounds even — accept (Enter)</button>
    <button type="button" class="small" onclick={undo}>Undo changes</button>
    <button
      type="button"
      class="small danger"
      onclick={() => {
        stop()
        onRemove()
      }}
    >
      Remove
    </button>
  </div>
</div>

<style>
  .finder {
    margin-bottom: 0.75rem;
    padding: 0.85rem 1rem;
    border: 1px solid var(--accent-border);
    border-radius: 8px;
  }

  h3 {
    margin: 0;
    font-size: 1rem;
    color: var(--text-h);
  }

  .readout {
    margin: 0.15rem 0 0.75rem;
    font-family: var(--mono);
    font-size: 0.95rem;
    color: var(--text-h);
  }

  .hint {
    margin: 0 0 0.75rem;
    font-size: 0.88rem;
    line-height: 1.45;
  }

  .meta,
  .warn {
    margin: 0 0 0.75rem;
    font-size: 0.8rem;
  }

  .warn {
    color: var(--text-h);
    font-weight: 600;
  }

  .row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem;
    margin-bottom: 0.6rem;
  }

  .label {
    min-width: 3.5rem;
    font-size: 0.88rem;
    font-weight: 500;
    color: var(--text-h);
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

  button.primary,
  .chip-active {
    background: var(--accent-bg);
    border-color: var(--accent-border);
  }

  button.small {
    padding: 0.25rem 0.6rem;
    font-size: 0.85rem;
  }

  button.chip {
    font-size: 0.85rem;
    padding: 0.35rem 0.75rem;
    border-radius: 999px;
  }

  button.danger {
    border-color: #dc2626;
    color: #dc2626;
  }

  .slots {
    display: flex;
    gap: 0.5rem;
    margin-bottom: 0.6rem;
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

  .answers {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 0.75rem;
    margin-bottom: 0.4rem;
  }

  .answer {
    display: flex;
    flex-direction: column;
    align-items: center;
    padding: 0.9rem 0.5rem;
    touch-action: manipulation;
  }

  .answer span {
    font-size: 0.75rem;
    color: var(--text);
  }

  .check-state {
    margin: 0 0 0.75rem;
    font-size: 1.05rem;
    font-weight: 600;
    color: var(--text-h);
  }

  .finish {
    margin: 0.85rem 0 0;
  }
</style>
