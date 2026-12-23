import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'

const appState = vi.hoisted(() => ({
  value: {
    cfg: { baseURL: 'http://localhost:8080', token: 'tok' },
    user: { id: 'usr_1', name: '小明' },
    isGuest: false,
    onAuthed: () => {},
  },
}))
vi.mock('../hooks/useAppState', () => ({ useAppState: () => appState.value }))
vi.mock('./LoginForm', () => ({
  LoginCard: ({ title, subtitle, children }: { title?: string; subtitle?: unknown; children?: unknown }) => (
    <div>
      <h1>{title}</h1>
      <div>{subtitle as never}</div>
      {children as never}
    </div>
  ),
  LoginForm: () => <div>登入表單</div>,
}))
const apiMock = vi.hoisted(() => ({
  getOAuthRequest: vi.fn(),
  approveOAuthRequest: vi.fn(),
  denyOAuthRequest: vi.fn(),
}))
vi.mock('../api', async (orig) => ({ ...(await orig<typeof import('../api')>()), ...apiMock }))

import { OAuthConsentPage } from './OAuthConsentPage'

describe('OAuthConsentPage', () => {
  const originalLocation = window.location
  beforeEach(() => {
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { search: '?request=req_1', href: 'http://localhost/oauth/consent?request=req_1' },
    })
    apiMock.getOAuthRequest.mockResolvedValue({ clientName: 'Claude', redirectHost: 'claude.ai', scopes: ['mcp:blog', 'offline_access'] })
    appState.value.isGuest = false
  })
  afterEach(() => {
    Object.defineProperty(window, 'location', { configurable: true, value: originalLocation })
    vi.clearAllMocks()
  })

  it('顯示用戶端名稱、導回網站與權限說明,允許後導到回呼網址', async () => {
    apiMock.approveOAuthRequest.mockResolvedValue({ redirectUrl: 'https://claude.ai/api/mcp/auth_callback?code=c&state=s' })
    render(<OAuthConsentPage />)
    expect(await screen.findByText('claude.ai')).toBeTruthy()
    expect(screen.getByText('Claude')).toBeTruthy()
    expect(screen.getByTestId('oauth-scopes').textContent).toContain('部落格文章草稿')

    fireEvent.click(screen.getByText('允許'))
    await waitFor(() => expect(window.location.href).toBe('https://claude.ai/api/mcp/auth_callback?code=c&state=s'))
    expect(apiMock.approveOAuthRequest).toHaveBeenCalledWith(expect.anything(), 'req_1')
  })

  it('拒絕時導回帶 access_denied 的網址', async () => {
    apiMock.denyOAuthRequest.mockResolvedValue({ redirectUrl: 'https://claude.ai/cb?error=access_denied' })
    render(<OAuthConsentPage />)
    fireEvent.click(await screen.findByText('拒絕'))
    await waitFor(() => expect(window.location.href).toBe('https://claude.ai/cb?error=access_denied'))
  })

  it('未登入時先顯示登入表單', async () => {
    appState.value.isGuest = true
    render(<OAuthConsentPage />)
    expect(await screen.findByText('登入表單')).toBeTruthy()
    expect(screen.queryByText('允許')).toBeNull()
  })
})
