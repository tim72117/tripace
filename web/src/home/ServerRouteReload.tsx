// ServerRouteReload——應該由後端處理、卻被前端接到的網址(例如 /oauth/authorize)。
//
// 會發生這種事,是因為曾造訪過舊版網站的瀏覽器還留著 PWA service worker(2026-10 已移除,見 main.tsx),
// 它的 navigateFallback 會把任何換頁請求都回成快取的 index.html,於是 Claude 開的授權網址落到 SPA,
// 使用者只看到首頁、授權流程卡住。main.tsx 啟動時會卸載殘留的 service worker;這裡等卸載完成後
// 重新載入同一個網址,這次就會真的送到後端。
//
// 只重試一次(用 sessionStorage 記住):如果重新載入後還是落到這裡(例如本機 vite 開發伺服器沒有轉接
// 這個路徑),就顯示說明,不無限重新整理。
import { useEffect, useRef, useState } from 'react'
import { LoginCard } from './LoginForm'

const RETRY_KEY = 'server-route-reload'

export async function unregisterServiceWorkers(): Promise<void> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return
  try {
    const regs = await navigator.serviceWorker.getRegistrations()
    await Promise.all(regs.map((r) => r.unregister().catch(() => false)))
  } catch {
    // best-effort:卸載失敗就照樣重試一次。
  }
}

export function ServerRouteReload({ reload = () => window.location.reload() }: { reload?: () => void }) {
  const [gaveUp, setGaveUp] = useState(false)
  // StrictMode 開發模式會把 effect 跑兩次:只讓第一次生效,否則第二次會誤判成「已重試過」。
  const started = useRef(false)

  useEffect(() => {
    if (started.current) return
    started.current = true
    const here = window.location.pathname + window.location.search
    if (sessionStorage.getItem(RETRY_KEY) === here) {
      sessionStorage.removeItem(RETRY_KEY)
      setGaveUp(true)
      return
    }
    sessionStorage.setItem(RETRY_KEY, here)
    void unregisterServiceWorkers().then(reload)
  }, [reload])

  if (gaveUp) {
    return (
      <LoginCard title="無法開啟這個頁面">
        <p>這個網址需要由伺服器處理,但瀏覽器沒有送到伺服器。請關閉這個分頁,回到原本的應用程式重新連線。</p>
      </LoginCard>
    )
  }
  return <LoginCard>載入中…</LoginCard>
}
