// API client。
// 每次呼叫都產生一筆 ApiCall 交易紀錄(含原始 request/response、狀態碼、耗時),
// 無論成功或失敗都會記錄,供 debug panel 顯示,方便排查問題。

import type { Entry } from './types'
import type { Trip } from './trip/types'
import type { AuthResponse, TripRole, Me, Member } from './user/types'
import type { TripEntry } from './clienttools/tripEntryTools'
import { getGuestId } from './guestId'

// 後端統一錯誤格式:{ "error": { "code", "message" } }——純 API 層錯誤
// 格式,不是業務型別,不放 types.ts(理由同該檔案開頭的說明)。
export interface APIErrorBody {
  error: {
    code: string
    message: string
  }
}

// 一筆 API 交易的完整紀錄,debug panel 與 console log 都靠它。
export interface ApiCall {
  id: number
  method: string
  url: string
  requestBody: unknown | null
  status: number | null // null 表示連線層級就失敗(CORS、server 沒開、網路)
  ok: boolean
  durationMs: number
  responseBody: unknown | null
  responseText: string // 原始回應字串(JSON 解析失敗時也看得到)
  error: string | null // 連線/解析層級的錯誤訊息
  startedAt: string // ISO8601(由前端產生,純顯示用)
}

// 當後端回非 2xx 時拋出,夾帶該次交易紀錄。
export class ApiError extends Error {
  call: ApiCall
  constructor(message: string, call: ApiCall) {
    super(message)
    this.name = 'ApiError'
    this.call = call
  }
}

export interface ClientConfig {
  baseURL: string // 例:http://localhost:8080
  token: string | null // Bearer token,可空(走訪客)
}

// createListenerSet:module-level 的 subscribe/emit 樣板——onApiCall/
// onUnauthorized/onWsEvent 三處原本各自重複同一套「Set<fn> + subscribe
// 回傳 unsubscribe + emit 迴圈呼叫」寫法,抽出來後三處共用同一份實作,
// 之後要幫訂閱行為加上錯誤隔離、one-time 訂閱等邏輯只需要改這一處。
function createListenerSet<Fn extends (...args: never[]) => void>() {
  const listeners = new Set<Fn>()
  return {
    subscribe(fn: Fn): () => void {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    emit(...args: Parameters<Fn>) {
      for (const fn of listeners) fn(...args)
    },
  }
}

// 每筆 ApiCall 遞增 id;訂閱者(App)收到每次交易以累積 log。
let callSeq = 0
type Listener = (call: ApiCall) => void
const apiCallListeners = createListenerSet<Listener>()

export function onApiCall(fn: Listener): () => void {
  return apiCallListeners.subscribe(fn)
}

function emit(call: ApiCall) {
  apiCallListeners.emit(call)
}

// onUnauthorized:2026-09 加入——任何一次 request() 收到 401 時通知訂閱者
// (useAppState.ts 的 onLogout),讓登入 token 過期/失效時能自動清空登入態
// 並導回登入畫面,而不是讓使用者留在一個持續收到 401、畫面卻悄悄查詢失敗
// 的頁面上,直到自己發現不對勁才手動登出。跟上面的 onApiCall 是同一種
// module-level listener 模式,刻意分開兩個訂閱清單而非讓 App 自己在
// onApiCall 的 callback 裡判斷 status===401——onApiCall 的訂閱者(debug
// panel)只是被動記錄用途,不該混雜「觸發登出」這種有副作用的判斷邏輯;
// 這裡改成 api.ts 自己在唯一一處丟出 401 ApiError 的地方主動通知,語意
// 更直接。呼叫端(useAppState)會在收到通知時呼叫既有的 onLogout(),不是
// 這裡自己清 localStorage——api.ts 不需要知道登入態實際存在哪裡。
type UnauthorizedListener = () => void
const unauthorizedListeners = createListenerSet<UnauthorizedListener>()

export function onUnauthorized(fn: UnauthorizedListener): () => void {
  return unauthorizedListeners.subscribe(fn)
}

function emitUnauthorized() {
  unauthorizedListeners.emit()
}

// 一筆後端主動推送的 WebSocket 事件紀錄(entries_updated/ask_user/task_created/
// recommended_places 等,見 server/internal/api/ws.go 的各個 Notify* 方法)。
// 跟 ApiCall 分開記錄:WS 是伺服器主動推播,沒有 method/status/duration 這類
// request/response 概念,只有事件名稱 + payload + 收到的時間點。
export interface WsEvent {
  id: number
  event: string
  tripID: string | null
  payload: unknown
  receivedAt: string // ISO8601
}

let wsEventSeq = 0
type WsListener = (evt: WsEvent) => void
const wsListeners = createListenerSet<WsListener>()

export function onWsEvent(fn: WsListener): () => void {
  return wsListeners.subscribe(fn)
}

// emitWsEvent 供旅程 WebSocket 的 onmessage 呼叫(原 ChatScreen,已移除),把每則收到的原始訊息記一筆,
// 供 DebugPanel 顯示「後端主動發出的介面更新事件」。
export function emitWsEvent(raw: Record<string, unknown>) {
  const evt: WsEvent = {
    id: ++wsEventSeq,
    event: typeof raw.event === 'string' ? raw.event : '(unknown)',
    tripID: typeof raw.tripID === 'string' ? raw.tripID : null,
    payload: raw,
    receivedAt: nowISO(),
  }
  wsListeners.emit(evt)
}

// 因為 scripts 環境不允許 Date.now(),但這是瀏覽器執行的 app(非 workflow script),
// performance.now() 與 new Date() 都可用,用來計時與標時間。
function nowISO(): string {
  return new Date().toISOString()
}

async function request<T>(
  cfg: ClientConfig,
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const url = cfg.baseURL.replace(/\/+$/, '') + path
  const headers: Record<string, string> = {}
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  if (cfg.token) {
    headers['Authorization'] = `Bearer ${cfg.token}`
  } else {
    // X-Guest-Id——沒有登入 token 時一律帶上(見 guestId.ts 的完整背景
    // 說明),讓後端能把這次請求歸到一個穩定、跟其他訪客不衝突的獨立
    // 身分,而不是所有訪客共用同一個固定的 guestUser.ID。只在這一處統一
    // 附加,呼叫端(各支 postXxx 函式)不需要各自記得處理。後端目前只有
    // POST /internal/plan-ai/chat 會讀取這個 header(見 handlePlanAiChat
    // 的完整說明);其餘仍要求登入的端點不受影響,帶著這個 header 也不會
    // 被那些端點採用,userFor 的訪客分支只有在明確需要訪客身分的少數
    // 端點才會改讀它。
    headers['X-Guest-Id'] = getGuestId()
  }

  const startedAt = nowISO()
  const t0 = performance.now()

  const call: ApiCall = {
    id: ++callSeq,
    method,
    url,
    requestBody: body ?? null,
    status: null,
    ok: false,
    durationMs: 0,
    responseBody: null,
    responseText: '',
    error: null,
    startedAt,
  }

  let res: Response
  try {
    res = await fetch(url, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
  } catch (e) {
    // 連線層級失敗:server 沒開、CORS、網路。這是測後端最常見的第一道錯。
    call.durationMs = Math.round(performance.now() - t0)
    call.error =
      e instanceof Error ? e.message : '連線失敗(server 未啟動或 CORS?)'
    emit(call)
    throw new ApiError(call.error, call)
  }

  call.status = res.status
  call.ok = res.ok
  call.durationMs = Math.round(performance.now() - t0)
  call.responseText = await res.text()

  // 嘗試解析 JSON;失敗也保留原始文字,方便除錯。
  if (call.responseText) {
    try {
      call.responseBody = JSON.parse(call.responseText)
    } catch {
      call.responseBody = null
    }
  }

  emit(call)

  if (!res.ok) {
    const errBody = call.responseBody as APIErrorBody | null
    const msg =
      errBody?.error?.message ?? `HTTP ${res.status}`
    // 只在「這次請求本來就帶著登入 token」時才視為「登入過期」而觸發
    // 全域登出——cfg.token 為 null 的訪客請求收到 401(例如
    // /v1/auth/apple 帳密錯誤、/v1/cli-auth/* 核准碼錯誤)本來就是預期
    // 中的業務錯誤,不代表任何人的登入態失效,不該觸發登出。
    if (res.status === 401 && cfg.token) {
      emitUnauthorized()
    }
    throw new ApiError(msg, call)
  }

  return call.responseBody as T
}

// ---- 對齊 server 路由的各端點。命名與 BackendService.swift 一致,方便對照。 ----

export function health(cfg: ClientConfig) {
  return request<{ status: string }>(cfg, 'GET', '/health')
}

export function me(cfg: ClientConfig) {
  return request<Me>(cfg, 'GET', '/v1/me')
}

export function signInWithApple(
  cfg: ClientConfig,
  identityToken: string,
  fullName?: string,
) {
  return request<AuthResponse>(cfg, 'POST', '/v1/auth/apple', {
    identityToken,
    fullName: fullName ?? '',
  })
}

// Google 登入(GSI 模式):idToken 是 Google Identity Services 官方
// renderButton 成功回呼拿到的 credential 字串(一個 Google 簽發的 ID
// Token/JWT)。後端驗證簽章/audience/issuer/過期時間後,回傳格式與其他
// 登入方式一致的 { token, user, profile }。
export function signInWithGoogle(cfg: ClientConfig, idToken: string) {
  return request<AuthResponse>(cfg, 'POST', '/v1/auth/google', { idToken })
}

// 帳密登入:回傳 { token, user }。
export function login(cfg: ClientConfig, email: string, password: string) {
  return request<AuthResponse>(cfg, 'POST', '/v1/auth/login', { email, password })
}

// 註冊(註冊即登入):回傳 { token, user }。
export function register(
  cfg: ClientConfig,
  email: string,
  password: string,
  name: string,
) {
  return request<AuthResponse>(cfg, 'POST', '/v1/auth/register', {
    email,
    password,
    name,
  })
}

// ---- CLI 瀏覽器登入(`tripace-cli login --web`)。start/exchange 由 CLI 自己
// 呼叫(見 server/cmd/cli/login.go),不經過這個前端 client;這裡只有網頁端
// 核准畫面(CliAuthPage.tsx)要用到的兩個端點。----

// 取得 id 對應的 CLI 顯示名稱,供核准頁面顯示「XXX 想要登入」。不需登入
// (id 本身就是這個查詢唯一需要的憑證),但沿用 request() 一律會在 cfg.token
// 存在時帶上 Authorization header,對這個端點無影響(server 端不檢查)。
export function getCliAuthName(cfg: ClientConfig, id: string) {
  return request<{ name: string }>(
    cfg,
    'GET',
    `/v1/cli-auth/${encodeURIComponent(id)}`,
  )
}

// 核准 id 對應的登入請求——呼叫端須已登入(cfg.token 有效),否則 401。
// 成功後回傳 CLI 本地伺服器的 redirectUri,呼叫端據此把瀏覽器導過去、帶上
// ?code={id},讓 CLI 換到剛核發的 token(見 CliAuthPage.tsx 的 approve())。
export function approveCliAuth(cfg: ClientConfig, id: string) {
  return request<{ redirectUri: string }>(
    cfg,
    'POST',
    `/v1/cli-auth/${encodeURIComponent(id)}/approve`,
  )
}

// ---- 遠端 MCP 的 OAuth 核准(見後端 internal/api/oauth.go 與 home/OAuthConsentPage.tsx)----
// 核准頁網址 /oauth/consent?request=<id>。getOAuthRequest 不需登入;approve 必須已登入。
// approve/deny 回傳要導向的回呼網址(已帶好授權碼或 access_denied 與 state)。
export interface OAuthRequestInfo {
  clientName: string
  redirectHost: string
  scopes: string[]
}

export function getOAuthRequest(cfg: ClientConfig, id: string) {
  return request<OAuthRequestInfo>(cfg, 'GET', `/v1/oauth/requests/${encodeURIComponent(id)}`)
}

export function approveOAuthRequest(cfg: ClientConfig, id: string) {
  return request<{ redirectUrl: string }>(cfg, 'POST', `/v1/oauth/requests/${encodeURIComponent(id)}/approve`)
}

export function denyOAuthRequest(cfg: ClientConfig, id: string) {
  return request<{ redirectUrl: string }>(cfg, 'POST', `/v1/oauth/requests/${encodeURIComponent(id)}/deny`)
}

// ---- CLI device code 登入(`tripace-cli login --device`,OAuth 2.0 Device
// Authorization Grant / RFC 8628)。跟上面 loopback 回呼流程的差異見
// server/internal/store/cliauth.go 開頭的說明——這裡對應的是 /device
// 核准頁面(DeviceAuthPage.tsx)要用到的兩個端點,查詢鍵是使用者手動輸入的
// userCode,不是 CLI 自己持有的長 deviceCode。----

// 取得 userCode 對應的 CLI 顯示名稱,供核准頁面顯示「XXX 想要登入」。用法
// 同 getCliAuthName,差別只在查詢鍵。
export function getDeviceAuthName(cfg: ClientConfig, userCode: string) {
  return request<{ name: string }>(
    cfg,
    'GET',
    `/v1/cli-auth/device/${encodeURIComponent(userCode)}`,
  )
}

// 核准 userCode 對應的登入請求——呼叫端須已登入,否則 401。沒有 redirectUri
// 可回傳(device code 流程沒有瀏覽器導回這回事,CLI 自己輪詢 exchange 拿
// token,見 DeviceAuthPage.tsx 的 approve())。
export function approveDeviceAuth(cfg: ClientConfig, userCode: string) {
  return request<{ status: string }>(
    cfg,
    'POST',
    `/v1/cli-auth/device/${encodeURIComponent(userCode)}/approve`,
  )
}

export function fetchTrips(cfg: ClientConfig) {
  return request<{ trips: Trip[] }>(cfg, 'GET', '/v1/trips').then(
    (r) => r.trips,
  )
}

export function createTrip(cfg: ClientConfig, name: string) {
  return request<Trip>(cfg, 'POST', '/v1/trips', { name })
}

// 原話(message)已移至裝置端 DB(IndexedDB/sql.js),後端不再提供 messages 端點。
// owner 記事走 assist(),member 查詢走 semanticQuery()。

export function fetchMembers(cfg: ClientConfig, tripID: string) {
  return request<{ members: Member[] }>(
    cfg,
    'GET',
    `/v1/trips/${encodeURIComponent(tripID)}/members`,
  ).then((r) => r.members)
}

// 以 email 邀請使用者加入旅程;role 預設 viewer(僅 owner 能加)。
export function addMember(
  cfg: ClientConfig,
  tripID: string,
  email: string,
  role: TripRole = 'viewer',
) {
  return request<{ members: Member[] }>(
    cfg,
    'POST',
    `/v1/trips/${encodeURIComponent(tripID)}/members`,
    { email, role },
  ).then((r) => r.members)
}

// 變更成員角色(editor/viewer);僅 owner 能改。
export function setMemberRole(
  cfg: ClientConfig,
  tripID: string,
  userID: string,
  role: TripRole,
) {
  return request<{ members: Member[] }>(
    cfg,
    'PATCH',
    `/v1/trips/${encodeURIComponent(tripID)}/members/${encodeURIComponent(userID)}`,
    { role },
  ).then((r) => r.members)
}

// present_entries 工具輸出、要展示給使用者的條目(不含 id/messageID)。
export interface PresentedEntry {
  title: string
  start: string
  startTime: string
  end: string
  endTime: string
}

// recommend_nearby 工具查到、要展示給使用者的一筆候選景點。
// 與後端 llm.AssistPlace/wanttools.RecommendedPlace 同形。
export interface AssistPlace {
  name: string
  address: string
  lat: number
  lng: number
  primaryType: string
}

// 取旅程的 Entry 條目(LLM record_entry 工具處理後的結果)。
export function fetchEntries(cfg: ClientConfig, tripID: string) {
  return request<{ entries: Entry[] }>(
    cfg,
    'GET',
    `/v1/trips/${encodeURIComponent(tripID)}/entries`,
  ).then((r) => r.entries)
}

// 地理輪廓底圖(構想 6,見 docs/TRIP_PLANNING_DESIGN_DISCUSSION.md)用:
// 對齊 server 的 GET /internal/geo/attractions(handleGeoAttractions)。
export interface GeoAttraction {
  // id:資料庫路徑(model.Attraction.ID)才有值——即時查 Google Places 的
  // 後備路徑(geo.District)沒有資料庫 id 概念,固定不帶。2026-09 新增,
  // 供 /plan-ai 的 search_attraction/add_attraction 工具流程使用(見
  // planning/conversation/tools.ts 的完整說明),前端可以用這個 id 呼叫
  // GET /internal/geo/plan-ai/attraction/{id} 取得完整資料,不需要中途攜帶
  // name/summary/photoUrl/placeId 這些欄位。
  id?: string
  name: string
  lat: number
  lng: number
  // placeCount:只有走即時查 Google Places 的路徑(geo.SearchCityAttractions,
  // 見後端 server/internal/geo/places.go)才會有值——後端該欄位帶 json 的
  // omitempty,走資料庫路徑(人工建檔的 model.Attraction)組回應時完全
  // 不設這個欄位,JSON 回應裡不會出現這個 key,故這裡不能宣告成必定
  // 存在的 number,否則型別與實際執行期契約不符。
  placeCount?: number
  landmarkName?: string
  // radiusMeters:只有走後端手動整理的觀光慣稱分區資料(如清邁的
  // 古城區/尼曼區,見 server/internal/geo/district_aliases.go)才會有
  // 值,泛用的 addressComponents 分組沒有實際邊界資料,固定不帶這個
  // 欄位——前端據此判斷要不要在地圖上畫範圍圓圈。
  radiusMeters?: number
  // summary:該區代表性地標的 Google editorialSummary,當這區的白話
  // 簡介用(不是 LLM 生成)。地標沒有這欄位資料時為 undefined。
  summary?: string
  // level:知名度分級,1(國際)~5(在地),只有走後端資料庫路徑
  // (server/internal/api/geo_outline.go 的 store.ListAttractionsByCity)
  // 才會有值——即時查 Google Places 的結果沒有分級資訊,固定不帶這個
  // 欄位。前端依此決定隨縮放層級顯示哪些粒度,見 PlanMap.tsx。
  level?: number
  // isTheme:是否為「主題點」(散策羅盤用語,見 planning/map/draw/layers/attractionGlowLayer.ts
  // 的完整說明)——後端 model.Attraction.IsTheme 新增欄位,與 level 並存
  // (level 保留給 zoom 顯示門檻/知名度描述使用,不再依賴 level===1 判斷
  // 主題點)。跟 level 不同,這個欄位後端固定回傳(沒有 omitempty),即時
  // 查 Google Places 的路徑(toAttractionResponses/geo.District)沒有主題
  // 概念,一律回傳 false,前端判斷「是否顯示這批精選點」時仍需搭配
  // level == null(見 attractionGlowLayer.ts/attractionGlowSupport.ts 的 filteredAttractions)
  // 才能正確識別「這批資料完全沒有主題/分級概念,一律顯示」的情況,不能
  // 只看 isTheme 是否為 true。
  isTheme: boolean
  // placeId:這個景點區域對應的 Google Place ID,只有走後端資料庫路徑
  // (人工建檔的 model.Attraction 有設定 place_id)才會有值——即時查
  // Google Places 的結果(toAttractionResponses/geo.District)沒有這個
  // 欄位,固定不帶。有值時 AttractionInfoPanel.tsx 打 GET
  // /internal/geo/place-details 取得「地點照片漸進補圖機制」的
  // Google/Pexels 雙來源照片(見 fetchGeoPlaceDetails);沒有值時不顯示
  // 照片(見後端 model.Attraction.PlaceID 的完整說明)。
  placeId?: string
  // category:「附近景點」清單用的店家分類(甜點/茶屋、餐廳、工藝、
  // 街景,見後端 model.Attraction.Category 與前端 CuratedCategory 型別
  // 的完整說明),只有走後端資料庫路徑、且該筆有設定值時才會有值——
  // 取代原本純前端寫死在 geoCuratedCategoryStub.ts 的 name→分類對照表
  // (NAME_TO_CURATED_CATEGORY),那張表只涵蓋少數已手動填過的店家,新
  // 建檔的景點不會自動有分類。curatedCategoryOf 仍保留那張表當作這個
  // 欄位缺值時的過渡期 fallback,見該函式的完整說明。
  category?: string
}

// GeoHotel:地理輪廓底圖上疊加的飯店圖層單筆結果,對齊後端
// geo.NearbyPlace(server/internal/geo/places.go)——固定用泛用的
// lodging 類型查詢(不細分 hotel/hostel/inn 等子類),見
// handleGeoAttractions 的說明。
export interface GeoHotel {
  name: string
  address: string
  lat: number
  lng: number
  primaryType: string
  // photoUrl:後端已編碼好的 data: URI(base64,含 MIME type),圖片資料
  // 直接內嵌在回應裡,可以直接當 <img src> 用,不需要額外拼接網址或發
  // 第二次請求。部分飯店在 Google 端沒有照片、或下載失敗時為 undefined。
  photoUrl?: string
}

export function fetchGeoAttractions(cfg: ClientConfig, city: string) {
  return request<{ city: string; attractions: GeoAttraction[]; hotels: GeoHotel[] }>(
    cfg,
    'GET',
    `/internal/geo/attractions?city=${encodeURIComponent(city)}`,
  )
}

// fetchPublicGeoAttractions:GET /public/geo/attractions(免登入版,見
// 後端 handlePublicGeoAttractions/publicAttractionsCityAllowlist 的完整
// 說明)——供登入前的公開展示頁(web/src/home/InteractiveExploreMap.tsx/
// YasakaDemoPage.tsx)查詢固定示範城市裡人工建檔的景點區域清單,取代原本
// 寫死在 kiyomizuDemoFixture.ts/yasakaDemoFixture.ts 的固定 fixture。只
// 允許查詢後端白名單裡固定收錄的那批城市名稱,查詢白名單外的城市會收到
// 403,不是這個函式自己判斷,由後端統一把關,理由同 fetchPublicGeoPlaceDetails
// ——這裡不重複實作一份白名單邏輯。回應形狀跟 fetchGeoAttractions 不同:
// 只有 attractions,沒有 city/hotels(這支端點刻意不含飯店圖層,見後端
// handler 的完整說明)。
export function fetchPublicGeoAttractions(cfg: ClientConfig, city: string) {
  return request<{ attractions: GeoAttraction[] }>(
    cfg,
    'GET',
    `/public/geo/attractions?city=${encodeURIComponent(city)}`,
  )
}

// PublicGeoAttractionByID——fetchPublicGeoAttractionByID 的回應形狀,對齊
// 後端 handlePublicGeoAttractionByID 的 JSON 輸出(見該函式的完整說明)。
// summary/googlePhotoUrls 選填:summary 可能是 nil(景點建檔時沒填);
// googlePhotoUrls 只在 attraction 有 placeId 且 photo_assets 查到新鮮
// 記錄時才會出現。
export interface PublicGeoAttractionByID {
  id: string
  name: string
  lat: number
  lng: number
  summary?: string
  googlePhotoUrls?: string[]
}

// fetchPublicGeoAttractionByID:GET /public/geo/attraction/{id}(免登入,
// 見後端 handlePublicGeoAttractionByID 的完整說明——2026-10 新增這個
// 公開掛載點,複用原本只給 /internal/geo/plan-ai/* 用的同一支 handler)
// ——供公開展示頁(web/src/itineraries/「精選行程」展示頁)依已建檔
// attraction 的 id 查詢名稱/座標/Google 照片,取代原本把查詢結果的照片
// 網址寫死存進行程 content JSON 的做法(那種做法會讓資料跟
// photo_assets 的實際狀態脫鉤,見 useStopAttractionDetails.ts 的完整
// 說明)。id 不存在時後端回 404(ApiError),呼叫端應視為「這一站沒有
// 對應的已建檔地標照片」,不是整頁壞掉。
export function fetchPublicGeoAttractionByID(cfg: ClientConfig, id: string) {
  return request<PublicGeoAttractionByID>(cfg, 'GET', `/public/geo/attraction/${encodeURIComponent(id)}`)
}

// GeoGeocodeCandidate:fetchGeoGeocode 單筆候選地點——對齊後端
// handleGeoGeocode 的回應形狀(見該函式的說明)。placeId 供使用者點選
// 候選後另外呼叫 fetchGeoPlaceDetails 補查完整資訊(含照片,Pexels-first
// + GCS 落地,跟點地圖上原生 POI 走同一套流程)——選填,理論上 Text
// Search 每筆結果都會有,查無則省略。
//
// 2026-08 起這支端點的照片查詢改成後端背景執行(見 server 端
// handleGeoGeocode 的說明),回應不再帶 photoUrl 欄位——前端一律改成
// components/ListItemCard.tsx 依 placeId 觸發的延遲查詢(fetchGeoPlacePhoto,
// 捲進可視範圍才查),原本這裡的 photoUrl 只是「前幾筆候選的即時預覽」,
// 已確認目前渲染路徑實際上都是走 placeId 延遲查詢(見
// planning/place/desktop/ResultList.tsx/planning/place/phone/ResultList.tsx),移除這個欄位不影響
// 任何畫面顯示。
//
// primaryType/category:原本是另外獨立的 GeoPlace 型別才有的欄位——
// fetchGeoGeocode 這同一支端點,城市搜尋框(mode=bias)跟地圖上方類別
// 標籤/「搜尋這個區域」按鈕(mode=restrict)呼叫時傳的 mode 不同,但
// 回應形狀完全一樣,前端卻各自轉存成 GeoGeocodeCandidate/GeoPlace 兩份
// 幾乎重複的型別與 state,這是實際發生過的重複——2026-08
// 起兩者合併,GeoPlace 整個移除,全部改用這個型別。primaryType 選填
// (bias 模式呼叫端目前不會填,只有 restrict 模式的呼叫端——見
// PlanMap.tsx 的 runPlacesQuery——會帶入,固定空字串,理由同原本
// GeoPlace 分支的既有慣例);category 同樣選填,值域固定是
// 'lodging'/'tourist_attraction'/'restaurant' 其中之一(對齊地圖上方
// 類別標籤,見 PlanMap.tsx 的 CATEGORY_TAGS),只有 restrict 模式
// 查出來的候選才會有值,查無對應分類或 bias 模式查出來的候選則為
// undefined。前端分類判斷(圖示、entry kind 推導等)一律讀 category,不
// 要自己解讀 primaryType——直接拿 primaryType 跟這三個查詢用的類型字面
// 值比對幾乎必定失敗(Google 回傳的是更精確的細分類型,不是查詢用的
// 類型本身),這是實際發生過的 bug。primaryType 保留純供除錯/未來需要
// 更細分類時使用。
export interface GeoGeocodeCandidate {
  name: string
  address: string
  lat: number
  lng: number
  placeId?: string
  primaryType?: string
  category?: string
}

// 對齊 server 的 GET /internal/geo/geocode(handleGeoGeocode)——把輸入
// 字串解析成一組候選地點清單(座標),不查詢景點區域/飯店資料。地理
// 輪廓底圖的三個查地點入口(城市搜尋框、地圖上方類別標籤、「搜尋這個
// 區域」按鈕)統一改走這支端點(見後端該函式的完整說明,不再各自打
// fetchGeoPlacesNearby(Nearby Search,已隨這次改動移除)/
// fetchGeoAttractionsNearby(飯店專用的 Nearby Search,「搜尋這個區域」
// 原本呼叫的端點)),回傳多筆候選(Places API Text Search)供地圖標出來
// 讓使用者自己點選確認,不再像過去只回一組座標、猜錯了無法挑選——查完
// 選定其中一筆後,畫面上該顯示什麼景點區域資料交給
// fetchGeoAttractionsOnlyNearby 依地圖當時的可視範圍另外查詢。
//
// center:選填,通常是目前地圖中心座標——bias 模式(預設,見下方 mode
// 參數)下當 locationBias 中心,讓「甜點」這類泛用關鍵字查詢優先偏向該
// 區域附近的結果,對「京都」這類文字意圖已經很明確的地名查詢幾乎不影響
// (見後端 handleGeoGeocode 的完整說明);restrict 模式下當
// locationRestriction 矩形中心(必填,呼叫端須確保有值)。不傳 center 時
// bias 模式退回純文字查詢,不套用任何位置偏向。
//
// mode:'bias'(預設,省略即此值,城市搜尋框用)或 'restrict'(地圖上方
// 類別標籤/「搜尋這個區域」按鈕用,固定套用 locationRestriction,不做
// 後端兩階段判斷)——見後端 handleGeoGeocode 的完整說明。
// radiusMeters:只有 mode='restrict' 時有意義(locationRestriction 矩形
// 半徑),bias 模式下這個參數會被忽略,不需要呼叫端自行判斷要不要傳。
export function fetchGeoGeocode(
  cfg: ClientConfig,
  query: string,
  center?: { lat: number; lng: number },
  mode?: 'bias' | 'restrict',
  radiusMeters?: number,
) {
  const params = new URLSearchParams({ query })
  if (center) {
    params.set('lat', String(center.lat))
    params.set('lng', String(center.lng))
  }
  if (mode) params.set('mode', mode)
  if (radiusMeters != null) params.set('radius', String(radiusMeters))
  return request<{ query: string; candidates: GeoGeocodeCandidate[] }>(
    cfg,
    'GET',
    `/internal/geo/geocode?${params.toString()}`,
  )
}

// 對齊 server 的 GET /internal/geo/attractions/nearby
// (handleGeoAttractionsNearby)——依座標 bounding box 查詢,不依賴城市名稱
// 字串比對。供地圖平移/縮放時「地圖移動到哪就查哪」使用,不需要使用者
// 先輸入城市名稱、按查看鈕才看得到資料。只查自建資料庫(model.Attraction),
// 不像 fetchGeoAttractions 那樣有即時查 Google Places 的 fallback——理由
// 見後端該支 handler 的說明(避免地圖高頻移動時產生大量非預期的第三方
// API 呼叫成本)。
export function fetchGeoAttractionsNearby(cfg: ClientConfig, lat: number, lng: number, radiusMeters?: number) {
  const params = new URLSearchParams({ lat: String(lat), lng: String(lng) })
  if (radiusMeters != null) params.set('radius', String(radiusMeters))
  return request<{ attractions: GeoAttraction[]; hotels: GeoHotel[] }>(
    cfg,
    'GET',
    `/internal/geo/attractions/nearby?${params.toString()}`,
  )
}

// 對齊 server 的 GET /internal/geo/attractions/nearby-only
// (handleGeoAttractionsOnlyNearby)——跟 fetchGeoAttractionsNearby 查同一份
// 景點區域資料,但不附帶 hotels(即時查 Google Places、直接計費)。這支
// 端點查詢本身免費,故 PlanMap.tsx 用它做地圖 idle(拖曳/縮放停止)
// 時的自動查詢,不需要像飯店那樣收在使用者明確按下「搜尋這個區域」
// 按鈕之後才觸發。
export function fetchGeoAttractionsOnlyNearby(cfg: ClientConfig, lat: number, lng: number, radiusMeters?: number) {
  const params = new URLSearchParams({ lat: String(lat), lng: String(lng) })
  if (radiusMeters != null) params.set('radius', String(radiusMeters))
  return request<{ attractions: GeoAttraction[] }>(
    cfg,
    'GET',
    `/internal/geo/attractions/nearby-only?${params.toString()}`,
  )
}

// GeoSearchResult:飯店(GeoHotel)/推薦地點(GeoGeocodeCandidate,見該
// 型別關於 primaryType/category 欄位的完整說明)/搜尋結果
// (GeoGeocodeCandidate)三種來源統一轉成的單一形狀——這幾者後端查詢
// 來源不同(自建資料庫+Google Places nearby / Google Places Text
// Search geocoding),但對前端而言都是「使用者搜尋或瀏覽時查到的地點」,
// 理應共用同一份清單 state、同一套點擊/選取邏輯,不該在
// PlanMap/desktop/Content/手機版分別維護三條平行的
// state 與 callback(這是實際發生過的問題:三者行為逐漸各自演化,飯店
// 清單意外變成即時依可視範圍過濾,導致清單項目點擊後永遠已經在畫面
// 內、地圖移動邏輯形同虛設)。kind 判別欄位保留「這筆結果原本是哪種
// 來源」,供分組標題(見 planning/place/desktop/ResultList.tsx 的「搜尋結果/飯店/附近
// 推薦」分段標題)、marker 圖示樣式(見 mapMarkers.ts 的
// searchResultMarkerContent)、加入候選籃時要組成的 GeoCandidate 判別
// 欄位(hotel/place 才能加入候選籃,geocode 不能,見
// planning/place/candidateHelpers.ts 的 GeoCandidate 型別)使用。
//
// 欄位全部盡量共用、只有各自來源才有的欄位設為 optional——photoUrl 只有
// hotel(GeoHotel,查詢完成時就同步帶照片,見該型別的說明)會有值;
// placeId 則是 geocode 與 place 兩種來源都有(兩者都靠
// components/ListItemCard.tsx 依 placeId 觸發的延遲查詢取得照片,不再
// 依賴任何欄位帶著現成的 photoUrl);category 只有 place 會有值(對應
// 地圖上方類別標籤,見 GeoGeocodeCandidate.category 的完整說明)。
export interface GeoSearchResult {
  kind: 'hotel' | 'place' | 'geocode'
  name: string
  address: string
  lat: number
  lng: number
  photoUrl?: string
  category?: string
  placeId?: string
}

export function hotelToSearchResult(h: GeoHotel): GeoSearchResult {
  return { kind: 'hotel', name: h.name, address: h.address, lat: h.lat, lng: h.lng, photoUrl: h.photoUrl }
}
// placeToSearchResult:kind:'place' 的搜尋結果(地圖上方類別標籤/「搜尋
// 這個區域」按鈕查到的候選,見 PlanMap.tsx 的 runPlacesQuery)轉成
// GeoSearchResult——來源型別跟 geocodeCandidateToSearchResult 相同,都是
// GeoGeocodeCandidate(2026-08 起合併,見該型別的完整說明),只有 kind
// 判別欄位不同,故仍拆成兩支函式,不合併成一支——kind 由呼叫端的查詢
// 情境決定,不是資料本身能推導出來的屬性。
export function placeToSearchResult(p: GeoGeocodeCandidate): GeoSearchResult {
  return { kind: 'place', name: p.name, address: p.address, lat: p.lat, lng: p.lng, placeId: p.placeId, category: p.category }
}
export function geocodeCandidateToSearchResult(c: GeoGeocodeCandidate): GeoSearchResult {
  return { kind: 'geocode', name: c.name, address: c.address, lat: c.lat, lng: c.lng, placeId: c.placeId }
}

// GeoTripEntry:旅程本身已有座標的 entry,轉成地理輪廓底圖圖層通用的
// name/lat/lng 形狀,供 PlanMap 畫 marker、planning/place/desktop/CandidateList
// 顯示用——欄位命名對齊 GeoHotel/GeoPlace(而非直接重用 Entry,因為
// Entry 的欄位是 title/location,語意上屬於旅程資料,不是地理圖層資料,
// 混用會讓兩套型別的職責模糊)。id 保留供候選籃移除比對用(entry 有
// 穩定 id,不像飯店/推薦地點只能用名稱+座標當識別鍵)。
export interface GeoTripEntry {
  id: string
  name: string
  lat: number
  lng: number
  location?: string | null
  kind?: string | null
  // start/startTime:對齊 Entry 的同名欄位,供 planning/place/desktop/CandidateList 的
  // 「已排入行程」分組依日期歸類、仿構想 5 原型日層架的呈現方式(見該
  // 元件說明)——沒有 start 的 entry(尚未排定日期)歸進「未排定日期」
  // 分組,理由同 Timeline.tsx 對無日期 entry 的處理。
  start?: string | null
  startTime?: string | null
}

// GeoPlaceDetails:對齊 server 的 GET /internal/geo/place-details
// (handleGeoPlaceDetails)——單一地點的詳細資訊,供「使用者點擊地圖上
// Google 原生 POI 圖標」情境使用。原生 POI 點擊只會拿到一個 placeId,
// 沒有附帶任何名稱/地址/介紹等資料(見 PlanMap.tsx 攔截
// IconMouseEvent 的說明),必須再打這支端點查詳細內容。
export interface GeoPlaceDetails {
  name: string
  address: string
  lat: number
  lng: number
  rating?: number
  summary?: string
  // googlePhotoUrls:2026-08 起,一般模式(不帶 photoOnly/textOnly query
  // 參數)的後端回應改成多圖清單(見 server 端 handleGeoPlaceDetails 的
  // 說明)。顯示邏輯見 PhotoCarousel.tsx(attractionGlowLayer.ts 的地圖
  // 縮圖、AttractionInfoPanel.tsx 的介紹卡都只讀這個清單)。
  //
  // 2026-10 使用者明確要求「後端不要再傳 photoUrl 到前端」:原本這裡
  // 還有一個 photoUrl?: string 欄位,是這份清單第一張的相容複寫,供
  // 還沒跟進多圖 UI 的舊呼叫端使用——地圖版(attractionGlowLayer.ts/
  // AttractionInfoPanel.tsx)已經全部改讀 googlePhotoUrls,這個欄位已經
  // 沒有任何地圖版呼叫端在用,後端 placeDetailsResponse(見該型別完整
  // 說明)已經拿掉這個欄位的 json 標籤,不會再序列化進回應,前端型別
  // 同步拿掉。photoOnly=1/textOnly=1 這兩種查詢模式維持各自獨立的回應
  // 形狀不變(photoOnlyResponse/textOnlyResponse,見後端說明),不受這次
  // 影響。2026-09 已移除 Pexels 讀圖來源,照片只會來自 Google。
  googlePhotoUrls?: string[]
  // photoRefreshPending:2026-10 新增,對齊後端 placeDetailsResponse 同名
  // 欄位的完整說明——這次查詢有沒有觸發背景補圖。photoRetry.ts 的
  // fetchPlaceDetailsWithPhotoRetry 用這個欄位決定要不要啟動重試迴圈,
  // 取代原本「查無照片就重試」的盲重試判斷(見該函式的完整說明:後端
  // 沒觸發補圖時重試注定沒有結果,只是白白發送最多 3 次沒意義的
  // 查詢)。photoOnly=1/textOnly=1 這兩種查詢模式的回應形狀不含這個
  // 欄位,不受影響。
  photoRefreshPending?: boolean
}

export function fetchGeoPlaceDetails(cfg: ClientConfig, placeId: string) {
  return request<GeoPlaceDetails>(cfg, 'GET', `/internal/geo/place-details?placeId=${encodeURIComponent(placeId)}`)
}

// fetchPublicGeoPlaceDetails:GET /public/geo/place-details(免登入版,見
// 後端 handlePublicGeoPlaceDetails 的完整說明)——供登入前的公開展示頁
// (web/src/home/InteractiveExploreMap.tsx)使用,cfg.token 為 null 的
// 訪客模式下,一般的 fetchGeoPlaceDetails 打 /internal/* 必定被
// internalAuth 拒絕(401),這支端點走完全不同的 /public/* 路徑,不需要
// Authorization header。只允許查詢已建檔為 attraction 的 placeId(見後端
// handler 的授權機制說明),查詢範圍外的 placeId 會收到 403,不是這個
// 函式自己判斷,由後端統一把關。
export function fetchPublicGeoPlaceDetails(cfg: ClientConfig, placeId: string) {
  return request<GeoPlaceDetails>(cfg, 'GET', `/public/geo/place-details?placeId=${encodeURIComponent(placeId)}`)
}

// GeoPlacePhotoAssets:對齊 server 的 GET /internal(或 public)/geo/
// place-photo-assets(handleGeoPlacePhotoAssets)——純讀 photo_assets 目前
// 狀態,不觸發任何點擊計數/漸進補圖決策(見後端 handler 的完整說明)。
// 供 useThemeAttractionSelection.ts fetchPoiContent 的「查完沒圖,原地
// 重試幾次看背景補圖是否已經完成」情境使用,重試時不能再打
// fetchGeoPlaceDetails/fetchPublicGeoPlaceDetails——那兩支端點每次呼叫
// 都會觸發 IncrementPlaceClickCount,連續重試會重複推進漸進補圖節奏
// (2026-09 使用者明確要求「重試時只能取圖,不能觸發補圖」)。
// 2026-10:拿掉 photoUrl?: string 欄位,理由同 GeoPlaceDetails 的完整
// 說明——後端 photoAssetsOnlyResponse 已經不再序列化這個欄位。
export interface GeoPlacePhotoAssets {
  googlePhotoUrls?: string[]
}

export function fetchGeoPlacePhotoAssets(cfg: ClientConfig, placeId: string) {
  return request<GeoPlacePhotoAssets>(
    cfg,
    'GET',
    `/internal/geo/place-photo-assets?placeId=${encodeURIComponent(placeId)}`,
  )
}

// fetchPublicGeoPlacePhotoAssets:fetchGeoPlacePhotoAssets 的免登入版,
// 授權機制對齊 fetchPublicGeoPlaceDetails(見後端
// handlePublicGeoPlacePhotoAssets 的完整說明)。
export function fetchPublicGeoPlacePhotoAssets(cfg: ClientConfig, placeId: string) {
  return request<GeoPlacePhotoAssets>(
    cfg,
    'GET',
    `/public/geo/place-photo-assets?placeId=${encodeURIComponent(placeId)}`,
  )
}

// GeoPlanAiPlaceSearchResult:fetchPlanAiPlaceSearch 的回應形狀——對齊
// 後端 handlePublicGeoPlaceSearch 的 JSON 輸出。found 為 false 時
// name/address/lat/lng/placeId 皆不存在(查無此地,不是查詢失敗,見後端
// handler 的完整說明:這種情況回應仍是 200)。
export interface GeoPlanAiPlaceSearchResult {
  found: boolean
  name?: string
  address?: string
  lat?: number
  lng?: number
  placeId?: string
}

// fetchPlanAiPlaceSearch:GET /internal/geo/plan-ai/place-search(需登入)
// 或 GET /public/geo/plan-ai/place-search(未登入訪客版,見後端
// handlePublicGeoPlaceSearch 的完整說明——兩個路徑共用同一支 handler,
// 訪客版額外疊加 IP 節流,見 api.go withGeoQueryIPThrottle 的完整說明)
// ——供 planning/conversation/tools.ts 的 search_attraction 工具查詢任意
// 地名取得座標,不限於資料庫裡已建檔的固定景點池。
//
// 2026-10 訂正:這支函式原本寫死打 /internal/geo/plan-ai/place-search,
// 沒有依 cfg.token 切換路徑,導致 /ai-plan 展示頁訪客(無 token)呼叫
// search_attraction 工具時固定收到 401「缺少或格式錯誤的 Authorization:
// Bearer token」——後端其實已經有對應的公開版本(api.go 第 910 行附近
// 的 /public/geo/plan-ai/place-search),只是這裡沒有接上,比照
// postPlanAiChat 依 cfg.token 是否存在決定打哪條路徑的既有模式修正。
//
// 只回傳最相關的第一筆結果(found:true 時),不是候選列表——這支
// 端點的用途是「取得一個確定的錨點座標」,不是給使用者手動挑選多筆候選
// 的搜尋框。後端套用全域拒絕型限流(見該 handler 的完整說明,不分呼叫者
// 共用同一個視窗),前端這裡不重複實作節流,查詢過於頻繁時直接讓後端的
// 429 錯誤透過 request() 既有的錯誤處理路徑往上拋。
export function fetchPlanAiPlaceSearch(cfg: ClientConfig, query: string) {
  const path = cfg.token ? '/internal/geo/plan-ai/place-search' : '/public/geo/plan-ai/place-search'
  return request<GeoPlanAiPlaceSearchResult>(cfg, 'GET', `${path}?query=${encodeURIComponent(query)}`)
}

// GeoPlanAiAttractionSearchResult:fetchPlanAiAttractionSearch 的回應
// 形狀——對齊後端 handlePublicGeoAttractionSearch 的 JSON 輸出,重用
// GeoAttraction(跟 fetchPublicGeoAttractions 共用同一個型別,見該介面的
// 完整說明)。這支端點回傳的每一筆候選一律帶 placeId——不論資料庫候選
// (attractions 表已建檔、有 place_id 的紀錄)或 Google Nearby Search
// 補上的候選,兩者統一用同一個 placeId 欄位當識別碼,呼叫端不需要知道
// 來源差異(見後端 handlePublicGeoAttractionSearch 的完整說明)。
export interface GeoPlanAiAttractionSearchResult {
  attractions: GeoAttraction[]
}

// fetchPlanAiAttractionSearch:GET /internal/geo/plan-ai/attraction-search
// (需登入)或 GET /public/geo/plan-ai/attraction-search(未登入訪客版,
// 見後端 handlePublicGeoAttractionSearch 的完整說明——兩個路徑共用同一
// 支 handler,訪客版額外疊加 IP 節流)——供 /plan-ai 的 search_attraction
// 工具使用:查詢某個座標附近的景點候選,資料庫候選不足 10 筆時後端會
// 額外用 Google Nearby Search 補上不重複的點。後端套用獨立的拒絕型
// 限流(見該 handler 的完整說明),前端這裡不重複實作節流。
//
// 2026-10 訂正:這支函式原本寫死打需登入版路徑,沒有依 cfg.token 切換,
// 理由與修法同 fetchPlanAiPlaceSearch 的完整說明——比照 postPlanAiChat
// 既有模式修正。
//
// types:選填、逗號分隔的地點類型清單(對應後端
// allowedNearbyAttractionTypes 白名單,見該常數的完整說明),只影響
// Google Nearby Search 補點那段是否依類型限縮搜尋範圍——資料庫候選
// 不受這個參數篩選。省略或傳空陣列時不加這個查詢參數,行為與改動前
// 完全一致(不限制類型)。
export function fetchPlanAiAttractionSearch(cfg: ClientConfig, lat: number, lng: number, types?: string[]) {
  const typesQuery = types && types.length > 0 ? `&types=${encodeURIComponent(types.join(','))}` : ''
  const path = cfg.token ? '/internal/geo/plan-ai/attraction-search' : '/public/geo/plan-ai/attraction-search'
  return request<GeoPlanAiAttractionSearchResult>(cfg, 'GET', `${path}?lat=${lat}&lng=${lng}${typesQuery}`)
}

// GeoPlanAiPlaceDetailsAnyResult:fetchPlanAiPlaceDetailsAny 的回應
// 形狀——對齊後端 handlePublicGeoPlaceDetailsAny 的 JSON 輸出。found 為
// false 時其餘欄位皆不存在(查無此 placeId,不是查詢失敗)。
//
// googlePhotoUrls 只在後端查 photo_assets 有值時才會有(見該 handler 的
// 完整說明——已建檔景點才有真實照片,fallback 到 Google GetPlaceDetails
// 的查詢結果不含照片),前端使用時應視為選填欄位。2026-10 徹底移除
// photoUrl 相容欄位,一律改讀這份清單。
//
// attractionId 同樣只在後端命中資料庫 attractions 表時才有值(見該
// handler 的完整說明,使用者明確要求「place-details-any 查詢如果有
// attraction 時要一併附上 attraction」)——Google fallback 路徑沒有
// 對應的資料庫紀錄,固定不帶這個欄位。
export interface GeoPlanAiPlaceDetailsAnyResult {
  found: boolean
  name?: string
  address?: string
  lat?: number
  lng?: number
  summary?: string
  googlePhotoUrls?: string[]
  attractionId?: string
  // photoRefreshPending:對齊後端 handlePublicGeoPlaceDetailsAny 的完整
  // 說明(兩條分支——已建檔 attraction 命中/Google fallback——都會回傳
  // 這個欄位)。用途與 GeoPlaceDetails.photoRefreshPending 相同,見該
  // 欄位的完整說明:讓 planning/timeline/resolveAttractionForStep.ts 的 resolveAttractionForStep 只在
  // 後端真的觸發補圖時才啟動重試,不盲目重試。
  photoRefreshPending?: boolean
}

// fetchPlanAiPlaceDetailsAny:不受白名單限制的地點詳情查詢(見後端
// handlePublicGeoPlaceDetailsAny 的完整說明)——跟既有的
// fetchPublicGeoPlaceDetails 差異在於後者只能查 publicPlaceDetailsAllowlist
// 裡固定收錄的那批 placeId(為散策羅盤等固定展示頁設計),這支函式可以查
// 任意 placeId,供 /plan-ai 的 add_attraction 工具、AskPage.tsx 候選卡片
// 背景補完整資料使用(見 planning/conversation/tools.ts/AskPage.tsx 的完整說明:LLM
// 只需要記住 placeId,插入/顯示時由前端這裡重新查詢完整資料,不需要在
// 兩次工具呼叫之間原封不動複製貼上 name/lat/lng/summary)。
// 2026-10 比照 fetchPlanAiPlaceSearch/fetchPlanAiAttractionSearch 依 token
// 切換路徑(見兩者的完整說明)——這支原本刻意只留在需登入的 /internal/*,
// 但實測發現 /ai-plan 展示頁的 open_ask_page 候選卡片一定會呼叫它補完整
// 資料,訪客沒有 token 時打 /internal/* 必然 401,候選卡片只能顯示暫時
// 標題、沒有照片,判斷有誤,已重新開放對應的 /public/* 版本。
export function fetchPlanAiPlaceDetailsAny(cfg: ClientConfig, placeId: string) {
  const path = cfg.token ? '/internal/geo/plan-ai/place-details-any' : '/public/geo/plan-ai/place-details-any'
  return request<GeoPlanAiPlaceDetailsAnyResult>(cfg, 'GET', `${path}?placeId=${encodeURIComponent(placeId)}`)
}

// GeoPlanAiAttractionByIDResult:fetchPlanAiAttractionByID 的回應形狀
// ——對齊後端 handlePublicGeoAttractionByID 的 JSON 輸出。id 存在時一定
// 查得到(這支端點查無資料時是 HTTP 404,見該 handler 的完整說明,不是
// 回一個 found:false 的正常回應——由呼叫端的 .catch 處理查無這個 id 的
// 情境),故不像 GeoPlanAiPlaceDetailsAnyResult 那樣需要一個 found 欄位。
export interface GeoPlanAiAttractionByIDResult {
  id: string
  name: string
  lat: number
  lng: number
  summary?: string
  googlePhotoUrls?: string[]
  placeId?: string
}

// fetchPlanAiAttractionByID:GET /internal/geo/plan-ai/attraction/{id}(需登入,
// 見後端 handlePublicGeoAttractionByID 的完整說明)——供 /plan-ai 的
// search_attraction/add_attraction 工具流程使用:LLM 只需要記住
// search_attraction 回傳過的 attraction id,插入行程時由前端這裡查
// 資料庫既有紀錄取得完整資料(name/summary/googlePhotoUrls/placeId),
// 對齊散策羅盤「點選附近景點」(fetchPoiContent)先用 attraction 本身
// 資料當底的兩段式查詢邏輯。2026-10 徹底移除 photoUrl 相容欄位。
// 需登入——理由與 cfg.token 的要求同 fetchPlanAiPlaceSearch 的完整說明
// (2026-09 這批端點從免登入的 /public/geo/* 搬到 /internal/geo/plan-ai/*)。
export function fetchPlanAiAttractionByID(cfg: ClientConfig, id: string) {
  return request<GeoPlanAiAttractionByIDResult>(cfg, 'GET', `/internal/geo/plan-ai/attraction/${encodeURIComponent(id)}`)
}

// GeoPlanAiTransitEstimateResult:fetchPlanAiTransitEstimate 的回應
// 形狀——對齊後端 handlePublicGeoTransitEstimate 的 JSON 輸出,也對齊
// PlanNodeData 的 transit 節點既有欄位(見 planning/timeline/model.ts 的完整
// 說明),呼叫端可以直接把這個結果塞進 transit 節點的資料。
export interface GeoPlanAiTransitEstimateResult {
  mode: string
  icon: string
  minutes: number
  distance: string
}

// fetchPlanAiTransitEstimate:GET /internal/geo/plan-ai/transit-estimate(需登入
// 版、兩點間交通方式/時間/距離的模擬預估,見後端
// handlePublicGeoTransitEstimate 的完整說明)——2026-09 使用者明確要求
// 「交通預估時間不要讓 AI 推論產生,而是建立兩個點時,前端自己將兩點
// 送到後端,由後端預估時間」,這支函式就是那個「前端自己送」的落地:
// 呼叫端(planning/preview/Content.tsx addStop)在插入 stop
// 節點且前面已有另一個 stop 節點時主動呼叫,不是 LLM 或任何推論路徑
// 觸發的。mode 是選填參數,省略時由後端依直線距離自動決定一個預設值。
// 需登入——理由與 cfg.token 的要求同 fetchPlanAiPlaceSearch 的完整說明
// (2026-09 這批端點從免登入的 /public/geo/* 搬到 /internal/geo/plan-ai/*)。
export function fetchPlanAiTransitEstimate(
  cfg: ClientConfig,
  from: { lat: number; lng: number },
  to: { lat: number; lng: number },
  mode?: string,
) {
  const params = new URLSearchParams({
    fromLat: String(from.lat),
    fromLng: String(from.lng),
    toLat: String(to.lat),
    toLng: String(to.lng),
  })
  if (mode) params.set('mode', mode)
  return request<GeoPlanAiTransitEstimateResult>(cfg, 'GET', `/internal/geo/plan-ai/transit-estimate?${params.toString()}`)
}

// PlanAiChatResult:POST /internal/plan-ai/chat 的回應形狀——對齊後端
// planAiChatResponse(見 server/internal/api/plan_ai_chat.go)。content 是
// 後端正規化(trim)後的內容,呼叫端(usePlanAiChatBridge)後續把這個值
// 轉發給 onagent,不是使用者原始輸入。
export interface PlanAiChatResult {
  conversationID: string
  messageID: number
  content: string
}

// postPlanAiChat:POST /internal/plan-ai/chat(需登入)或
// POST /public/plan-ai/chat(2026-10 新增,未登入訪客版,見後端
// handlePlanAiChat 開頭的完整說明——兩個路徑共用同一支 handler,訪客版
// 額外疊加 IP 節流)——使用者在 TripPlanPage 對話框送出訊息前的第一站:
// 後端驗證身分、per-user rate-limit、驗證並正規化內容、存一筆
// role="user" 記錄。conversationID 選填,沒有就視為開新對話,由後端生成
// 並透過回應帶回;呼叫端(usePlanAiChatBridge)須記住回應裡的
// conversationID,之後每次送訊息都帶著同一個,維持同一個對話。
//
// 依 cfg.token 是否存在決定打哪條路徑——有 token 打需登入版(對齊既有
// 行為,保留 internalAuth 的保護範圍不變);沒有 token 時改打公開版,
// 讓 /ai-plan 展示頁的未登入訪客(見 planning/preview/LivePlanLayer.tsx
// 開頭「訪客無法真的排行程」那段 TODO 的完整說明)能送出對話——
// request() 本身已經在沒有 token 時自動附加 X-Guest-Id header(見該
// 函式的完整說明),這裡只需要決定打哪個路徑,不需要重複處理身分資訊。
//
// 失敗(429 rate_limited/400 content_too_long 等)透過既有的 ApiError 往上
// 拋,呼叫端據 err.message(後端已經給好繁體中文文案,見該 handler 的完整
// 說明)顯示錯誤,不應該呼叫 bridge.prompt(...) 轉發給 onagent。
export function postPlanAiChat(cfg: ClientConfig, content: string, conversationID?: string) {
  const path = cfg.token ? '/internal/plan-ai/chat' : '/public/plan-ai/chat'
  return request<PlanAiChatResult>(cfg, 'POST', path, {
    conversationID: conversationID ?? '',
    content,
  })
}

// postPlanAiChatReply:POST /internal/plan-ai/chat/reply 或
// POST /public/plan-ai/chat/reply(理由同 postPlanAiChat 的路徑切換邏輯,
// 見後端 handlePlanAiChatReply 開頭的完整說明)——onagent 回覆後,把回覆
// 存檔成 role="assistant" 記錄。messageID 必須是 postPlanAiChat 回傳過、
// 屬於同一個 conversationID 的既有記錄,否則後端回 404。呼叫端
// (usePlanAiChatBridge 的 onAssistantMessage)把這支呼叫當成
// fire-and-forget:不等待、失敗不影響使用者看到的對話內容,只在失敗時
// console.warn。
export function postPlanAiChatReply(cfg: ClientConfig, conversationID: string, messageID: number, content: string) {
  const path = cfg.token ? '/internal/plan-ai/chat/reply' : '/public/plan-ai/chat/reply'
  return request<{ ok: boolean }>(cfg, 'POST', path, {
    conversationID,
    messageID,
    content,
  })
}

// fetchGeoPlacePhoto:GET /internal/geo/place-details 的 photoOnly=1 模式
// (見後端 handleGeoPlaceDetails 的說明)——只查/回傳照片,不含 name/
// address/rating/summary,供 planning/place/desktop/ResultList.tsx 搜尋結果清單的延遲載入
// 使用(GeocodeCandidateItem,項目捲進可視範圍才觸發)。跟一般的
// fetchGeoPlaceDetails 是同一支後端端點、同一套快取,只是這個模式下
// 快取未命中時只試 Pexels、不 fallback 較貴的 Google GetPlaceDetails/
// Photo Media(理由見後端說明),成本上限比完整查詢低很多——一次搜尋
// 清單最多 20 筆,適合逐一延遲觸發。name 是清單本身已經有的候選名稱
// (來自 fetchGeoGeocode 的 Text Search 結果),快取未命中時後端拿去查
// Pexels,不需要為了拿名稱多打一次 Google Details。
// 2026-10 徹底移除 photoUrl 相容欄位:後端 photoOnlyResponse 改成跟其餘
// 端點一致的 googlePhotoUrls 多圖清單(即使這個模式目前仍只會有最多一
// 張),呼叫端自行取第一張當單張縮圖用。
export function fetchGeoPlacePhoto(cfg: ClientConfig, placeId: string, name: string) {
  return request<{ googlePhotoUrls?: string[] }>(
    cfg,
    'GET',
    `/internal/geo/place-details?placeId=${encodeURIComponent(placeId)}&photoOnly=1&name=${encodeURIComponent(name)}`,
  )
}

// GeoPlaceText:fetchGeoPlaceText 的回應形狀——GeoPlaceDetails 扣掉
// googlePhotoUrls/photoRefreshPending,理由見該函式的說明。
export type GeoPlaceText = Omit<GeoPlaceDetails, 'googlePhotoUrls' | 'photoRefreshPending'>

// fetchGeoPlaceText:GET /internal/geo/place-details 的 textOnly=1 模式
// (見後端 handleGeoPlaceDetails 的說明)——只查/回傳文字資訊(名稱/
// 地址/評分/簡介),不含照片,供 PlanMap.tsx 的
// handleGeocodeCandidateSelect 使用:使用者點選候選後,先打這支立即
// 拿到文字資訊開啟資訊卡(此時沒有照片,前端顯示佔位圖),不必
// 等照片查完才有畫面反應;照片另外並行呼叫 fetchGeoPlacePhoto 取得,
// 查到後再補上實際圖片——兩支請求平行發出,不互相等待。跟 photoOnly
// 對稱:快取未命中時完全跳過照片查詢,成本比完整查詢低。
export function fetchGeoPlaceText(cfg: ClientConfig, placeId: string) {
  return request<GeoPlaceText>(
    cfg,
    'GET',
    `/internal/geo/place-details?placeId=${encodeURIComponent(placeId)}&textOnly=1`,
  )
}

// 手動編輯條目(不經 AI),對齊 server 的 PATCH /v1/entries/{id}(handleUpdateEntry)。
// 只傳有要改的欄位:空字串/undefined 視為不改該欄位(見 store.UpdateEntry),
// 呼叫端不需帶齊 Entry 全部欄位,只需帶使用者在表單裡實際改過的值。
export interface UpdateEntryInput {
  title?: string
  start?: string
  startTime?: string
  end?: string
  endTime?: string
  location?: string
  note?: string
}

export function updateEntry(cfg: ClientConfig, entryID: string, input: UpdateEntryInput) {
  return request<{ updated: string }>(
    cfg,
    'PATCH',
    `/v1/entries/${encodeURIComponent(entryID)}`,
    input,
  )
}

// recordEntryInput/recordEntry:對齊後端 POST /internal/trips/{id}/entries
// (handleInternalRecord)——新增一筆帶 title/start/location 的 entry,回傳
// 新條目的 id。跟上面 createTripEntry(POST /v1/trips/{id}/entries)是完全
// 不同的兩支端點:createTripEntry 對齊「旅程清單」表格功能(TripEntry 形狀,
// title/date/time/note,無座標概念);這支對齊 model.Entry(跟
// updateEntry/fetchEntries 同一份資料),供 planning/place/desktop/CandidateList 把候選籃
// 項目(飯店/景點/推薦地點)拖進日層架、真正寫成一筆行程 entry 時使用——
// 這支端點本身不接受 lat/lng,寫完後要另外呼叫 setEntryLatLng 補上座標。
export interface RecordEntryInput {
  title: string
  start?: string
  startTime?: string
  end?: string
  endTime?: string
  location?: string
  // kind:條目類型("stay"|"flight"|"activity"|"note"|"car"|"restaurant"|
  // "ticket",對齊 model.Entry.Kind)——planning/place/desktop/CandidateList.tsx 把候選籃
  // 項目(飯店/景點/推薦地點)拖進日層架時,帶入該候選原本的分類,讓新
  // entry 保留分類資訊(不帶則後端建立時不分類,沿用既有行為)。
  kind?: string
}

export function recordEntry(cfg: ClientConfig, tripID: string, input: RecordEntryInput) {
  return request<{ entryID: string }>(
    cfg,
    'POST',
    `/internal/trips/${encodeURIComponent(tripID)}/entries`,
    input,
  )
}

// 對齊後端 PATCH /internal/entries/{id}/latlng(handleInternalSetLatLng)
// ——recordEntry 建立的 entry 預設沒有座標,候選籃項目(飯店/景點/推薦
// 地點)本身已經有查詢到的 lat/lng,建立後這裡補一次座標,讓新條目跟其餘
// 「已排入行程」的項目一樣能畫在地理輪廓底圖上。
export function setEntryLatLng(cfg: ClientConfig, entryID: string, lat: number, lng: number) {
  return request<{ updated: string }>(
    cfg,
    'PATCH',
    `/internal/entries/${encodeURIComponent(entryID)}/latlng`,
    { lat, lng },
  )
}

// 對齊後端 DELETE /internal/entries/{id}(handleInternalDeleteEntry)——刪除
// 單一 model.Entry(跟 recordEntry/setEntryLatLng/updateEntry 同一份資料,
// 不是 TripEntry「旅程清單」表格的 deleteTripEntry)。供 planning/place/desktop/CandidateList
// 「返回候選」按鈕使用:已排入行程的項目(kind==='entry')退回候選籃時,
// 該筆 entry 已經是真正的資料庫記錄,只從前端候選籃 state 移除不夠(見
// onRemove 既有行為,重新整理頁面/onTripEntriesChange 重新查詢時又會出現)
// ——必須真的呼叫刪除,才能讓它不再是「已排入行程」。
export function deleteEntry(cfg: ClientConfig, entryID: string) {
  return request<{ deleted: string }>(
    cfg,
    'DELETE',
    `/internal/entries/${encodeURIComponent(entryID)}`,
  )
}

// 重置:清空旅程的所有條目(開發/測試用,限 owner)。
export function resetTripData(cfg: ClientConfig, tripID: string) {
  return request<{ status: string }>(
    cfg,
    'DELETE',
    `/v1/trips/${encodeURIComponent(tripID)}/entries`,
  )
}

// ---- 旅程清單「儲存」按鈕專用的逐筆 upsert API(原 ChatScreen.tsx 的儲存邏輯,已移除)。
// 對齊後端 server/internal/api/api.go 新增的 handleCreateTripEntry/
// handleUpdateTripEntry/handleDeleteTripEntry,body/回應形狀直接沿用
// TripEntry 的欄位命名(title/date/time/note),不像 updateEntry() 那樣需要
// start/startTime 這種對齊 model.Entry 的命名轉換。

// 新增一筆旅程清單項目(不含 id,由後端產生)。對齊 POST /v1/trips/{id}/entries。
export function createTripEntry(
  cfg: ClientConfig,
  tripID: string,
  input: Omit<TripEntry, 'id'>,
) {
  return request<TripEntry>(
    cfg,
    'POST',
    `/v1/trips/${encodeURIComponent(tripID)}/entries`,
    input,
  )
}

// 修改既有一筆旅程清單項目。對齊 PUT /v1/trips/{id}/entries/{entryID}。
export function updateTripEntry(
  cfg: ClientConfig,
  tripID: string,
  entryID: string,
  input: Omit<TripEntry, 'id'>,
) {
  return request<{ updated: string }>(
    cfg,
    'PUT',
    `/v1/trips/${encodeURIComponent(tripID)}/entries/${encodeURIComponent(entryID)}`,
    input,
  )
}

// 刪除既有一筆旅程清單項目。對齊 DELETE /v1/trips/{id}/entries/{entryID}。
export function deleteTripEntry(cfg: ClientConfig, tripID: string, entryID: string) {
  return request<{ deleted: string }>(
    cfg,
    'DELETE',
    `/v1/trips/${encodeURIComponent(tripID)}/entries/${encodeURIComponent(entryID)}`,
  )
}

// 建立（或取得已有）旅程公開連結。
export function createPublicLink(cfg: ClientConfig, tripID: string, editable: boolean) {
  return request<{ linkToken: string; editable: boolean }>(
    cfg,
    'POST',
    `/v1/trips/${encodeURIComponent(tripID)}/public-link`,
    { editable },
  )
}

// 取得旅程公開連結資訊。
export function getPublicLink(cfg: ClientConfig, tripID: string) {
  return request<{ linkToken: string; editable: boolean }>(
    cfg,
    'GET',
    `/v1/trips/${encodeURIComponent(tripID)}/public-link`,
  )
}

// 刪除旅程公開連結。
export function deletePublicLink(cfg: ClientConfig, tripID: string) {
  return request<{ status: string }>(
    cfg,
    'DELETE',
    `/v1/trips/${encodeURIComponent(tripID)}/public-link`,
  )
}

// 存取公開分享連結（無需登入）。
export function fetchPublicView(baseURL: string, token: string) {
  return fetch(`${baseURL}/v1/public/${encodeURIComponent(token)}`)
    .then(async (r) => {
      if (!r.ok) throw new Error(`HTTP ${r.status}`)
      return r.json() as Promise<{ tripID: string; tripName: string; editable: boolean; entries: Entry[] }>
    })
}

// fetchPublicThemePage:GET /v1/content-pages/{slug}(免登入,見後端
// handlePublicContentPage/content_page.go 的完整說明)——後端路徑/型別
// 2026-10 從 theme-pages/ThemePage 改名為 content-pages/ContentPage
// (見 server/internal/model.ContentPage 的完整說明:這張表/這組端點
// 現在同時服務城市介紹頁與部落客發文,命名不該只停留在前者),這支
// 前端函式沿用呼叫端既有名稱不變,只同步後端路徑。供部落客發文頁面
// (web/src/blog/BlogArticlePage.tsx,2026-10 從主題介紹頁試做轉正,見
// handbook 構想頁 /ideas/product-direction-5-publishing-tool 構想五)
// 讀取已發布的規格化內容。只回傳 status=published 的頁面,草稿一律
// 404(ApiError),對齊公開端點不應曝露未發布內容的設計。
//
// 回應形狀用 unknown 而非後端 model.ContentPage(後端沒有對應的前端
// 型別匯出)——實際內容形狀由呼叫端依 web/src/blog/types.ts 的
// ThemePageContent 自行斷言,api.ts 不耦合那個模組的型別定義。
export function fetchPublicThemePage(cfg: ClientConfig, slug: string) {
  return request<{ id: string; slug: string; content: unknown; status: string; updatedAt: string }>(
    cfg,
    'GET',
    `/v1/content-pages/${encodeURIComponent(slug)}`,
  )
}

// fetchPublicBlogArticle:GET /v1/blog/{handle}/{slug}(免登入,供部落客
// 發文正式頁面 web/src/blog/BlogArticlePage.tsx 使用)——與上面的
// fetchPublicThemePage 差異在於查詢鍵多了一層「作者 handle」:
// fetchPublicThemePage 對應的 /v1/content-pages/{slug} 是給既有「城市介紹
// 頁」用的單一全域 slug 命名空間,不分作者;這支端點改成依「作者 handle +
// 該作者底下的文章 slug」兩段式查詢,因為部落客發文場景裡不同作者可能
// 各自取用同樣的 slug(例如兩人都寫一篇 slug 叫 day1 的文章),不能再用
// 單一全域 slug 命名空間區分。
//
// 回應形狀比照 fetchPublicThemePage,多一個 ownerId?: string 欄位——對齊
// 後端 model.ContentPage 新增的 OwnerID 欄位(json tag 為 ownerId,omitempty),
// 選填是因為舊資料/尚未指定作者的頁面不會有這個欄位。content 同樣用
// unknown,形狀由呼叫端依 web/src/blog/types.ts 的 ThemePageContent 自行
// 斷言。
export interface BlogAuthor {
  handle: string
  avatarUrl?: string
}

// BlogArticleSummary:作者頁 / 部落格首頁的文章卡摘要(後端 GET /v1/blog/{handle}、GET /v1/blog-index)。
export interface BlogArticleSummary {
  slug: string
  title: string
  lede?: string
  heroPhotoId?: string
  publishedAt: string
  // 只有部落格首頁(跨作者)會帶 handle / avatarUrl;作者頁在回應最外層有 author。
  handle?: string
  avatarUrl?: string
}

export function fetchPublicBlogArticle(cfg: ClientConfig, handle: string, slug: string) {
  return request<{
    id: string
    slug: string
    content: unknown
    status: string
    updatedAt: string
    ownerId?: string
    author?: BlogAuthor
    publishedAt?: string
  }>(
    cfg,
    'GET',
    `/v1/blog/${encodeURIComponent(handle)}/${encodeURIComponent(slug)}`,
  )
}

// fetchPublicBlogAuthor:GET /v1/blog/{handle}(免登入)——作者頁:作者資料與已發布文章(新→舊)。handle 不存在為 404。
export function fetchPublicBlogAuthor(cfg: ClientConfig, handle: string) {
  return request<{ author: BlogAuthor; articles: BlogArticleSummary[] }>(
    cfg,
    'GET',
    `/v1/blog/${encodeURIComponent(handle)}`,
  )
}

// fetchBlogIndex:GET /v1/blog-index(免登入)——部落格首頁:跨作者最新已發布文章。
export function fetchBlogIndex(cfg: ClientConfig, limit = 30) {
  return request<{ articles: BlogArticleSummary[] }>(cfg, 'GET', `/v1/blog-index?limit=${limit}`)
}

// deleteMyContentPage:DELETE /v1/blog/articles/{slug}——刪除登入者自己名下的文章(不可復原)。
export function deleteMyContentPage(cfg: ClientConfig, slug: string) {
  return request<{ status: string }>(cfg, 'DELETE', `/v1/blog/articles/${encodeURIComponent(slug)}`)
}

// fetchPublicItineraryPage:GET /v1/itinerary-pages/{slug}(免登入,見
// 後端 handlePublicItineraryPage/itinerary_page.go 的完整說明)——供
// 「AI 排過的主題行程展示」(web/src/itineraries/)讀取已透過 CLI
// (itinerary-page add/set/publish)發布的範例行程內容。只回傳
// status=published 的頁面,草稿一律 404(ApiError),理由同
// fetchPublicThemePage。
//
// 回應形狀用 unknown——實際內容形狀由呼叫端依
// web/src/itineraries/types.ts 的 SampleItinerary 自行斷言,api.ts
// 不耦合那個模組的型別定義,理由同 fetchPublicThemePage。
export function fetchPublicItineraryPage(cfg: ClientConfig, slug: string) {
  return request<{ id: string; slug: string; content: unknown; status: string; updatedAt: string }>(
    cfg,
    'GET',
    `/v1/itinerary-pages/${encodeURIComponent(slug)}`,
  )
}

// fetchPublicItineraryPageList:GET /v1/itinerary-pages(免登入,見後端
// handlePublicItineraryPageList/itinerary_page.go 的完整說明)——供清單頁
// (AiItinerariesRoute.tsx)把已發布進資料庫的行程併進靜態 registry.ts
// 清單一起顯示。只回傳 status=published 的頁面,理由同 fetchPublicItineraryPage。
export function fetchPublicItineraryPageList(cfg: ClientConfig) {
  return request<{ itineraryPages: { id: string; slug: string; content: unknown; status: string; updatedAt: string }[] }>(
    cfg,
    'GET',
    '/v1/itinerary-pages',
  )
}

// PublicPhotoVariant/PublicUploadedPhoto:對齊後端
// server/internal/api/blog_photo.go 的 publicPhotoVariant/
// publicUploadedPhoto 回應形狀——刻意是比上面 PhotoVariant/UploadedPhoto
// 更精簡的子集(沒有 ownerId/status/createdAt/updatedAt 等欄位),因為
// 這組型別服務的是 fetchPublicBlogPhotosByIDs 這支免登入端點,後端本來
// 就只回傳「展開 photoId 成可顯示圖片」所需的最小欄位,不是省略前端
// 自己挑欄位,兩邊型別定義要對應一致。
export interface PublicPhotoVariant {
  kind: string // "thumbnail" | "large" | "llm"
  url: string
  width: number
  height: number
}

export interface PublicUploadedPhoto {
  id: string
  originalUrl: string
  focalX?: number
  focalY?: number
  variants?: PublicPhotoVariant[]
}

// fetchPublicBlogPhotosByIDs:GET /public/blog/photos?ids=a,b,c(免登入)
// ——供 BlogArticlePage.tsx 渲染文章前,把內容裡 ImageBlock.photoId/
// GalleryBlock.items[].photoId(見 web/src/blog/types.ts 的完整說明:
// 2026-10 從直接存路徑字串改成存這個穩定識別碼)批次展開成實際可顯示
// 的圖片網址。ids 為空陣列時不發送請求、直接回傳空陣列——對齊後端
// 查無對應 ID 時「略過、不報錯」的降級哲學,呼叫端不需要為了「這篇
// 文章剛好沒有任何圖片」這種常見情況特別處理錯誤。
export function fetchPublicBlogPhotosByIDs(cfg: ClientConfig, ids: string[]) {
  if (ids.length === 0) return Promise.resolve({ photos: [] as PublicUploadedPhoto[] })
  const query = encodeURIComponent(ids.join(','))
  return request<{ photos: PublicUploadedPhoto[] }>(cfg, 'GET', `/public/blog/photos?ids=${query}`)
}

// ---- 部落客上傳圖片管理(/blog/photos 頁面用,見 web/src/blog/PhotoManagerPage.tsx)。
// 對齊後端 server/internal/api/blog_photo.go 的完整說明——這批端點全部
// 需要登入(非訪客),呼叫端必須傳帶真實 JWT 的 ClientConfig,不是
// GUEST_CFG,否則一律收到 401。 ----

// PhotoVariant:對齊後端 model.PhotoVariant 的 JSON 形狀——原圖的其中一種
// 尺寸衍生版本("thumbnail"/"large"/"llm",llm 是給 LLM 看圖推論用)。
export interface PhotoVariant {
  id: string
  photoId: string
  kind: string // "thumbnail" | "large" | "llm"
  url: string
  width: number
  height: number
  createdAt: string
}

// UploadedPhoto:對齊後端 model.UploadedPhoto 的 JSON 形狀——使用者上傳
// 圖片(部落格發文用)的原圖記錄,含已完成的衍生版本清單。focalX/focalY/
// width/height 選填(後端用指標型別+omitempty,見該型別完整說明:nil
// 代表「尚未設定/尚未知道」)。
export interface UploadedPhoto {
  id: string
  ownerId: string
  originalUrl: string
  status: string // "pending" | "ready" | "failed"
  focalX?: number
  focalY?: number
  width?: number
  height?: number
  // note:上傳者自己的場景備註(見後端 model.UploadedPhoto.Note 的完整
  // 說明)——純文字,不是 alt/SEO 用途,只在管理介面查詢用。後端省略
  // 空字串欄位(見 writeJSON 的 omitempty 慣例),故這裡標成選填。
  note?: string
  // rating:使用者自己標注的照片品質評分(1~3,3 分最高——見後端
  // model.UploadedPhoto.Rating 的完整說明)。3 分適合當 gallery 主圖/
  // 單圖,1 分適合合併進多圖群組當陪襯小圖,純粹是編排文章時的人工
  // 參考依據,不是公開評論分數。後端省略零值(0)/未評分欄位,故這裡
  // 標成選填。
  rating?: number
  variants?: PhotoVariant[]
  createdAt: string
  updatedAt: string
}

// fetchMyUploadedPhotos:GET /v1/blog/photos——列出目前登入者自己上傳過
// 的所有圖片(見後端 handleBlogPhotoList 的完整說明:查詢前會先做一次
// 惰性清理,校正卡在過期 pending 狀態的記錄)。
export function fetchMyUploadedPhotos(cfg: ClientConfig) {
  return request<{ photos: UploadedPhoto[] }>(cfg, 'GET', '/v1/blog/photos').then(
    (r) => r.photos,
  )
}

// uploadPhotoOriginal:POST /v1/blog/photos——經後端上傳原圖(multipart:note 在前、file 在後),
// 後端寫進 GCS 並建立一筆 pending 記錄,回傳 photoId 與原圖公開網址(見後端
// handleBlogPhotoOriginalUpload)。之後照常用 uploadPhotoVariant 上傳縮圖、completePhotoUpload 收尾。
// 不走 request():請求內容是 FormData,Content-Type(含 boundary)交給瀏覽器自己帶。
// note(選填):建立記錄時一併寫入的備註。
export async function uploadPhotoOriginal(cfg: ClientConfig, file: Blob, note?: string) {
  const form = new FormData()
  if (note) form.append('note', note)
  form.append('file', file)
  const url = cfg.baseURL.replace(/\/+$/, '') + '/v1/blog/photos'
  const res = await fetch(url, {
    method: 'POST',
    headers: cfg.token ? { Authorization: `Bearer ${cfg.token}` } : {},
    body: form,
  })
  if (!res.ok) {
    let detail = ''
    try {
      detail = ((await res.json()) as { error?: { message?: string } }).error?.message ?? ''
    } catch {
      /* 非 JSON 回應就只報狀態碼 */
    }
    throw new Error(`上傳原圖失敗(HTTP ${res.status}${detail ? `:${detail}` : ''})`)
  }
  return (await res.json()) as { photoId: string; publicUrl: string }
}

// completePhotoUpload:POST /v1/blog/photos/{photoId}/complete——通知後端
// 原圖已經上傳完成。縮圖統一由前端產生並先用 uploadPhotoVariant 上傳(後端縮圖預設關閉)
// 時,後端只檢查 thumbnail/large 是否齊全並回 "ready";後端縮圖開啟時才會觸發背景處理並
// 回 "processing"(見後端 handleBlogPhotoComplete 的完整說明)。
export function completePhotoUpload(cfg: ClientConfig, photoId: string) {
  return request<{ status: string }>(
    cfg,
    'POST',
    `/v1/blog/photos/${encodeURIComponent(photoId)}/complete`,
  )
}

// uploadPhotoVariant:PUT /v1/blog/photos/{photoId}/variants/{kind}——上傳前端用 canvas 縮好的
// JPEG 衍生圖(kind 為 thumbnail / large / llm,見 blog/photoVariants.ts)。請求內容是圖片位元組
// 本身(不是 JSON),所以不走 request();同一張圖同一種 kind 重複上傳回 exists,視為成功。
export async function uploadPhotoVariant(cfg: ClientConfig, photoId: string, kind: string, blob: Blob) {
  const url = cfg.baseURL.replace(/\/+$/, '') + `/v1/blog/photos/${encodeURIComponent(photoId)}/variants/${encodeURIComponent(kind)}`
  const res = await fetch(url, {
    method: 'PUT',
    headers: { 'Content-Type': 'image/jpeg', ...(cfg.token ? { Authorization: `Bearer ${cfg.token}` } : {}) },
    body: blob,
  })
  if (!res.ok) {
    let detail = ''
    try {
      detail = ((await res.json()) as { error?: { message?: string } }).error?.message ?? ''
    } catch {
      /* 非 JSON 回應就只報狀態碼 */
    }
    throw new Error(`上傳${kind}縮圖失敗(HTTP ${res.status}${detail ? `:${detail}` : ''})`)
  }
}

// retryPhotoProcessing:POST /v1/blog/photos/{photoId}/retry——針對處理
// 失敗(status === "failed")的圖片記錄,重新觸發跟 complete 相同的背景
// 處理邏輯(見後端 handleBlogPhotoRetry 的完整說明)。
export function retryPhotoProcessing(cfg: ClientConfig, photoId: string) {
  return request<{ status: string }>(
    cfg,
    'POST',
    `/v1/blog/photos/${encodeURIComponent(photoId)}/retry`,
  )
}

// setPhotoFocal:PATCH /v1/blog/photos/{photoId}/focal——更新這張原圖的
// 裁切焦點(0~1 相對座標,見後端 handleBlogPhotoFocal 的完整說明)。這個
// 焦點是圖片本身的屬性,跟 web/src/blog/types.ts 的 FocalPoint(文章內容
// ImageBlock/GalleryBlock 的 focal 欄位)是同一套座標系統,但這裡編輯的
// 是「原圖本身的焦點」,把焦點接回文章內容渲染是之後的整合工作,不在
// 這支函式的職責範圍內。
export function setPhotoFocal(cfg: ClientConfig, photoId: string, focalX: number, focalY: number) {
  return request<{ status: string }>(
    cfg,
    'PATCH',
    `/v1/blog/photos/${encodeURIComponent(photoId)}/focal`,
    { focalX, focalY },
  )
}

// setPhotoRating:PATCH /v1/blog/photos/{photoId}/rating——更新這張原圖
// 的品質評分(見後端 handleBlogPhotoRating 的完整說明)。rating 傳
// null 代表清空既有評分,回到「尚未評分」狀態;傳 1~3 的整數代表設定
// 評分,後端會拒絕範圍外的值。
export function setPhotoRating(cfg: ClientConfig, photoId: string, rating: number | null) {
  return request<{ status: string }>(
    cfg,
    'PATCH',
    `/v1/blog/photos/${encodeURIComponent(photoId)}/rating`,
    { rating },
  )
}

// setPhotoNote:PATCH /v1/blog/photos/{photoId}/note——設定這張圖的備註(整段取代,傳空字串清空)。
export function setPhotoNote(cfg: ClientConfig, photoId: string, note: string) {
  return request<{ status: string }>(
    cfg,
    'PATCH',
    `/v1/blog/photos/${encodeURIComponent(photoId)}/note`,
    { note },
  )
}

// deleteUploadedPhoto:DELETE /v1/blog/photos/{photoId}——刪除一張圖
// (GCS 物件 + 資料庫記錄,見後端 handleBlogPhotoDelete 的完整說明)。
export function deleteUploadedPhoto(cfg: ClientConfig, photoId: string) {
  return request<{ status: string }>(
    cfg,
    'DELETE',
    `/v1/blog/photos/${encodeURIComponent(photoId)}`,
  )
}

// BlogProfile:對齊後端 model.BlogProfile 的 JSON 形狀——「部落客公開
// 身份」設定(handle + 頭像網址,見後端 store.blogProfileRow 的完整
// 說明)。avatarUrl 選填(後端用 omitempty)。
export interface BlogProfile {
  id: string
  userId: string
  handle: string
  avatarUrl?: string
  createdAt: string
  updatedAt: string
}

// fetchMyBlogProfile:GET /v1/blog/profile——查詢登入者自己的部落客
// 設定(見後端 handleBlogProfileGet 的完整說明)。尚未設定過時後端回
// 404,這裡讓 ApiError 原樣往上拋,呼叫端(BlogProfileSettings)用
// try/catch 判斷 404 時顯示空白表單,不是把「尚未設定」包裝成某種
// 特殊回傳值——跟這個專案其餘「查無資料」端點的既有慣例一致(例如
// fetchGeoPlaceDetails 查無資料時同樣直接讓錯誤往上拋)。
export function fetchMyBlogProfile(cfg: ClientConfig) {
  return request<BlogProfile>(cfg, 'GET', '/v1/blog/profile')
}

// setMyBlogProfile:POST /v1/blog/profile——設定或更新登入者自己的
// 部落客身份(upsert 語意,見後端 handleBlogProfileSet 的完整說明)。
// avatarUrl 選填,省略時後端視為「不設定頭像」。
export function setMyBlogProfile(cfg: ClientConfig, handle: string, avatarUrl?: string) {
  return request<BlogProfile>(cfg, 'POST', '/v1/blog/profile', {
    handle,
    avatarUrl: avatarUrl ?? '',
  })
}

// MyContentPage:對齊後端 model.ContentPage 的 JSON 形狀(GET
// /v1/blog/articles 回應裡的每一筆)——「我的文章列表」用的摘要資料,
// 不含完整 content(後端這支端點刻意不展開 content,title 是後端寫入
// 時另外解析存好的反正規化快取欄位,見 server 端
// store.contentPageRow.Title 的完整說明,不是前端自己去解析)。
export interface MyContentPage {
  id: string
  ownerId?: string
  slug: string
  title?: string
  status: 'draft' | 'published'
  updatedBy?: string
  createdAt: string
  updatedAt: string
}

// fetchMyContentPages:GET /v1/blog/articles——列出目前登入者自己發表過
// 的所有文章(不分 draft/published,見後端 handleMyContentPageList 的
// 完整說明)。供「我的文章列表」面板使用,呼叫端通常還需要搭配
// fetchMyBlogProfile 取得 handle,才能組出 /u/{handle}/{slug} 這種
// 「點進去看文章」的連結(見 BlogArticlePage.tsx 的路由格式)。
export function fetchMyContentPages(cfg: ClientConfig) {
  return request<{ contentPages: MyContentPage[] }>(cfg, 'GET', '/v1/blog/articles').then(
    (r) => r.contentPages,
  )
}

// MyContentPageDetail:對齊後端 model.ContentPage 的完整 JSON 形狀
// (model_content_page.go MarshalJSON)——跟上面的 MyContentPage(列表用
// 摘要,不含 content)不同,這是編輯器打開單篇文章時需要的完整形狀,
// content 用 unknown(而非 blog/types.ts 的 ThemePageContent)是因為
// 後端完全不驗證 content 內部結構(見 content_page.go isJSONObject 的
// 完整說明),呼叫端自己決定要不要、怎麼把 unknown 收斂成 ThemePageContent
// ——對齊 fetchPublicThemePage 回應型別用 unknown 的既有慣例。
export interface MyContentPageDetail {
  id: string
  ownerId?: string
  slug: string
  title?: string
  content: unknown
  status: 'draft' | 'published'
  updatedBy?: string
  createdAt: string
  updatedAt: string
}

// fetchMyContentPage:GET /v1/blog/articles/{slug}——讀取登入者自己名下
// 單篇文章的完整內容(不分 draft/published,見後端
// handleMyContentPageGet 的完整說明),供編輯器開啟既有文章時使用。
export function fetchMyContentPage(cfg: ClientConfig, slug: string) {
  return request<MyContentPageDetail>(cfg, 'GET', `/v1/blog/articles/${encodeURIComponent(slug)}`)
}

// createMyContentPage:POST /v1/blog/articles——以登入者身份建立一篇新
// 文章(見後端 handleMyContentPageCreate 的完整說明)。content 收任意
// 物件(呼叫端傳 ThemePageContent),這裡直接轉發,不在前端這層做額外
// 的字串化——後端期待 content 是巢狀 JSON 物件而非字串(對齊 GET 回應
// 形狀對稱的既有慣例)。
export function createMyContentPage(cfg: ClientConfig, slug: string, content: unknown) {
  return request<MyContentPageDetail>(cfg, 'POST', '/v1/blog/articles', { slug, content })
}

// updateMyContentPage:PUT /v1/blog/articles/{slug}——整份覆寫登入者自己
// 名下單篇文章的 content(見後端 handleMyContentPageUpdate 的完整
// 說明),不動 status。
export function updateMyContentPage(cfg: ClientConfig, slug: string, content: unknown) {
  return request<{ status: string }>(cfg, 'PUT', `/v1/blog/articles/${encodeURIComponent(slug)}`, { content })
}

// BlogLiveDraft:文章即時草稿——網頁編輯器與 MCP(web/mcp/blog-article)共用的未存檔狀態(見後端 model.BlogLiveDraft)。
// content 只有 {title, lede, blocks};version 每次寫入加 1,寫入要帶 baseVersion。
export interface BlogLiveDraft {
  articleKey: string
  content: { title: string; lede: string; blocks: unknown[] }
  version: number
  updatedBy: 'editor' | 'mcp'
  updatedAt: string
}

// fetchBlogLiveDraft:GET /v1/blog/live-drafts/{key};沒有草稿回 null。
export async function fetchBlogLiveDraft(cfg: ClientConfig, key: string): Promise<BlogLiveDraft | null> {
  try {
    return await request<BlogLiveDraft>(cfg, 'GET', `/v1/blog/live-drafts/${encodeURIComponent(key)}`)
  } catch (e) {
    if (e instanceof ApiError && e.call.status === 404) return null
    throw e
  }
}

// putBlogLiveDraft:PUT /v1/blog/live-drafts/{key}。版本不符(另一邊剛改過)回 {ok:false, current}。
export async function putBlogLiveDraft(
  cfg: ClientConfig,
  key: string,
  content: BlogLiveDraft['content'],
  baseVersion: number,
): Promise<{ ok: true; draft: BlogLiveDraft } | { ok: false; current: BlogLiveDraft | null }> {
  try {
    const draft = await request<BlogLiveDraft>(cfg, 'PUT', `/v1/blog/live-drafts/${encodeURIComponent(key)}`, {
      content,
      baseVersion,
      source: 'editor',
    })
    return { ok: true, draft }
  } catch (e) {
    if (e instanceof ApiError && e.call.status === 409) {
      return { ok: false, current: (e.call.responseBody as { current?: BlogLiveDraft } | null)?.current ?? null }
    }
    throw e
  }
}

// deleteBlogLiveDraft:DELETE /v1/blog/live-drafts/{key};帶 version 時只在仍是那個版本才刪。
export function deleteBlogLiveDraft(cfg: ClientConfig, key: string, version?: number) {
  const q = version ? `?version=${version}` : ''
  return request<null>(cfg, 'DELETE', `/v1/blog/live-drafts/${encodeURIComponent(key)}${q}`)
}

// setMyContentPagePublished:PATCH /v1/blog/articles/{slug}/publish——
// 切換登入者自己名下單篇文章的發布狀態(見後端
// handleMyContentPagePublish 的完整說明)。
export function setMyContentPagePublished(cfg: ClientConfig, slug: string, published: boolean) {
  return request<{ status: string }>(
    cfg,
    'PATCH',
    `/v1/blog/articles/${encodeURIComponent(slug)}/publish`,
    { published },
  )
}

