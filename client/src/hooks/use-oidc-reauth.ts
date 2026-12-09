import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { apiFetch } from '@/lib/api'
import type { AuthStatus } from '@/components/auth-gate'

// #786: the desktop build has no user-set password (its machine user's
// password is random and never shown), so the re-verification dialogs would
// lock desktop users out. The desktop server skips re-auth
// (FREEAPI_DESKTOP) for local requests, so here we just hide the password
// field. Only the Electron preload sets this flag, so a browser reaching the
// same desktop server over LAN still gets the field — and the server still
// demands the password from it.
export const isDesktopApp = typeof window !== 'undefined'
  && (window as Window & { __FREEAPI_DESKTOP__?: boolean }).__FREEAPI_DESKTOP__ === true

/** Step-up re-auth state shared by the key copy/export dialogs: a live
 *  session is not enough to turn a stored credential back into plaintext,
 *  so passwordless OIDC accounts must re-authenticate via the provider
 *  first. Both dialogs mount only while open, so `openedAtMs` starts at
 *  open and the freshness window is measured from there. */
export function useOidcReauth() {
  const { data: authStatus } = useQuery<AuthStatus>({
    queryKey: ['auth-status'],
    queryFn: () => apiFetch('/api/auth/status'),
    staleTime: 30_000,
  })
  const [needsOidcReauth, setNeedsOidcReauth] = useState(false)
  const [openedAtMs] = useState(() => Date.now())

  const isOidcPasswordless = !isDesktopApp
    && authStatus?.authSource === 'oidc'
    && authStatus?.hasLocalPassword === false
  const hasFreshOidcReauth = isOidcPasswordless
    && !needsOidcReauth
    && authStatus?.reauthenticatedUntilMs != null
    && authStatus.reauthenticatedUntilMs > openedAtMs
  const providerName = authStatus?.oidc?.providerName || 'SSO'

  return {
    authStatus,
    isDesktopApp,
    isOidcPasswordless,
    hasFreshOidcReauth,
    needsOidcReauth,
    setNeedsOidcReauth,
    providerName,
  }
}

/** Kick off provider re-authentication. On success the browser navigates to
 *  the provider and back, so busy deliberately stays set; on failure the
 *  error surfaces inline and busy clears. The busy setter is a parameter
 *  because the two dialogs name theirs differently (setBusy vs
 *  setExporting). */
export async function startOidcReauth(
  setBusy: (busy: boolean) => void,
  setError: (error: string | null) => void,
): Promise<void> {
  setBusy(true)
  setError(null)
  try {
    const { authorizeUrl } = await apiFetch<{ authorizeUrl: string }>('/api/auth/oidc/reauth/start', {
      method: 'POST',
      body: JSON.stringify({ returnPath: window.location.pathname }),
    })
    window.location.assign(authorizeUrl)
  } catch (err) {
    setError((err as Error).message)
    setBusy(false)
  }
}
