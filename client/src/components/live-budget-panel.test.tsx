// @vitest-environment jsdom
// LiveBudgetPanel overhaul: provider-grouped sections, most-pressured first,
// one clean row per model with aligned window bars, reported balances in the
// provider header, no-window models folded into a footnote.
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { I18nProvider } from '@/i18n'
import { LiveBudgetPanel } from './live-budget-panel'
import { platformColor, type LiveBudgetData, type LiveBudgetModel, type LiveBudgetProvider } from '@/lib/routing'

let root: Root
let container: HTMLDivElement

beforeAll(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver
})
beforeEach(() => {
  // Collapse persistence reads localStorage; start each test with no memory.
  try { localStorage.clear() } catch { /* ignore */ }
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

function win(used: number, limit: number | null) { return { used, limit } }
const noWindows = () => ({ rpm: win(0, null), rph: win(0, null), rpd: win(0, null), tpm: win(0, null), tpd: win(0, null) })

function model(partial: Partial<LiveBudgetModel>): LiveBudgetModel {
  return {
    modelDbId: 1, displayName: 'm', platform: 'groq', modelId: 'm', intelligenceRank: 1,
    enabled: true, monthly: { budget: 0, used: 0, remaining: 0 }, windows: noWindows(),
    ...partial,
  }
}

function provider(partial: Partial<LiveBudgetProvider>): LiveBudgetProvider {
  return {
    providerKey: 'groq', platform: 'groq', label: 'groq', endpointScope: null,
    monthly: { budget: 0, used: 0, remaining: 0 }, reported: [], models: [],
    ...partial,
  }
}

function render(data: LiveBudgetData) {
  act(() => root.render(<I18nProvider><LiveBudgetPanel data={data} /></I18nProvider>))
}

/** Unmount and mount a fresh tree, as a page navigation/reload would. */
function remount(data: LiveBudgetData) {
  act(() => root.unmount())
  container.remove()
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  render(data)
}

function bodyToggle(): HTMLButtonElement {
  return container.querySelector('[data-testid="live-budget-body-toggle"]') as HTMLButtonElement
}

const emptyTotals = { monthlyBudget: 0, monthlyUsed: 0, monthlyRemaining: 0 }

describe('LiveBudgetPanel', () => {
  it('colours custom endpoints by brand (AMD reds, NVIDIA green)', () => {
    expect(platformColor('custom:https://developer.amd.com.cn/radeon/api/v1')).toBe('#ed1c24')
    expect(platformColor('custom:https://api.tokenlab.amd.com/v1')).toBe('#b91c1c')
    expect(platformColor('custom:https://integrate.api.nvidia.com/v1')).toBe('#76b900')
    expect(platformColor('custom:https://proxy.gonkabroker.com/v1')).toBe('#0d9488')
    // Unknown hosts still hash; built-ins keep their curated colours.
    expect(platformColor('custom:https://relay.example/v1')).toMatch(/^hsl\(/)
    expect(platformColor('nvidia')).toBe('#76b900')
    expect(platformColor('radeon')).toBe('#ed1c24')
  })

  it('shows AMD daily points in the provider header, model rows inside its section', () => {
    render({
      generatedAtMs: Date.now(),
      totals: emptyTotals,
      providers: [provider({
        providerKey: 'custom:https://developer.amd.com.cn/radeon/api/v1',
        platform: 'custom',
        label: 'developer.amd.com.cn',
        endpointScope: 'https://developer.amd.com.cn/radeon/api/v1',
        reported: [{
          metric: 'credits', limit: 1, remaining: 0.57,
          resetAt: new Date(Date.now() + 4 * 3600_000).toISOString(),
          source: 'quota_api', observedAt: new Date().toISOString(),
          notes: 'AMD Radeon daily points budget (USD)',
        }],
        models: [model({
          displayName: 'DeepSeek-V4-Flash', platform: 'custom', modelId: 'DeepSeek-V4-Flash',
          windows: { ...noWindows(), rpm: win(19, 20) },
        })],
      })],
    })
    const text = container.textContent!
    expect(text).toContain('developer.amd.com.cn')
    expect(text).toContain('$0.57')
    expect(text).toContain('$1.00')
    expect(text).toContain('/ $1.00 points left')
    expect(text).toContain('DeepSeek-V4-Flash')
    expect(text).toContain('19/20')
  })

  it('orders providers by pressure and models by tightest window', () => {
    render({
      generatedAtMs: Date.now(),
      totals: emptyTotals,
      providers: [
        provider({
          providerKey: 'kilo', platform: 'kilo', label: 'kilo',
          models: [model({ modelDbId: 3, displayName: 'Calm Model', platform: 'kilo', windows: { ...noWindows(), rpm: win(1, 100) } })],
        }),
        provider({
          models: [
            model({ modelDbId: 1, displayName: 'GPT-OSS 120B (Groq)', windows: { rpm: win(3, 30), rph: win(5, null), rpd: win(5, 1000), tpm: win(450, 8000), tpd: win(0, null) } }),
            model({ modelDbId: 2, displayName: 'Nearly Out', intelligenceRank: 2, windows: { ...noWindows(), rpm: win(29, 30) } }),
          ],
        }),
      ],
    })
    const text = container.textContent!
    // Groq (97% pressure) section before Kilo (1%).
    expect(text.indexOf('Groq')).toBeLessThan(text.indexOf('Kilo'))
    // Within Groq, the tightest model leads.
    expect(text.indexOf('Nearly Out')).toBeLessThan(text.indexOf('GPT-OSS 120B (Groq)'))
    expect(text).toContain('3/30')
    expect(text).toContain('450/8.0K')
  })

  it('collapses a provider with no pressure and no reported balance until clicked', () => {
    render({
      generatedAtMs: Date.now(),
      totals: emptyTotals,
      providers: [provider({
        providerKey: 'kilo', platform: 'kilo', label: 'kilo',
        models: [model({ displayName: 'Idle Model', platform: 'kilo', windows: { ...noWindows(), rpm: win(0, 20) } })],
      })],
    })
    const header = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('Kilo'))!
    expect(header.getAttribute('aria-expanded')).toBe('false')
    act(() => header.click())
    expect(header.getAttribute('aria-expanded')).toBe('true')
    expect(container.textContent).toContain('Idle Model')
  })

  it('collapses the whole body below the heading and bar, and remembers it across remounts', () => {
    const data: LiveBudgetData = {
      generatedAtMs: Date.now(),
      totals: emptyTotals,
      providers: [provider({
        models: [model({ displayName: 'Visible Model', windows: { ...noWindows(), rpm: win(3, 30) } })],
      })],
    }
    render(data)
    expect(container.textContent).toContain('Visible Model')
    expect(bodyToggle().getAttribute('aria-expanded')).toBe('true')

    act(() => bodyToggle().click())
    // Heading and stacked bar stay; hint and provider sections go.
    expect(container.textContent).toContain('Live rate limits')
    expect([...container.querySelectorAll('div[title]')].some(d => (d as HTMLElement).title.includes('Visible Model'))).toBe(true)
    expect(bodyToggle().getAttribute('aria-expanded')).toBe('false')
    expect(localStorage.getItem('freellmapi.liveBudget.bodyCollapsed')).toBe('1')

    // A remount (page navigation/reload) reopens exactly as left: collapsed.
    remount(data)
    expect(container.textContent).toContain('Live rate limits')
    expect(bodyToggle().getAttribute('aria-expanded')).toBe('false')

    // Expanding again is remembered too.
    act(() => bodyToggle().click())
    expect(container.textContent).toContain('Visible Model')
    remount(data)
    expect(container.textContent).toContain('Visible Model')
    expect(localStorage.getItem('freellmapi.liveBudget.bodyCollapsed')).toBe('0')
  })

  it('remembers a pressured provider collapsed across remounts, overriding the default', () => {
    const data: LiveBudgetData = {
      generatedAtMs: Date.now(),
      totals: emptyTotals,
      providers: [provider({
        models: [model({ displayName: 'Hot Model', windows: { ...noWindows(), rpm: win(29, 30) } })],
      })],
    }
    render(data)
    // Pressure defaults the section open...
    expect(container.textContent).toContain('Hot Model')
    const header = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('Groq'))!
    act(() => header.click())
    expect(header.getAttribute('aria-expanded')).toBe('false')
    expect(JSON.parse(localStorage.getItem('freellmapi.liveBudget.providerOpen')!)).toEqual({ groq: false })

    // ...but after a remount the remembered choice still wins.
    remount(data)
    const headerAfter = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('Groq'))!
    expect(headerAfter.getAttribute('aria-expanded')).toBe('false')
  })

  it('remembers an idle provider expanded across remounts, overriding the default', () => {
    const data: LiveBudgetData = {
      generatedAtMs: Date.now(),
      totals: emptyTotals,
      providers: [provider({
        providerKey: 'kilo', platform: 'kilo', label: 'kilo',
        models: [model({ displayName: 'Idle Model', platform: 'kilo', windows: { ...noWindows(), rpm: win(0, 20) } })],
      })],
    }
    render(data)
    // No pressure and no reported balance: collapsed by default.
    const header = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('Kilo'))!
    expect(header.getAttribute('aria-expanded')).toBe('false')
    act(() => header.click())
    expect(container.textContent).toContain('Idle Model')
    expect(JSON.parse(localStorage.getItem('freellmapi.liveBudget.providerOpen')!)).toEqual({ kilo: true })

    remount(data)
    expect(container.textContent).toContain('Idle Model')
  })

  it('folds models without published windows into a footnote instead of rows', () => {
    render({
      generatedAtMs: Date.now(),
      totals: emptyTotals,
      providers: [provider({
        models: [
          model({ modelDbId: 1, displayName: 'Windowed', windows: { ...noWindows(), rpm: win(1, 30) } }),
          model({ modelDbId: 2, displayName: 'Windowless', intelligenceRank: 2 }),
        ],
      })],
    })
    const text = container.textContent!
    expect(text).toContain('Windowed')
    expect(text).not.toContain('Windowless')
    expect(text).toContain('+1 with no rate limits')
  })

  it('dims chain-disabled models below enabled ones', () => {
    render({
      generatedAtMs: Date.now(),
      totals: emptyTotals,
      providers: [provider({
        models: [
          model({ modelDbId: 2, displayName: 'Off Model', enabled: false, intelligenceRank: 1 }),
          model({ modelDbId: 1, displayName: 'On Model', intelligenceRank: 9, windows: { ...noWindows(), rpm: win(1, 30) } }),
        ],
      })],
    })
    const text = container.textContent!
    expect(text.indexOf('On Model')).toBeLessThan(text.indexOf('Off Model'))
    const row = [...container.querySelectorAll('div')].find(d => d.textContent?.startsWith('Off Model') && d.className.includes('opacity-45'))
    expect(row).toBeTruthy()
  })

  it('keeps the header free of sparklines and tightest-window labels', () => {
    render({
      generatedAtMs: 1000,
      totals: emptyTotals,
      providers: [provider({
        models: [model({ displayName: 'Climber', windows: { ...noWindows(), rpd: win(16, 33) } })],
      })],
    })
    expect(container.querySelector('[data-testid="sparkline"]')).toBeNull()
    expect(container.textContent).not.toContain('of RPD on')
  })

  it('sizes the stacked bar by remaining headroom in the tightest window', () => {
    render({
      generatedAtMs: Date.now(),
      totals: emptyTotals,
      providers: [provider({
        models: [
          model({ modelDbId: 1, displayName: 'Idle Model', windows: { ...noWindows(), rpm: win(0, 30) } }),
          model({ modelDbId: 2, displayName: 'Hot Model', windows: { ...noWindows(), rpm: win(27, 30) } }),
        ],
      })],
    })
    const seg = (name: string) =>
      parseFloat(([...container.querySelectorAll('div[title]')].find(d => (d as HTMLElement).title.includes(name)) as HTMLElement).style.width)
    const idle = seg('Idle Model')
    const hot = seg('Hot Model')
    // Absolute scale (fixed maximum = one full share per model): headroom
    // 1.0 -> 50% of the track, 0.1 -> 5%. The bar visibly contracts as
    // models deplete instead of always summing to a full 100%.
    expect(idle).toBeCloseTo(50, 5)
    expect(hot).toBeCloseTo(5, 5)
    expect(idle + hot).toBeCloseTo(55, 5)
  })

  it('shows a paused model as depleted in the bar and labelled in its row', () => {
    const until = new Date(Date.now() + 30 * 60_000).toISOString()
    render({
      generatedAtMs: Date.now(),
      totals: emptyTotals,
      providers: [provider({
        models: [
          model({ modelDbId: 1, displayName: 'Live Model', windows: { ...noWindows(), rpm: win(0, 30) } }),
          model({ modelDbId: 2, displayName: 'Paused Model', intelligenceRank: 2, pausedUntil: until, windows: { ...noWindows(), rpm: win(0, 30) } }),
        ],
      })],
    })
    const seg = [...container.querySelectorAll('div[title]')].find(d => (d as HTMLElement).title.includes('Paused Model')) as HTMLElement
    expect(seg).toBeTruthy()
    expect(parseFloat(seg.style.width)).toBe(0)
    expect(container.textContent).toContain('Paused until')
  })

  it('shows shared-pool usage in the provider header', () => {
    render({
      generatedAtMs: Date.now(),
      totals: emptyTotals,
      providers: [provider({
        providerKey: 'kilo', platform: 'kilo', label: 'kilo',
        poolUsage: { used: 137, limit: 200, window: 'hour', exhausted: false },
        models: [model({ displayName: 'Kilo Model', platform: 'kilo', windows: { ...noWindows(), rpm: win(1, 30) } })],
      })],
    })
    expect(container.textContent).toContain('137/200')
    expect(container.textContent).toContain('this hour')
  })

  it('orders available providers first, then exhausted, then unknown limits', () => {
    render({
      generatedAtMs: Date.now(),
      totals: emptyTotals,
      providers: [
        provider({
          providerKey: 'unknownprov', platform: 'unknownprov', label: 'unknownprov',
          models: [model({ modelDbId: 3, displayName: 'Mystery Model', platform: 'unknownprov' })],
        }),
        provider({
          providerKey: 'openrouter', platform: 'openrouter', label: 'openrouter',
          poolUsage: { used: 50, limit: 50, window: 'day', exhausted: true },
          models: [model({ modelDbId: 2, displayName: 'Drained Model', platform: 'openrouter', windows: { ...noWindows(), rpd: win(40, 50) } })],
        }),
        provider({
          models: [model({ modelDbId: 1, displayName: 'Calm Model', windows: { ...noWindows(), rpm: win(1, 30) } })],
        }),
      ],
    })
    const text = container.textContent!
    const iAvail = text.indexOf('Groq')
    const iExhausted = text.indexOf('OpenRouter')
    const iUnknown = text.indexOf('unknownprov')
    expect(iAvail).toBeGreaterThanOrEqual(0)
    expect(iAvail).toBeLessThan(iExhausted)
    expect(iExhausted).toBeLessThan(iUnknown)
  })

  it('hides zero-info reported chips ("0 left" with no limit)', () => {
    render({
      generatedAtMs: Date.now(),
      totals: emptyTotals,
      providers: [provider({
        reported: [{
          metric: 'requests', limit: null, remaining: 0, resetAt: null,
          source: 'probe', observedAt: null, notes: 'no quota headers exposed',
        }],
        models: [model({ displayName: 'Some Model', windows: { ...noWindows(), rpm: win(1, 30) } })],
      })],
    })
    expect(container.textContent).not.toContain('0 left')
  })
})
