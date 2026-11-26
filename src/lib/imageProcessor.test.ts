import { describe, expect, it } from 'vitest'
import { ImageProcessor, type ProcessedImage } from './imageProcessor'

const image = (originalName: string, optimizedType: string, extra: Partial<ProcessedImage> = {}): ProcessedImage => ({
  id: 'id',
  originalFile: new File(['a'], originalName, { type: 'image/jpeg' }),
  optimizedFile: new File(['b'], 'out', { type: optimizedType }),
  originalSize: 1,
  optimizedSize: 1,
  compressionRatio: 0,
  originalUrl: '',
  optimizedUrl: '',
  quality: 0.8,
  ...extra,
})

describe('getFinalFilename', () => {
  it('uses the extension of the real bytes, not the requested format', () => {
    // AVIF requested, encoder fell back to WebP
    expect(ImageProcessor.getFinalFilename(image('Foto.jpg', 'image/webp'))).toBe('foto.webp')
    // PNG requested, smart conversion kept the JPEG
    expect(ImageProcessor.getFinalFilename(image('Foto.jpg', 'image/jpeg'))).toBe('foto.jpg')
  })
})

describe('applyBatchRename + getFinalFilename', () => {
  it('keeps the underscore of numbered names, so the saved file matches the preview', () => {
    const renamed = ImageProcessor.applyBatchRename(
      [image('a.jpg', 'image/webp'), image('b.jpg', 'image/webp')],
      { prefix: 'ferias', useNumbering: true, startNumber: 1 }
    )
    expect(renamed.map(img => ImageProcessor.getFinalFilename(img))).toEqual(['ferias_001.webp', 'ferias_002.webp'])
  })
})

describe('shouldSkipProcessing', () => {
  const jpeg = new File(['a'], 'a.jpg', { type: 'image/jpeg' })

  it('never hands back the untouched original (with its GPS) when EXIF is not kept', () => {
    expect(ImageProcessor.shouldSkipProcessing(jpeg, { format: 'jpeg', quality: 1 })).toBe(false)
  })

  it('keeps the original at 100% when the user keeps EXIF', () => {
    expect(ImageProcessor.shouldSkipProcessing(jpeg, { format: 'jpeg', quality: 1, preserveExif: true })).toBe(true)
  })
})
