import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import { ServerRouteReload } from './ServerRouteReload'

vi.mock('./LoginForm', () => ({
  LoginCard: ({ title, children }: { title?: string; children?: React.ReactNode }) => (
    <div>
      {title && <h1>{title}</h1>}
      {children}
    </div>
  ),
}))

describe('ServerRouteReload', () => {
  beforeEach(() => {
    sessionStorage.clear()
    window.history.replaceState(null, '', '/oauth/authorize?client_id=x')
  })

  it('第一次落到這裡:卸載殘留的 service worker 後重新載入', async () => {
    const unregister = vi.fn().mockResolvedValue(true)
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: { getRegistrations: vi.fn().mockResolvedValue([{ unregister }]) },
    })
    const reload = vi.fn()
    render(<ServerRouteReload reload={reload} />)
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1))
    expect(unregister).toHaveBeenCalled()
  })

  it('重新載入後還是落到這裡:顯示說明,不再重新載入', () => {
    sessionStorage.setItem('server-route-reload', '/oauth/authorize?client_id=x')
    const reload = vi.fn()
    render(<ServerRouteReload reload={reload} />)
    expect(screen.getByText('無法開啟這個頁面')).toBeInTheDocument()
    expect(reload).not.toHaveBeenCalled()
  })
})
