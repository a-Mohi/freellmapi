import { useCallback } from 'react'

// ── Dual-range slider (two thumbs: min and max) ────────────────────────────
//
// A dependency-free min/max slider built from two overlaid native <input
// type="range"> elements. Native ranges give keyboard support, touch and
// screen-reader roles for free; the CSS makes each track transparent and draws
// a single visible track + the selected span, with the two thumbs on top.
//
// Used by the Models page context filter: drag either end to set the window.
// Values are indices into `stops`; the caller maps them to real numbers.

export interface DualRangeSliderProps {
  stops: readonly number[]
  /** Lower thumb index (inclusive). */
  lowIndex: number
  /** Upper thumb index (inclusive). */
  highIndex: number
  onChange: (low: number, high: number) => void
  /** Human label for a stop, for the thumbs' aria-valuetext. */
  formatValue: (stop: number) => string
  ariaLabel?: string
}

export function DualRangeSlider({ stops, lowIndex, highIndex, onChange, formatValue, ariaLabel }: DualRangeSliderProps) {
  const max = stops.length - 1
  const low = Math.min(lowIndex, highIndex)
  const high = Math.max(lowIndex, highIndex)
  const lowPct = max === 0 ? 0 : (low / max) * 100
  const highPct = max === 0 ? 100 : (high / max) * 100

  const setLow = useCallback((v: number) => {
    // Do not let the lower thumb cross the upper one.
    onChange(Math.min(v, high), high)
  }, [high, onChange])
  const setHigh = useCallback((v: number) => {
    onChange(low, Math.max(v, low))
  }, [low, onChange])

  const stop = (idx: number) => stops[Math.max(0, Math.min(max, idx))] ?? 0

  return (
    <div className="relative flex h-6 w-40 items-center">
      {/* Track */}
      <div className="pointer-events-none absolute inset-x-0 top-1/2 h-1 -translate-y-1/2 rounded-[4px] bg-muted" />
      {/* Selected span */}
      <div
        className="pointer-events-none absolute top-1/2 h-1 -translate-y-1/2 rounded-[4px] bg-foreground"
        style={{ left: `${lowPct}%`, right: `${100 - highPct}%` }}
      />
      {/* Lower thumb */}
      <input
        type="range"
        min={0}
        max={max}
        step={1}
        value={low}
        onChange={e => setLow(Number(e.target.value))}
        aria-label={`${ariaLabel ?? 'Range'} minimum`}
        aria-valuetext={formatValue(stop(low))}
        className="dual-range pointer-events-none absolute inset-x-0 top-1/2 h-1 w-full -translate-y-1/2 appearance-none bg-transparent [&::-webkit-slider-thumb]:pointer-events-auto [&::-webkit-slider-thumb]:h-3.5 [&::-webkit-slider-thumb]:w-3.5 [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:rounded-[4px] [&::-webkit-slider-thumb]:border [&::-webkit-slider-thumb]:border-foreground [&::-webkit-slider-thumb]:bg-background [&::-webkit-slider-thumb]:shadow [&::-moz-range-thumb]:pointer-events-auto [&::-moz-range-thumb]:h-3.5 [&::-moz-range-thumb]:w-3.5 [&::-moz-range-thumb]:rounded-[4px] [&::-moz-range-thumb]:border [&::-moz-range-thumb]:border-foreground [&::-moz-range-thumb]:bg-background"
      />
      {/* Upper thumb */}
      <input
        type="range"
        min={0}
        max={max}
        step={1}
        value={high}
        onChange={e => setHigh(Number(e.target.value))}
        aria-label={`${ariaLabel ?? 'Range'} maximum`}
        aria-valuetext={formatValue(stop(high))}
        className="dual-range pointer-events-none absolute inset-x-0 top-1/2 h-1 w-full -translate-y-1/2 appearance-none bg-transparent [&::-webkit-slider-thumb]:pointer-events-auto [&::-webkit-slider-thumb]:h-3.5 [&::-webkit-slider-thumb]:w-3.5 [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:rounded-[4px] [&::-webkit-slider-thumb]:border [&::-webkit-slider-thumb]:border-foreground [&::-webkit-slider-thumb]:bg-background [&::-webkit-slider-thumb]:shadow [&::-moz-range-thumb]:pointer-events-auto [&::-moz-range-thumb]:h-3.5 [&::-moz-range-thumb]:w-3.5 [&::-moz-range-thumb]:rounded-[4px] [&::-moz-range-thumb]:border [&::-moz-range-thumb]:border-foreground [&::-moz-range-thumb]:bg-background"
      />
    </div>
  )
}
