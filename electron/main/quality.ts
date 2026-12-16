/**
 * Perceptual comparison of two same-sized 8-bit sRGB images, in plain JS (no native dependency).
 *
 * Score = MS-SSIM (Wang et al. 2003, published weights) on Y, Cb and Cr weighted 6:1:1, reported in dB
 * (-10·log10(1 - MS-SSIM)). The structure term of each scale is pooled over the worst 20% of the windows that
 * hold detail, not over the whole image: with plain averaging a product on a white background scores well with
 * its label text destroyed, because the flat background outvotes it.
 */

export interface RawRgb {
  data: Uint8Array // interleaved RGB, 3 channels
  width: number
  height: number
}

const SCALE_WEIGHTS = [0.0448, 0.2856, 0.3001, 0.2363, 0.1333]
const C1 = (0.01 * 255) ** 2
const C2 = (0.03 * 255) ** 2
const WINDOW = 8
const STEP = 4
const WORST_FRACTION = 0.2
const DETAIL_VARIANCE = 4 // reference windows flatter than this (std 2) hold no detail to lose
const BINS = 2048
const MAX_SCORE = 60 // identical images

/** The three planes of a reference image, computed once and reused for every candidate scored against it. */
export interface Planes {
  width: number
  height: number
  planes: [Float32Array, Float32Array, Float32Array]
}

/** One BT.601 full-range plane: 0 = Y, 1 = Cb, 2 = Cr. */
function plane(img: RawRgb, channel: 0 | 1 | 2): Float32Array {
  const [kr, kg, kb, offset] = channel === 0 ? [0.299, 0.587, 0.114, 0] : channel === 1 ? [-0.168736, -0.331264, 0.5, 128] : [0.5, -0.418688, -0.081312, 128]
  const out = new Float32Array(img.width * img.height)
  const d = img.data
  for (let i = 0, p = 0; i < out.length; i++, p += 3) out[i] = offset + kr * d[p] + kg * d[p + 1] + kb * d[p + 2]
  return out
}

export function toPlanes(img: RawRgb): Planes {
  return { width: img.width, height: img.height, planes: [plane(img, 0), plane(img, 1), plane(img, 2)] }
}

// shortcut: scoring runs on the calling thread and only yields between scales (the first scale of a 24 MP
// image takes ~0.3 s). Move it to a worker thread if the window stutters while smart mode runs.
const breathe = (): Promise<void> => new Promise(resolve => setImmediate(resolve))

function halve(a: Float32Array, w: number, h: number): Float32Array {
  const W = w >> 1, H = h >> 1
  const out = new Float32Array(W * H)
  for (let y = 0; y < H; y++) {
    let i = 2 * y * w
    for (let x = 0; x < W; x++, i += 2) out[y * W + x] = (a[i] + a[i + 1] + a[i + w] + a[i + w + 1]) / 4
  }
  return out
}

/** Mean of all values, and of the lowest WORST_FRACTION of them without sorting. */
class Pool {
  private count = new Uint32Array(BINS)
  private sum = new Float64Array(BINS)
  n = 0
  private total = 0
  add(v: number): void {
    const c = v < 0 ? 0 : v > 1 ? 1 : v
    const bin = Math.min(BINS - 1, Math.floor(c * BINS))
    this.count[bin]++
    this.sum[bin] += c
    this.n++
    this.total += c
  }
  mean(): number {
    return this.n ? this.total / this.n : 1
  }
  worst(): number {
    const want = Math.max(1, this.n * WORST_FRACTION)
    let taken = 0, s = 0
    for (let b = 0; b < BINS && taken < want; b++) {
      if (!this.count[b]) continue
      const take = Math.min(this.count[b], want - taken)
      s += (this.sum[b] / this.count[b]) * take
      taken += take
    }
    return taken ? s / taken : 1
  }
}

/** MS-SSIM of one plane, structure pooled over the worst detailed windows. */
async function msssim(a: Float32Array, b: Float32Array, w: number, h: number): Promise<number> {
  const scales = Math.max(1, Math.min(SCALE_WEIGHTS.length, Math.floor(Math.log2(Math.min(w, h) / WINDOW)) + 1))
  const weightSum = SCALE_WEIGHTS.slice(0, scales).reduce((s, x) => s + x, 0)
  let result = 1
  for (let s = 0; s < scales; s++) {
    const cs = new Pool(), detailed = new Pool(), lum = new Pool()
    for (let y = 0; y + WINDOW <= h; y += STEP) {
      for (let x = 0; x + WINDOW <= w; x += STEP) {
        let sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0
        for (let j = 0; j < WINDOW; j++) {
          let i = (y + j) * w + x
          for (let k = 0; k < WINDOW; k++, i++) {
            const p = a[i], q = b[i]
            sa += p; sb += q; saa += p * p; sbb += q * q; sab += p * q
          }
        }
        const n = WINDOW * WINDOW, ma = sa / n, mb = sb / n
        const va = saa / n - ma * ma
        const c = (2 * (sab / n - ma * mb) + C2) / (va + sbb / n - mb * mb + C2)
        cs.add(c)
        if (va > DETAIL_VARIANCE) detailed.add(c)
        lum.add((2 * ma * mb + C1) / (ma * ma + mb * mb + C1))
      }
    }
    const last = s === scales - 1
    // A handful of detailed windows is not a sample: fall back to the whole image (flat renders, gradients).
    const structure = (detailed.n >= 16 ? detailed : cs).worst()
    result *= Math.pow(Math.max(1e-6, structure * (last ? lum.mean() : 1)), SCALE_WEIGHTS[s] / weightSum)
    if (!last) {
      a = halve(a, w, h)
      b = halve(b, w, h)
      w >>= 1
      h >>= 1
    }
    await breathe()
  }
  return result
}

/** Visual quality of `out` against `ref`, in dB. Higher is better; MAX_SCORE means identical. */
export async function visualScore(ref: RawRgb | Planes, out: RawRgb): Promise<number> {
  if (ref.width !== out.width || ref.height !== out.height) {
    throw new Error(`visualScore: size mismatch ${ref.width}x${ref.height} vs ${out.width}x${out.height}`)
  }
  const reference = 'planes' in ref ? ref : toPlanes(ref)
  let distortion = 0
  for (const c of [0, 1, 2] as const) {
    distortion += (c === 0 ? 6 / 8 : 1 / 8) * (1 - (await msssim(reference.planes[c], plane(out, c), ref.width, ref.height)))
  }
  return Math.min(MAX_SCORE, -10 * Math.log10(Math.max(distortion, 1e-6)))
}

function laplacianEnergy(a: Float32Array, w: number, h: number): number {
  let e = 0
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1, i = y * w + 1; x < w - 1; x++, i++) {
      const l = 4 * a[i] - a[i - 1] - a[i + 1] - a[i - w] - a[i + w]
      e += l * l
    }
  }
  return e / Math.max(1, (w - 2) * (h - 2))
}

function gradientEnergy(a: Float32Array, w: number, h: number): number {
  let e = 0
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1, i = y * w + 1; x < w - 1; x++, i++) {
      const gx = a[i + 1] - a[i - 1], gy = a[i + w] - a[i - w]
      e += gx * gx + gy * gy
    }
  }
  return e / Math.max(1, (w - 2) * (h - 2))
}

/**
 * Sharpness of an image: Laplacian / gradient energy of luma. Blur lowers it; crisp detail and noise both
 * raise it, which is what the sharpening decision wants: neither should be sharpened further.
 */
export function sharpnessIndex(img: RawRgb): number {
  const y = plane(img, 0)
  return laplacianEnergy(y, img.width, img.height) / Math.max(1e-6, gradientEnergy(y, img.width, img.height))
}

/** Share of the reference's fine luma detail still present in `out` (1 = intact, below 1 = smoothed). */
export function detailKept(ref: RawRgb, out: RawRgb): number {
  const a = plane(ref, 0), b = plane(out, 0)
  return Math.sqrt(laplacianEnergy(b, out.width, out.height) / Math.max(1e-6, laplacianEnergy(a, ref.width, ref.height)))
}
