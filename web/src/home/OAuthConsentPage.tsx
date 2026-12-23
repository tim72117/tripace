import { useEffect, useState } from 'react'
import * as api from '../api'
import { ApiError } from '../api'
import { ErrorBanner, errMsg } from '../AppCommon'
import { useAppState } from '../hooks/useAppState'
import { Button } from '../components/Button'
import { LoginForm, LoginCard } from './LoginForm'

type Status = 'checking' | 'ready' | 'working' | 'redirecting' | 'error'

// 各 scope 顯示給使用者看的說明。
const SCOPE_LABELS: Record<string, string> = {
  'mcp:blog': '讀取與編輯你的部落格文章草稿、查看與標註你上傳的照片',
  offline_access: '在你不在線上時保持連線(不需要每次重新授權)',
}

// OAuthConsentPage 是遠端 MCP(例如 Claude 的自訂連接器)授權時的核准頁,網址
// /oauth/consent?request=<id>(後端 /oauth/authorize 驗證完請求後導過來,見
// server/internal/api/oauth.go)。網址只帶 opaque 的 request id;回呼網址與授權碼
// 都在後端,核准後由後端回傳已帶好授權碼的回呼網址,這頁只負責導過去。
//
// 一定要顯示 redirectHost(授權碼會送去哪個網站):用戶端名稱是對方註冊時自己填的,
// 可以假冒成「Claude」,網站網址才是使用者判斷該不該允許的依據。
export function OAuthConsentPage() {
  const { cfg, user, isGuest, onAuthed } = useAppState()
  const [status, setStatus] = useState<Status>('checking')
  const [info, setInfo] = useState<api.OAuthRequestInfo | null>(null)
  const [error, setError] = useState<string | null>(null)

  const id = new URLSearchParams(window.location.search).get('request') ?? ''

  useEffect(() => {
    if (!id) {
      setStatus('error')
      setError('這個授權連結缺少必要的參數。')
      return
    }
    api
      .getOAuthRequest(cfg, id)
      .then((r) => {
        setInfo(r)
        setStatus('ready')
      })
      .catch((err) => {
        setStatus('error')
        setError(
          err instanceof ApiError && err.call.status === 404
            ? '這個授權連結已過期或已處理過,請回到原本的應用程式重新連線。'
            : errMsg(err),
        )
      })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id])

  async function decide(approve: boolean) {
    setStatus('working')
    setError(null)
    try {
      const { redirectUrl } = approve ? await api.approveOAuthRequest(cfg, id) : await api.denyOAuthRequest(cfg, id)
      setStatus('redirecting')
      window.location.href = redirectUrl
    } catch (err) {
      setStatus('ready')
      setError(errMsg(err))
    }
  }

  if (status === 'checking') return <LoginCard>載入中…</LoginCard>

  if (status === 'error' || !info) {
    return (
      <LoginCard title="無法完成授權">
        <ErrorBanner msg={error} />
      </LoginCard>
    )
  }

  if (status === 'redirecting') {
    return <LoginCard title="正在返回應用程式…" subtitle={`正在導回 ${info.redirectHost}。`} />
  }

  const who = (
    <>
      <strong>{info.clientName}</strong>(會導回 <strong>{info.redirectHost}</strong>)
    </>
  )

  if (isGuest) {
    return (
      <LoginCard title="連結 Tripace" subtitle={<>{who} 想要存取你的 Tripace 帳號。請先登入。</>}>
        <ErrorBanner msg={error} />
        <LoginForm baseURL={cfg.baseURL} onAuthed={onAuthed} pill />
      </LoginCard>
    )
  }

  return (
    <LoginCard title="授權連結" subtitle={<>{who} 想要以 <strong>{user.name}</strong> 的身分存取:</>}>
      <ErrorBanner msg={error} />
      <ul data-testid="oauth-scopes">
        {info.scopes.map((sc) => (
          <li key={sc}>{SCOPE_LABELS[sc] ?? sc}</li>
        ))}
      </ul>
      <p>不會取得你的行程、帳號設定,也不能發布或刪除文章。如果你不認得 {info.redirectHost},請按拒絕。</p>
      <Button variant="primary" disabled={status === 'working'} onClick={() => decide(true)}>
        {status === 'working' ? '處理中…' : '允許'}
      </Button>
      <Button variant="secondary" disabled={status === 'working'} onClick={() => decide(false)}>
        拒絕
      </Button>
    </LoginCard>
  )
}
