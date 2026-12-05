<script lang="ts">
  /** Log-frequency close-up of one spot. Drag to move whatever the current step edits. */
  let {
    loHz,
    hiHz,
    centerHz,
    halfWidthOct = null,
    playheadHz = null,
    onDrag,
    onDragEnd,
  }: {
    loHz: number
    hiHz: number
    centerHz: number
    /** Shade this far to each side of the centre. */
    halfWidthOct?: number | null
    playheadHz?: number | null
    /** Absent when the strip is only for looking at. */
    onDrag?: (hz: number) => void
    onDragEnd?: () => void
  } = $props()

  let dragging = false

  const percent = (hz: number) =>
    Math.min(100, Math.max(0, (Math.log(hz / loHz) / Math.log(hiHz / loHz)) * 100))

  const edges = $derived(
    halfWidthOct === null
      ? null
      : {
          left: percent(centerHz * Math.pow(2, -halfWidthOct)),
          right: percent(centerHz * Math.pow(2, halfWidthOct)),
        },
  )

  function formatHz(hz: number): string {
    return hz >= 1000 ? `${(hz / 1000).toFixed(2)} kHz` : `${Math.round(hz)} Hz`
  }

  function report(e: PointerEvent) {
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
    const t = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width))
    onDrag?.(loHz * Math.pow(hiHz / loHz, t))
  }

  function end() {
    if (!dragging) return
    dragging = false
    onDragEnd?.()
  }
</script>

<!-- Pointer shortcut only; arrow keys and the step's buttons do the same. -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  class="strip"
  class:draggable={!!onDrag}
  onpointerdown={(e) => {
    if (!onDrag || e.button !== 0) return
    e.preventDefault()
    dragging = true
    e.currentTarget.setPointerCapture(e.pointerId)
    report(e)
  }}
  onpointermove={(e) => dragging && report(e)}
  onpointerup={end}
  onpointercancel={end}
>
  {#if edges}
    <div class="band" style:left="{edges.left}%" style:width="{edges.right - edges.left}%"></div>
  {/if}
  <div class="center" style:left="{percent(centerHz)}%"></div>
  {#if playheadHz !== null}
    <div class="playhead" style:left="{percent(playheadHz)}%"></div>
  {/if}
</div>
<div class="scale">
  <span>{formatHz(loHz)}</span>
  <strong>{formatHz(centerHz)}</strong>
  <span>{formatHz(hiHz)}</span>
</div>

<style>
  .strip {
    position: relative;
    height: 4rem;
    overflow: hidden;
    background: var(--code-bg);
    border: 1px solid var(--border);
    border-radius: 6px;
    user-select: none;
    -webkit-user-select: none;
  }

  .draggable {
    cursor: ew-resize;
    touch-action: none;
  }

  .band,
  .center,
  .playhead {
    position: absolute;
    top: 0;
    bottom: 0;
    pointer-events: none;
  }

  .band {
    background: var(--accent-bg);
    border-left: 2px solid var(--accent);
    border-right: 2px solid var(--accent);
    box-sizing: border-box;
  }

  .center {
    width: 3px;
    margin-left: -1.5px;
    background: var(--accent);
  }

  .playhead {
    width: 2px;
    margin-left: -1px;
    background: var(--text-h);
  }

  .scale {
    display: flex;
    justify-content: space-between;
    margin: 0.2rem 0 0.6rem;
    font-family: var(--mono);
    font-size: 0.78rem;
  }

  .scale strong {
    color: var(--text-h);
  }
</style>
