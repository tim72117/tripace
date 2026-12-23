import { describe, expect, it } from 'vitest'
import type { UploadedPhoto } from '../../src/api'
import { MAX_VIEW, setPhotoNote, viewPhotos } from './photoTools'

function photo(id: string, over: Partial<UploadedPhoto> = {}): UploadedPhoto {
  return {
    id,
    ownerId: 'u',
    originalUrl: `https://gcs/${id}/original.heic`,
    status: 'ready',
    variants: [
      { id: `${id}-t`, photoId: id, kind: 'thumbnail', url: `https://gcs/${id}/thumbnail.jpg`, width: 300, height: 400, createdAt: '' },
      { id: `${id}-l`, photoId: id, kind: 'llm', url: `https://gcs/${id}/llm.jpg`, width: 768, height: 1024, createdAt: '' },
    ],
    createdAt: '',
    updatedAt: '',
    ...over,
  }
}

class FakeClient {
  photos: UploadedPhoto[] = []
  notes = new Map<string, string>()
  fetched: string[] = []
  mime = 'image/jpeg'
  async listPhotos() {
    return this.photos
  }
  async setPhotoNote(id: string, note: string) {
    this.notes.set(id, note)
  }
  async fetchImage(url: string) {
    this.fetched.push(url)
    if (url.includes('broken')) throw new Error('讀取圖片失敗(HTTP 403)')
    return { data: 'QUJD', mimeType: this.mime, bytes: 3 }
  }
}

describe('view_photos', () => {
  it('優先取 llm 縮圖,每張回文字(photoId/備註/方向)加圖片', async () => {
    const c = new FakeClient()
    c.photos = [photo('p1', { note: '清水寺' })]
    const out = await viewPhotos(c, { photoIds: ['p1'] })
    expect(c.fetched).toEqual(['https://gcs/p1/llm.jpg'])
    expect(out).toHaveLength(2)
    expect(JSON.parse((out[0] as { text: string }).text)).toEqual({ photoId: 'p1', note: '清水寺', orientation: 'portrait' })
    expect(out[1]).toEqual({ type: 'image', data: 'QUJD', mimeType: 'image/jpeg' })
  })

  it('沒有 llm 時退回 large/thumbnail,不用原圖', async () => {
    const c = new FakeClient()
    const p = photo('p1')
    p.variants = p.variants!.filter((v) => v.kind === 'thumbnail')
    c.photos = [p]
    await viewPhotos(c, { photoIds: ['p1'] })
    expect(c.fetched).toEqual(['https://gcs/p1/thumbnail.jpg'])
  })

  it('參數檢查:空陣列、超過上限、未上傳的 staged: id 直接報錯', async () => {
    const c = new FakeClient()
    await expect(viewPhotos(c, { photoIds: [] })).rejects.toThrow('至少一個')
    const many = Array.from({ length: MAX_VIEW + 1 }, (_, i) => `p${i}`)
    await expect(viewPhotos(c, { photoIds: many })).rejects.toThrow('分批')
    await expect(viewPhotos(c, { photoIds: ['staged:k1'] })).rejects.toThrow('還沒上傳')
  })

  it('單張失敗(找不到、處理中、讀取失敗、格式不支援)只標在那張,其他照常回圖', async () => {
    const c = new FakeClient()
    c.photos = [photo('ok'), photo('pending', { status: 'pending', variants: [] }), photo('broken')]
    c.photos[2].variants = c.photos[2].variants!.map((v) => ({ ...v, url: 'https://gcs/broken.jpg' }))
    const out = await viewPhotos(c, { photoIds: ['missing', 'ok', 'pending', 'broken'] })
    const texts = out.filter((o) => o.type === 'text').map((o) => (o as { text: string }).text)
    expect(out.filter((o) => o.type === 'image')).toHaveLength(1)
    expect(texts[0]).toContain('找不到')
    expect(texts[2]).toContain('還沒有可用的縮圖')
    expect(texts[3]).toContain('HTTP 403')

    c.mime = 'image/heic'
    const heic = await viewPhotos(c, { photoIds: ['ok'] })
    expect(heic).toHaveLength(1)
    expect((heic[0] as { text: string }).text).toContain('不支援的圖片格式 image/heic')
  })
})

describe('set_photo_note', () => {
  it('存備註(去頭尾空白);photoId 不在素材庫或還沒上傳時報錯', async () => {
    const c = new FakeClient()
    c.photos = [photo('p1')]
    expect(await setPhotoNote(c, { photoId: 'p1', note: '  傍晚的九份老街  ' })).toEqual({ photoId: 'p1', note: '傍晚的九份老街' })
    expect(c.notes.get('p1')).toBe('傍晚的九份老街')
    await expect(setPhotoNote(c, { photoId: 'nope', note: 'x' })).rejects.toThrow('找不到')
    await expect(setPhotoNote(c, { photoId: 'staged:k', note: 'x' })).rejects.toThrow('還沒上傳')
    await expect(setPhotoNote(c, { photoId: 'p1' })).rejects.toThrow('note 必填')
  })
})
