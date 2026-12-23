import { describe, expect, it } from 'vitest'
import type * as api from '../api'
import { photoSrcSetFor } from './ArticleEditor'

function photo(id: string, variants: Partial<api.PhotoVariant>[] | undefined): api.UploadedPhoto {
  return {
    id,
    ownerId: 'u',
    originalUrl: `https://cdn.test/${id}.jpg`,
    status: 'ready',
    variants: variants?.map((v) => ({ id: 'v', photoId: id, url: '', width: 0, height: 0, createdAt: '', kind: '', ...v })),
    createdAt: '',
    updatedAt: '',
  }
}

describe('photoSrcSetFor', () => {
  it('同時提供 thumbnail 與 large,依寬度由小到大,不含給 LLM 看的版本', () => {
    const photos = [
      photo('p1', [
        { kind: 'large', url: 'https://cdn.test/p1-large.jpg', width: 1600, height: 900 },
        { kind: 'llm', url: 'https://cdn.test/p1-llm.jpg', width: 1024, height: 576 },
        { kind: 'thumbnail', url: 'https://cdn.test/p1-thumb.jpg', width: 400, height: 225 },
      ]),
    ]
    expect(photoSrcSetFor(photos, 'p1')).toBe('https://cdn.test/p1-thumb.jpg 400w, https://cdn.test/p1-large.jpg 1600w')
  })

  it('直式圖用實際寬度當 w 描述', () => {
    const photos = [
      photo('p2', [
        { kind: 'thumbnail', url: 't.jpg', width: 225, height: 400 },
        { kind: 'large', url: 'l.jpg', width: 900, height: 1600 },
      ]),
    ]
    expect(photoSrcSetFor(photos, 'p2')).toBe('t.jpg 225w, l.jpg 900w')
  })

  it('沒有衍生版本或找不到圖時回傳 undefined(只用 src)', () => {
    const photos = [photo('p3', undefined), photo('p4', [{ kind: 'llm', url: 'x.jpg', width: 1024, height: 576 }])]
    expect(photoSrcSetFor(photos, 'p3')).toBeUndefined()
    expect(photoSrcSetFor(photos, 'p4')).toBeUndefined()
    expect(photoSrcSetFor(photos, 'missing')).toBeUndefined()
  })
})
