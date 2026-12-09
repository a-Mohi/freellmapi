// @vitest-environment jsdom
// LiveBudgetPanel: the old flat stacked-bar + smartest-first legend, driven
// by live rate windows instead of monthly tokens. AMD points sit in the
// reported-balances row; chain-disabled models dim at the end.
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { I18nProvider } from '@/i18n'
import { LiveBudgetPanel } from './live-budget-panel'
import type { LiveBudgetData, LiveBudgetModel, LiveBudgetProvider } from '@/lib/routing'

let root: Root
let container: HTMLDivElement

beforeAll(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  // jsdom has no ResizeObserver; the legend collapse measurement needs a stub.
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver
})
beforeEach(() => {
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

describe('LiveBudgetPanel', () => {
  it('shows AMD daily points in the reported row, with the endpoint models in the flat legend', () => {
    render({
      generatedAtMs: Date.now(),
      totals: { monthlyBudget: 0, monthlyUsed: 0, monthlyRemaining: 0 },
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
    expect(container.textContent).toContain('developer.amd.com.cn')
    expect(container.textContent).toContain('$0.57')
    expect(container.textContent).toContain('$1.00')
    expect(container.textContent).toContain('daily points')
    expect(container.textContent).toContain('DeepSeek-V4-Flash')
    expect(container.textContent).toContain('19/20') // RPM window in the legend line
  })

  it('sizes the bar by remaining headroom and labels the tightest window', () => {
    render({
      generatedAtMs: Date.now(),
      totals: { monthlyBudget: 6_000_000, monthlyUsed: 900, monthlyRemaining: 5_999_100 },
      providers: [provider({
        monthly: { budget: 6_000_000, used: 900, remaining: 5_999_100 },
        models: [
          model({
            modelDbId: 1, displayName: 'GPT-OSS 120B (Groq)', monthly: { budget: 6_000_000, used: 900, remaining: 5_999_100 },
            windows: { rpm: win(3, 30), rph: win(5, null), rpd: win(5, 1000), tpm: win(450, 8000), tpd: win(0, null) },
          }),
          model({
            modelDbId: 2, displayName: 'Nearly Out', intelligenceRank: 2,
            windows: { ...noWindows(), rpm: win(29, 30) },
          }),
        ],
      })],
    })
    expect(container.textContent).toContain('GPT-OSS 120B (Groq)')
    expect(container.textContent).toContain('3/30') // RPM chip
    expect(container.textContent).toContain('450/8.0K') // TPM chip
    expect(container.textContent).toContain('97% of RPM on Nearly Out') // tightest header
    expect(container.textContent).not.toContain('6.0M') // monthly figures are gone
    const bar = container.querySelector('.h-3') as HTMLElement
    const widths = Array.from(bar.children).map(el => parseFloat((el as HTMLElement).style.width))
    expect(widths).toHaveLength(2)
    // GPT-OSS has far more headroom fraction left, so its segment dominates.
    expect(widths[0]!).toBeGreaterThan(widths[1]! * 5)
    expect(widths.reduce((a, b) => a + b, 0)).toBeCloseTo(100, 5)
  })

  it('dims chain-disabled models and sorts them after enabled ones', () => {
    render({
      generatedAtMs: Date.now(),
      totals: { monthlyBudget: 0, monthlyUsed: 0, monthlyRemaining: 0 },
      providers: [provider({
        models: [
          model({ modelDbId: 2, displayName: 'Off Model', enabled: false, intelligenceRank: 1 }),
          model({ modelDbId: 1, displayName: 'On Model', intelligenceRank: 9 }),
        ],
      })],
    })
    const text = container.textContent!
    expect(text.indexOf('On Model')).toBeLessThan(text.indexOf('Off Model'))
    const row = [...container.querySelectorAll('div')].find(d => d.textContent?.startsWith('Off Model') && d.className.includes('opacity-45'))
    expect(row).toBeTruthy()
  })

  it('counts models with no rate limits in the footnote', () => {
    render({
      generatedAtMs: Date.now(),
      totals: { monthlyBudget: 0, monthlyUsed: 0, monthlyRemaining: 0 },
      providers: [provider({
        models: [model({ displayName: 'Windowless' })],
      })],
    })
    expect(container.textContent).toContain('+1 with no rate limits')
  })
})
