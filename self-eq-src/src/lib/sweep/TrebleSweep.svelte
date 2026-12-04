<script lang="ts">
  import { onDestroy, onMount, tick } from 'svelte'
  import type { PreviewAudioEngine, ToneStatus } from '../audio/previewEngine'
  import { sideDistanceOct } from '../eq/amount'
  import AmountFinder from './AmountFinder.svelte'
  import {
    CORRECTION_MAX_BOOST_DB,
    MAX_CORRECTIONS,
    newBandId,
    type CanonicalEq,
    type EqBand,
  } from '../eq/canonicalEq'
  import {
    correctionFromPress,
    freqAtPosition,
    MARK_MAX_Q,
    MARK_MIN_Q,
    positionOfFreq,
    SWEEP_HEADROOM_DB,
    SWEEP_MAX_HZ,
    SWEEP_MIN_HZ,
    SWEEP_SPEED_PRESETS,
    sweepSeconds,
    TONE_MAX_LEVEL_DB,
    TONE_MIN_LEVEL_DB,
    type CorrectionKind,
    type PressPoint,
  } from '../eq/sweep'
  import type { SweepSettings } from './settings'

  let {
    engine,
    eq,
    setEq,
    settings = $bindable(),
    ensureAudio,
    onToneStart,
    onMuteInPreview,
    reducedMotion = false,
    cursorHz = $bindable(null),
    markStartHz = $bindable(null),
  }: {
    engine: PreviewAudioEngine
    eq: CanonicalEq
    setEq: (next: CanonicalEq) => void
    settings: SweepSettings
    ensureAudio: () => Promise<boolean>
    /** Lets the app silence other test signals first. */
    onToneStart: () => void
    /** Hear the chain without one band (or restore it with null). */
    onMuteInPreview: (bandId: string | null) => void
    reducedMotion?: boolean
    cursorHz?: number | null
    markStartHz?: number | null
  } = $props()

  let mode = $state<ToneStatus['mode']>('off')
  /** The correction open in the amount finder, and whether to sweep on afterwards. */
  let tuning = $state<{ id: string; resume: boolean } | null>(null)
  let message = $state<string | null>(null)
  let mark = $state<{ kind: CorrectionKind; press: PressPoint; atMs: number } | null>(null)

  const tuningBand = $derived(eq.corrections.find((b) => b.id === tuning?.id) ?? null)
  const corrections = $derived([...eq.corrections].sort((a, b) => a.freqHz - b.freqHz))
  const position = $derived(positionOfFreq(settings.posHz, settings.startHz, settings.endHz))
  const totalSec = $derived(Math.round(sweepSeconds(settings.startHz, settings.endHz, settings.secPerOct)))

  function formatHz(hz: number): string {
    return hz >= 1000 ? `${(hz / 1000).toFixed(2)} kHz` : `${Math.round(hz)} Hz`
  }

  function clamp(n: number, lo: number, hi: number): number {
    return Math.min(hi, Math.max(lo, n))
  }

  function readStatus(): ToneStatus {
    const status = engine.getToneStatus()
    mode = status.mode
    settings.posHz = clamp(status.hz, settings.startHz, settings.endHz)
    cursorHz = status.hz
    return status
  }

  $effect(() => {
    if (mode === 'off' || tuningBand) return
    if (reducedMotion) {
      const id = setInterval(readStatus, 250)
      return () => clearInterval(id)
    }
    let raf = requestAnimationFrame(function loop() {
      readStatus()
      raf = requestAnimationFrame(loop)
    })
    return () => cancelAnimationFrame(raf)
  })

  async function prepare(): Promise<boolean> {
    if (!(await ensureAudio())) return false
    onToneStart()
    engine.setToneLevelDb(settings.levelDb)
    message = null
    return true
  }

  async function play() {
    if (!(await prepare())) return
    let from = settings.posHz
    if (from >= settings.endHz * 0.999) from = settings.startHz
    engine.startSweep(from, settings.endHz, settings.secPerOct)
    readStatus()
  }

  function pause() {
    mark = null
    markStartHz = null
    readStatus()
    engine.stopTone()
    mode = 'off'
  }

  function togglePlay() {
    if (mode === 'sweep') pause()
    else void play()
  }

  function restart() {
    pause()
    settings.posHz = settings.startHz
    cursorHz = null
  }

  /** Move the tone by hand (slider, graph drag or arrow keys). */
  export async function scrubTo(hz: number) {
    const target = clamp(hz, settings.startHz, settings.endHz)
    // Moving by hand leaves the amount finder, keeping its changes.
    if (tuning) {
      tuning = null
      await tick()
    }
    const wasSweeping = engine.getToneStatus().mode === 'sweep'
    settings.posHz = target
    if (!(await prepare())) return
    if (wasSweeping) engine.startSweep(target, settings.endHz, settings.secPerOct)
    else engine.holdTone(target)
    readStatus()
  }

  function openFinder(id: string, resume: boolean) {
    pause()
    if (eq.disabledChainIds.includes(id)) setEnabled(id, true)
    tuning = { id, resume }
  }

  async function closeFinder(band: EqBand) {
    const resume = tuning?.resume
    tuning = null
    // Let the finder stop its own sound before the sweep starts again.
    await tick()
    mode = 'off'
    cursorHz = null
    if (!resume) return
    // Pick up just below the corrected spot, which also lets you hear the result in context.
    settings.posHz = clamp(
      band.freqHz * Math.pow(2, -sideDistanceOct(band.q)),
      settings.startHz,
      settings.endHz,
    )
    await play()
  }

  async function removeTuned(id: string) {
    const resume = tuning?.resume
    tuning = null
    await tick()
    mode = 'off'
    cursorHz = null
    remove(id)
    if (resume) await play()
  }

  function pressPoint(status: ToneStatus): PressPoint {
    return { hz: status.hz, moving: status.mode === 'sweep' }
  }

  function startMark(kind: CorrectionKind) {
    if (mark) return
    if (tuningBand) return
    const status = engine.getToneStatus()
    if (status.mode === 'off') {
      message = 'Play the sweep or drag the tone first, then mark.'
      return
    }
    if (eq.corrections.length >= MAX_CORRECTIONS) {
      message = `Maximum ${MAX_CORRECTIONS} corrections. Remove one to add another.`
      return
    }
    message = null
    mark = { kind, press: pressPoint(status), atMs: performance.now() }
    markStartHz = status.hz
  }

  function finishMark(kind: CorrectionKind) {
    if (!mark || mark.kind !== kind) return
    const status = engine.getToneStatus()
    const result = correctionFromPress(
      kind,
      mark.press,
      // A sweep that ran out while the button was held still ends at a moving position.
      { hz: status.hz, moving: status.mode !== 'hold' && mark.press.moving },
      (performance.now() - mark.atMs) / 1000,
      settings.secPerOct,
    )
    const wasMoving = mark.press.moving
    mark = null
    markStartHz = null
    const band: EqBand = { id: `sw-${newBandId()}`, type: 'peaking', ...result }
    const resume = status.mode === 'sweep' || wasMoving
    setEq({ ...eq, corrections: [...eq.corrections, band] })
    if (settings.findAmountAfterMark) {
      message = null
      openFinder(band.id, resume)
      return
    }
    message = `${kind === 'peak' ? 'Cut' : 'Boost'} added at ${formatHz(band.freqHz)}. Adjust it below if needed.`
  }

  function cancelMark() {
    mark = null
    markStartHz = null
  }

  function update(id: string, patch: Partial<EqBand>) {
    setEq({ ...eq, corrections: eq.corrections.map((b) => (b.id === id ? { ...b, ...patch } : b)) })
  }

  function remove(id: string) {
    setEq({
      ...eq,
      corrections: eq.corrections.filter((b) => b.id !== id),
      disabledChainIds: eq.disabledChainIds.filter((x) => x !== id),
    })
  }

  function setEnabled(id: string, on: boolean) {
    const off = new Set(eq.disabledChainIds)
    if (on) off.delete(id)
    else off.add(id)
    setEq({ ...eq, disabledChainIds: [...off] })
  }

  function onLevelInput(e: Event) {
    settings.levelDb = Number((e.currentTarget as HTMLInputElement).value)
    engine.setToneLevelDb(settings.levelDb)
  }

  function onRangeChange(which: 'startHz' | 'endHz', e: Event) {
    const input = e.currentTarget as HTMLInputElement
    const raw = Number(input.value) || settings[which]
    pause()
    // Keep at least one octave between the two ends.
    if (which === 'startHz') settings.startHz = Math.round(clamp(raw, SWEEP_MIN_HZ, settings.endHz / 2))
    else settings.endHz = Math.round(clamp(raw, settings.startHz * 2, SWEEP_MAX_HZ))
    input.value = String(settings[which])
    settings.posHz = clamp(settings.posHz, settings.startHz, settings.endHz)
  }

  function onSpeedPick(secPerOct: number) {
    const wasSweeping = mode === 'sweep'
    if (wasSweeping) pause()
    settings.secPerOct = secPerOct
    if (wasSweeping) void play()
  }

  function markKindForKey(e: KeyboardEvent): CorrectionKind | null {
    const key = e.key.toLowerCase()
    return key === 'p' ? 'peak' : key === 'd' ? 'dip' : null
  }

  function onKeyDown(e: KeyboardEvent) {
    // The amount finder has its own keys while it is open.
    if (tuningBand) return
    if (e.ctrlKey || e.metaKey || e.altKey) return
    const el = e.target as HTMLElement
    const input = el instanceof HTMLInputElement ? el : null
    if (el.tagName === 'SELECT' || el.tagName === 'TEXTAREA') return
    if (input && input.type !== 'range' && input.type !== 'checkbox') return

    const kind = markKindForKey(e)
    if (kind) {
      e.preventDefault()
      if (!e.repeat) startMark(kind)
    } else if (e.key === 'Escape') {
      cancelMark()
    } else if (e.key === ' ' && input?.type !== 'checkbox' && el.tagName !== 'BUTTON') {
      e.preventDefault()
      if (!e.repeat) togglePlay()
    } else if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && !input) {
      e.preventDefault()
      const octaves = (e.shiftKey ? 1 / 12 : 1 / 48) * (e.key === 'ArrowLeft' ? -1 : 1)
      void scrubTo(settings.posHz * Math.pow(2, octaves))
    }
  }

  function onKeyUp(e: KeyboardEvent) {
    const kind = markKindForKey(e)
    if (kind) finishMark(kind)
  }

  function onPointerDown(kind: CorrectionKind, e: PointerEvent) {
    if (e.button !== 0) return
    // Keep focus off the button, so that Space still plays / pauses afterwards.
    e.preventDefault()
    ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
    startMark(kind)
  }

  /** Enter / Space on a focused mark button (no pointer, `detail` 0) acts as a tap. */
  function onMarkClick(kind: CorrectionKind, e: MouseEvent) {
    if (e.detail !== 0) return
    startMark(kind)
    finishMark(kind)
  }

  onMount(() => {
    const onHidden = () => {
      if (document.hidden) pause()
    }
    document.addEventListener('visibilitychange', onHidden)
    return () => document.removeEventListener('visibilitychange', onHidden)
  })

  onDestroy(() => {
    engine.stopTone()
    cursorHz = null
    markStartHz = null
  })
</script>

<svelte:window onkeydown={onKeyDown} onkeyup={onKeyUp} onblur={cancelMark} />

<section class="panel" aria-labelledby="sweep-heading">
  <h2 id="sweep-heading">Treble by Ear</h2>
  <p class="hint">
    Start quiet. Listen for tones that jump out (<strong>peak</strong>) or nearly vanish
    (<strong>dip</strong>). Fix only the big ones, not every small ripple. <strong>Hold</strong> the button
    from where it starts to where it ends, or <strong>tap</strong> it at the worst spot.
  </p>

  <div class="control">
    <label for="tone-level">Tone level</label>
    <input
      id="tone-level"
      type="range"
      min={TONE_MIN_LEVEL_DB}
      max={TONE_MAX_LEVEL_DB}
      step="1"
      value={settings.levelDb}
      oninput={onLevelInput}
    />
    <span class="value">{settings.levelDb} dB</span>
  </div>

  <div class="row" role="group" aria-label="Sweep speed">
    <span class="row-label">Seconds per octave</span>
    {#each SWEEP_SPEED_PRESETS as s (s)}
      <button type="button" class="chip" class:chip-active={settings.secPerOct === s} onclick={() => onSpeedPick(s)}>
        {s}
      </button>
    {/each}
    <span class="meta">≈ {totalSec} s in total</span>
  </div>

  <div class="row">
    <label class="range-end">
      From (Hz)
      <input type="number" step="100" value={settings.startHz} onchange={(e) => onRangeChange('startHz', e)} />
    </label>
    <label class="range-end">
      To (Hz)
      <input type="number" step="500" value={settings.endHz} onchange={(e) => onRangeChange('endHz', e)} />
    </label>
  </div>

  <div class="control">
    <label for="sweep-pos">Position (drag here or on the graph)</label>
    <input
      id="sweep-pos"
      type="range"
      min="0"
      max="1"
      step="0.001"
      value={position}
      oninput={(e) =>
        void scrubTo(freqAtPosition(Number(e.currentTarget.value), settings.startHz, settings.endHz))}
    />
    <span class="value">{formatHz(settings.posHz)}</span>
  </div>

  {#if tuningBand}
    {#key tuningBand.id}
      <AmountFinder
        {engine}
        {eq}
        band={tuningBand}
        {prepare}
        onChange={(patch) => update(tuningBand.id, patch)}
        onDone={() => void closeFinder(tuningBand)}
        onRemove={() => void removeTuned(tuningBand.id)}
        onMuteInPreview={(muted) => onMuteInPreview(muted ? tuningBand.id : null)}
        onCursor={(hz) => (cursorHz = hz)}
      />
    {/key}
  {:else}
  <div class="row">
    <button type="button" class="primary" onclick={togglePlay}>
      {mode === 'sweep' ? 'Pause' : 'Play sweep'}
    </button>
    {#if mode === 'hold'}
      <button type="button" onclick={pause}>Stop tone</button>
    {/if}
    <button type="button" class="small" onclick={restart}>Back to start</button>
  </div>

  <div class="mark-row">
    {#each ['peak', 'dip'] as const as kind (kind)}
      <button
        type="button"
        class="mark-button"
        class:mark-active={mark?.kind === kind}
        onpointerdown={(e) => onPointerDown(kind, e)}
        onpointerup={() => finishMark(kind)}
        onpointercancel={cancelMark}
        onclick={(e) => onMarkClick(kind, e)}
        oncontextmenu={(e) => e.preventDefault()}
      >
        <strong>{kind === 'peak' ? 'Peak' : 'Dip'}</strong>
        <span>key {kind === 'peak' ? 'P' : 'D'}</span>
      </button>
    {/each}
  </div>
  <p class="meta">Space plays or pauses · ← → move the tone (Shift for bigger steps) · Esc cancels a mark</p>
  <label class="check">
    <input type="checkbox" bind:checked={settings.findAmountAfterMark} />
    Pause after each mark to find the right amount
  </label>
  {/if}

  {#if message}
    <p class="message" role="status">{message}</p>
  {/if}

  <label class="check">
    <input type="checkbox" checked={eq.eqBypass} onchange={() => setEq({ ...eq, eqBypass: !eq.eqBypass })} />
    Bypass SelfEQ to compare (same level)
  </label>
  <p class="meta">
    Listening level is held at {Math.min(eq.preampDb, SWEEP_HEADROOM_DB).toFixed(1)} dB in this step, so a new
    boost does not change the volume. The export uses its own preamp.
  </p>

  {#if corrections.length > 0}
    <h3>Corrections ({corrections.length}/{MAX_CORRECTIONS})</h3>
    <ul class="list">
      {#each corrections as band (band.id)}
        {@const on = !eq.disabledChainIds.includes(band.id)}
        <li class="card" class:card-off={!on}>
          <div class="row card-head">
            <label class="check">
              <input type="checkbox" checked={on} onchange={(e) => setEnabled(band.id, e.currentTarget.checked)} />
              <strong>{band.gainDb > 0 ? 'Dip' : 'Peak'} · {formatHz(band.freqHz)}</strong>
            </label>
            <button type="button" class="small" onclick={() => openFinder(band.id, false)}>Find amount</button>
            <button type="button" class="small danger" onclick={() => remove(band.id)}>Remove</button>
          </div>
          <label class="slider">
            <span>Gain</span>
            <input
              type="range"
              min={Math.min(-12, band.gainDb)}
              max={CORRECTION_MAX_BOOST_DB}
              step="0.5"
              value={band.gainDb}
              oninput={(e) => update(band.id, { gainDb: Number(e.currentTarget.value) })}
            />
            <span class="value">{band.gainDb > 0 ? '+' : ''}{band.gainDb.toFixed(1)} dB</span>
          </label>
          <label class="slider">
            <span>Q</span>
            <input
              type="range"
              min={Math.min(MARK_MIN_Q, band.q)}
              max={Math.max(MARK_MAX_Q, band.q)}
              step="0.1"
              value={band.q}
              oninput={(e) => update(band.id, { q: Number(e.currentTarget.value) })}
            />
            <span class="value">{band.q.toFixed(1)}</span>
          </label>
          <div class="slider">
            <span>Freq</span>
            <div class="row nudge">
              <button
                type="button"
                class="small"
                aria-label="Move lower"
                onclick={() => update(band.id, { freqHz: Math.max(SWEEP_MIN_HZ, band.freqHz / Math.pow(2, 1 / 48)) })}
              >
                − lower
              </button>
              <button
                type="button"
                class="small"
                aria-label="Move higher"
                onclick={() => update(band.id, { freqHz: Math.min(SWEEP_MAX_HZ, band.freqHz * Math.pow(2, 1 / 48)) })}
              >
                + higher
              </button>
            </div>
          </div>
        </li>
      {/each}
    </ul>
  {/if}
</section>

<style>
  .panel {
    padding: 1.25rem 1.25rem 1.5rem;
    border: 1px solid var(--border);
    border-radius: 8px;
  }

  h2 {
    margin: 0 0 0.5rem;
    font-size: 1.15rem;
  }

  h3 {
    margin: 1rem 0 0.5rem;
    font-size: 1rem;
    color: var(--text-h);
  }

  .hint {
    margin: 0 0 1rem;
    font-size: 0.9rem;
    line-height: 1.45;
  }

  .meta {
    margin: 0 0 0.75rem;
    font-size: 0.8rem;
    line-height: 1.45;
  }

  .row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem;
    margin-bottom: 0.75rem;
  }

  .row .meta {
    margin: 0;
  }

  .row-label,
  .control label,
  .range-end,
  .check,
  .slider {
    font-size: 0.88rem;
    font-weight: 500;
    color: var(--text-h);
  }

  .control {
    display: grid;
    grid-template-columns: 1fr auto;
    gap: 0.35rem 0.75rem;
    align-items: center;
    margin-bottom: 0.75rem;
  }

  .control label {
    grid-column: 1 / -1;
  }

  .control input {
    width: 100%;
  }

  .value {
    font-family: var(--mono);
    font-size: 0.85rem;
    font-weight: 400;
    color: var(--text);
    min-width: 4.5rem;
    text-align: right;
  }

  .range-end input {
    width: 6rem;
    margin-left: 0.35rem;
    font: inherit;
    padding: 0.25rem 0.4rem;
    border-radius: 6px;
    border: 1px solid var(--border);
    background: var(--bg);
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
    padding: 0.25rem 0.5rem;
    font-size: 0.85rem;
  }

  button.chip {
    font-size: 0.85rem;
    padding: 0.35rem 0.65rem;
    border-radius: 999px;
  }

  button.danger {
    border-color: #dc2626;
    color: #dc2626;
  }

  .mark-row {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 0.75rem;
    margin-bottom: 0.5rem;
  }

  .mark-button {
    display: flex;
    flex-direction: column;
    align-items: center;
    padding: 1rem;
    font-size: 1.1rem;
    touch-action: none;
    user-select: none;
    -webkit-user-select: none;
    -webkit-touch-callout: none;
  }

  .mark-button span {
    font-size: 0.75rem;
    color: var(--text);
  }

  .mark-active {
    background: var(--accent-bg);
    border-color: var(--accent);
    box-shadow: 0 0 0 2px var(--accent-border);
  }

  .message {
    margin: 0 0 0.75rem;
    font-size: 0.9rem;
    color: var(--text-h);
  }

  .check {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    margin-bottom: 0.35rem;
    cursor: pointer;
  }

  .list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
  }

  .card {
    padding: 0.65rem 0.85rem;
    border: 1px solid var(--border);
    border-radius: 8px;
  }

  .card-off {
    opacity: 0.55;
  }

  .card-head {
    margin-bottom: 0.5rem;
  }

  .card-head .check {
    flex: 1;
    margin: 0;
  }

  .slider {
    display: grid;
    grid-template-columns: 2.5rem 1fr auto;
    gap: 0.5rem;
    align-items: center;
    margin-top: 0.35rem;
  }

  .slider input {
    width: 100%;
  }

  .nudge {
    margin: 0;
  }
</style>
