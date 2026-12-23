// photoTools——MCP 專屬的看圖工具(網頁內建 AI 沒有):view_photos 把圖片縮圖以 MCP image 內容回傳,讓 MCP 客戶端的模型
// 直接看圖判讀;set_photo_note 把判讀結果存成圖片備註,之後 list_photos(MCP 與網頁 AI 共用)就能讀到描述。
// 不需要先 open_article:素材庫是整個帳號共用的,不屬於某一篇文章。
import { isStagedId } from '../../src/blog/stagedPhotos'
import type { UploadedPhoto } from '../../src/api'
import type { McpToolDef } from './toolDefs'
import type { TripaceClient } from './tripaceClient'

// MAX_VIEW:一次最多看幾張——每張 llm 縮圖(最長邊 1024)約 100~300KB,控制單次回應大小與模型的圖片 token。
export const MAX_VIEW = 4
// 模型端可吃的圖片格式與單張上限(Claude 單張 5MB)。
const SUPPORTED_MIME = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif'])
const MAX_IMAGE_BYTES = 5 * 1024 * 1024
// 依序挑縮圖:llm(給推論用的 1024px)→ large → thumbnail。不用原圖:可能很大或是模型吃不了的格式(例如 HEIC)。
const VARIANT_ORDER = ['llm', 'large', 'thumbnail']

export type McpContent = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }

type PhotoClient = Pick<TripaceClient, 'listPhotos' | 'setPhotoNote' | 'fetchImage'>

export const VIEW_PHOTOS: McpToolDef = {
  name: 'view_photos',
  description:
    `看素材庫裡的圖片內容(回傳圖片本身),一次最多 ${MAX_VIEW} 張。photoId 只能用 list_photos 回傳、uploaded 為 true 的。` +
    '寫文章前先逐批看過要用的圖,判讀拍到什麼、地點與氣氛;判讀結果用 set_photo_note 存成備註。',
  inputSchema: {
    type: 'object',
    properties: {
      photoIds: { type: 'array', items: { type: 'string' }, description: `要看的 photoId,1~${MAX_VIEW} 個。` },
    },
    required: ['photoIds'],
  },
}

export const SET_PHOTO_NOTE: McpToolDef = {
  name: 'set_photo_note',
  description:
    '把圖片的描述存成備註(整段取代原備註,會直接寫進素材庫,不經過文章存檔)。原本已有備註時,除非使用者同意,' +
    '不要覆蓋;可以把新描述接在原備註後面。備註寫看得到的具體內容(地點、主體、時間感、氣氛),一兩句即可。',
  inputSchema: {
    type: 'object',
    properties: {
      photoId: { type: 'string', description: 'list_photos 回傳的 photoId(uploaded 為 true)。' },
      note: { type: 'string', description: '備註內容。' },
    },
    required: ['photoId', 'note'],
  },
}

function orientation(p: UploadedPhoto): string | undefined {
  const thumb = p.variants?.find((v) => v.kind === 'thumbnail')
  const w = thumb?.width ?? p.width
  const h = thumb?.height ?? p.height
  return w && h ? (h > w ? 'portrait' : 'landscape') : undefined
}

function checkUploadedId(id: unknown): string {
  if (typeof id !== 'string' || id === '') throw new Error('photoId 必須是非空字串,請用 list_photos 回傳的 photoId')
  if (isStagedId(id)) throw new Error(`${id} 還沒上傳(只存在使用者的瀏覽器裡),MCP 看不到;請使用者先在網頁編輯器上傳`)
  return id
}

// viewPhotos:每張圖回一段文字(photoId、現有備註、方向)接著圖片本身;單張失敗只在那張的文字標明,不影響其他張。
export async function viewPhotos(client: PhotoClient, args: Record<string, unknown>): Promise<McpContent[]> {
  const raw = args.photoIds
  if (!Array.isArray(raw) || raw.length === 0) throw new Error('photoIds 必填,至少一個')
  if (raw.length > MAX_VIEW) throw new Error(`一次最多看 ${MAX_VIEW} 張,請分批呼叫`)
  const ids = raw.map(checkUploadedId)
  const photos = new Map((await client.listPhotos()).map((p) => [p.id, p]))

  const out: McpContent[] = []
  for (const id of ids) {
    const p = photos.get(id)
    if (!p) {
      out.push({ type: 'text', text: `${id}:找不到這張圖,只能使用 list_photos 回傳的 photoId` })
      continue
    }
    const meta = JSON.stringify({ photoId: id, note: p.note ?? '', orientation: orientation(p) })
    const variant = VARIANT_ORDER.map((k) => p.variants?.find((v) => v.kind === k)).find((v) => v != null)
    if (p.status !== 'ready' || !variant) {
      out.push({ type: 'text', text: `${meta}\n這張圖還沒有可用的縮圖(status: ${p.status}),請稍後再看` })
      continue
    }
    try {
      const img = await client.fetchImage(variant.url)
      if (!SUPPORTED_MIME.has(img.mimeType)) throw new Error(`不支援的圖片格式 ${img.mimeType || '(未知)'}`)
      if (img.bytes > MAX_IMAGE_BYTES) throw new Error('縮圖超過 5MB')
      out.push({ type: 'text', text: meta }, { type: 'image', data: img.data, mimeType: img.mimeType })
    } catch (e) {
      out.push({ type: 'text', text: `${meta}\n讀取失敗:${e instanceof Error ? e.message : String(e)}` })
    }
  }
  return out
}

export async function setPhotoNote(client: PhotoClient, args: Record<string, unknown>): Promise<unknown> {
  const id = checkUploadedId(args.photoId)
  if (typeof args.note !== 'string') throw new Error('note 必填(字串)')
  const note = args.note.trim()
  const photos = await client.listPhotos()
  if (!photos.some((p) => p.id === id)) throw new Error(`找不到 photoId ${id},只能使用 list_photos 回傳的 photoId`)
  await client.setPhotoNote(id, note)
  return { photoId: id, note }
}
