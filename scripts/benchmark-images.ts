/**
 * Benchmark and calibration of the desktop image pipeline on your own images. Nothing leaves this machine.
 *
 *   node scripts/benchmark-images.ts <folder>                 before/after table per image
 *   node scripts/benchmark-images.ts <folder> --resize 1600   same, with a resize
 *   node scripts/benchmark-images.ts <folder> --calibrate     prints NATIVE_QUALITY / TARGET_SCORE for src/lib/qualityScale.ts
 *
 * Method and the results it produced: docs/image-pipeline-audit.md.
 * Needs Node 22.18+ (runs TypeScript directly). "before" is the pipeline as it was before the audit (commit dc05fff).
 * score = visual quality in dB against the lossless processed image (see electron/main/quality.ts);
 * detail = share of the fine luma detail that survived (100% intact, lower = smoothed, higher = sharpened/noise).
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import sharp from 'sharp'
import { encodeImage, encodeLossy, prepare, smartEncode } from '../electron/main/imagePipeline.ts'
import { detailKept, visualScore, type RawRgb } from '../electron/main/quality.ts'
import { PROFILES, applyProfile } from '../src/lib/optimizationProfiles.ts'
import type { EncodeOptions } from '../src/types/optimization.ts'

type Lossy = 'jpeg' | 'webp' | 'avif'
const LOSSY: Lossy[] = ['webp', 'avif', 'jpeg']

const args = process.argv.slice(2)
const folder = args.find(a => !a.startsWith('--'))
const flag = (name: string): string | undefined => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] ?? '' : undefined }
if (!folder) {
  console.error('Usage: node scripts/benchmark-images.ts <folder> [--resize <px>] [--calibrate]')
  process.exit(1)
}
const files = readdirSync(folder).filter(f => /\.(png|jpe?g|webp|avif|tiff?)$/i.test(f)).sort()
if (files.length === 0) throw new Error(`No images in ${folder}`)

const rgb = async (image: Buffer): Promise<RawRgb> => {
  const { data, info } = await sharp(image).flatten({ background: '#808080' }).toColourspace('srgb').raw().toBuffer({ resolveWithObject: true })
  return { data, width: info.width, height: info.height }
}
const median = (v: number[]): number => { const s = [...v].sort((a, b) => a - b); return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2 }
const kb = (bytes: number): string => (bytes / 1024).toFixed(0)

/** The pipeline before the audit, kept only to measure against. `lossless` gives its processed image without the lossy step. */
async function before(input: Buffer, o: EncodeOptions, lossless = false): Promise<Buffer> {
  const meta = await sharp(input, { failOn: 'none' }).metadata()
  const q = Math.round(o.quality * 100)
  let p = sharp(input, { failOn: 'none', sequentialRead: true }).rotate()
  if (o.format === 'jpeg' && meta.hasAlpha) p = p.flatten({ background: '#ffffff' })
  if (o.maxWidthOrHeight && Math.max(meta.width ?? 0, meta.height ?? 0) > o.maxWidthOrHeight) {
    p = p.resize({ width: o.maxWidthOrHeight, height: o.maxWidthOrHeight, fit: 'inside', withoutEnlargement: true, kernel: 'lanczos3' }).sharpen({ sigma: 0.6 })
  }
  if (lossless) return p.png({ compressionLevel: 1 }).toBuffer()
  if (o.format === 'jpeg') p = p.jpeg({ quality: q, mozjpeg: true, progressive: true, chromaSubsampling: q >= 85 ? '4:4:4' : '4:2:0', trellisQuantisation: true, overshootDeringing: true, optimiseScans: true })
  else if (o.format === 'webp') p = p.webp({ quality: q, effort: 6, alphaQuality: 100, smartSubsample: true, smartDeblock: q < 85, nearLossless: q >= 85, preset: meta.hasAlpha ? 'picture' : 'photo' })
  else p = p.avif({ quality: q, effort: q >= 90 ? 8 : 6, chromaSubsampling: q >= 85 ? '4:4:4' : '4:2:0' })
  return p.toBuffer()
}

async function calibrate(): Promise<void> {
  const anchors = [30, 40, 50, 60, 70, 75, 80, 85, 90, 95, 100]
  const probes = [5, 15, 25, 35, 45, 55, 65, 72, 78, 84, 89, 93, 96, 98, 100]
  const scoreAt: number[][] = anchors.map(() => [])
  const equivalent: Record<'webp' | 'avif', number[][]> = { webp: anchors.map(() => []), avif: anchors.map(() => []) }
  for (const file of files) {
    // A 2 MP centre crop keeps this to minutes; the scales are per-pixel properties, not per-image ones.
    const meta = await sharp(join(folder!, file)).metadata()
    const width = Math.min(meta.width!, 1600), height = Math.min(meta.height!, 1200)
    const input = await sharp(join(folder!, file)).rotate().extract({ left: (meta.width! - width) >> 1, top: (meta.height! - height) >> 1, width, height }).png().toBuffer()
    const prepared = await prepare(input, { format: 'jpeg', quality: 1 })
    const ref = await prepared.reference()
    const score = async (format: Lossy, q: number, chroma?: '4:4:4' | '4:2:0'): Promise<number> =>
      await visualScore(ref, await rgb((await encodeLossy(prepared, format, q, { chroma })).data))
    const jpeg: number[] = []
    for (const a of anchors) jpeg.push(await score('jpeg', a, a >= 85 ? '4:4:4' : '4:2:0'))
    jpeg.forEach((s, i) => scoreAt[i].push(s))
    for (const format of ['webp', 'avif'] as const) {
      const curve: [number, number][] = []
      for (const q of probes) curve.push([q, await score(format, q)])
      anchors.forEach((_, i) => {
        // encoder quality where this format reaches the JPEG score on this image (100 if it never does)
        let q = 100
        for (let k = 0; k < curve.length; k++) {
          if (curve[k][1] >= jpeg[i]) {
            q = k === 0 ? curve[0][0] : curve[k - 1][0] + ((jpeg[i] - curve[k - 1][1]) / (curve[k][1] - curve[k - 1][1])) * (curve[k][0] - curve[k - 1][0])
            break
          }
        }
        equivalent[format][i].push(q)
      })
    }
    console.error(`calibrated ${file}`)
  }
  // Monotonic by construction. Encoder numbers take the most demanding image: how far one encoder quality goes
  // depends heavily on content (AVIF q43 is clean on a product shot and wipes skin texture), so a fixed-quality
  // encode must be safe on the hard cases. Smart mode wins the bytes back on the easy ones.
  const table = (v: number[][], digits: number, pick: (x: number[]) => number): string => {
    let floor = -Infinity
    return '[' + anchors.map((a, i) => `[${a}, ${(floor = Math.max(floor, pick(v[i]))).toFixed(digits)}]`).join(', ') + ']'
  }
  const hardest = (x: number[]): number => Math.max(...x)
  console.log(`// ${files.length} images: ${files.join(', ')}`)
  for (const format of ['webp', 'avif'] as const) {
    console.log(`NATIVE_QUALITY.${format} = ${table(equivalent[format], 0, hardest)}   // median: ${table(equivalent[format], 0, median)}`)
  }
  console.log(`TARGET_SCORE = ${table(scoreAt, 1, median)}`)
}

async function benchmark(): Promise<void> {
  const resize = flag('--resize') ? Number(flag('--resize')) : undefined
  for (const file of files) {
    const input = readFileSync(join(folder!, file))
    const meta = await sharp(input).metadata()
    console.log(`\n## ${file} — ${meta.width}x${meta.height}, ${kb(input.length)} KB${resize ? `, resized to ${resize}px` : ''}`)
    console.log('run'.padEnd(46) + 'KB'.padStart(7) + 'saved'.padStart(8) + 'size'.padStart(12) + 'score'.padStart(8) + 'detail'.padStart(8) + 'ms'.padStart(8) + 'peakMB'.padStart(8))
    const row = async (name: string, out: Buffer, ref: RawRgb, ms: number): Promise<number> => {
      const decoded = await rgb(out)
      const score = await visualScore(ref, decoded)
      console.log(name.padEnd(46) + kb(out.length).padStart(7) + `${(100 - (out.length / input.length) * 100).toFixed(1)}%`.padStart(8) + `${decoded.width}x${decoded.height}`.padStart(12)
        + score.toFixed(1).padStart(8) + `${(detailKept(ref, decoded) * 100).toFixed(0)}%`.padStart(8) + String(ms).padStart(8) + (process.resourceUsage().maxRSS / 1024).toFixed(0).padStart(8))
      return score
    }
    for (const format of LOSSY) {
      const base: EncodeOptions = { format, quality: 0.7, maxWidthOrHeight: resize }
      const prepared = await prepare(input, base)
      const ref = await prepared.reference()
      const beforeRef = await rgb(await before(input, base, true))
      for (const quality of [0.7, 0.9]) {
        let t = Date.now()
        const old = await before(input, { ...base, quality })
        const oldScore = await row(`before ${format} ${quality * 100}%`, old, beforeRef, Date.now() - t)
        t = Date.now()
        const fixed = await encodeImage(input, { ...base, quality })
        await row(`after  ${format} ${quality * 100}% (q${fixed.report.nativeQuality} ${fixed.report.chroma})`, fixed.data, ref, Date.now() - t)
        // Same visual score as "before": how much smaller? Same size as "before": how much better?
        const same = await smartEncode(prepared, ref, format, oldScore, 60, { chroma: format === 'jpeg' ? '4:2:0' : undefined })
        if (same) await row(`  after at the score of before (q${same.quality})`, same.data, ref, 0)
        let low = 1, high = 100, fit: Buffer | undefined
        while (low <= high) {
          const mid = (low + high) >> 1
          const { data } = await encodeLossy(prepared, format, mid, { chroma: format === 'jpeg' ? '4:2:0' : undefined })
          if (data.length <= old.length) { fit = data; low = mid + 1 } else high = mid - 1
        }
        if (fit) await row(`  after at the size of before (q${high})`, fit, ref, 0)
      }
    }
    for (const profile of PROFILES.filter(p => p.id !== 'custom')) {
      for (const format of ['webp', 'avif'] as const) {
        const options = applyProfile<EncodeOptions>({ format, quality: 0.8, maxWidthOrHeight: resize }, profile.id)
        if (format === 'avif' && options.format !== 'avif') continue // profile fixes its own format: one row is enough
        const prepared = await prepare(input, options)
        const t = Date.now()
        const out = await encodeImage(input, options)
        await row(`profile ${profile.label} → ${options.format}${out.report.nativeQuality ? ` q${out.report.nativeQuality}` : ''}`, out.data, await prepared.reference(), Date.now() - t)
      }
    }
  }
}

await (args.includes('--calibrate') ? calibrate() : benchmark())
