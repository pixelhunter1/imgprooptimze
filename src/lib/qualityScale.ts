/**
 * One quality scale for every format. The slider (0-100) is a visual quality level; each encoder needs a
 * different number of its own to reach it. JPEG (mozjpeg) is the reference: slider 80 looks like JPEG 80.
 *
 * Measured with `node scripts/benchmark-images.ts <folder> --calibrate`, taking the most demanding test image
 * at each point: how far one encoder quality goes depends heavily on content (AVIF q43 is clean on a product
 * shot and wipes skin texture), so a fixed-quality encode must hold on the hard cases. Smart mode wins the
 * bytes back on the easy ones. Above 80 lossy WebP (always 4:2:0) cannot match the reference on every image,
 * so its scale simply runs out to 100.
 *
 * Before this table the slider value went straight to the encoder: on demanding images "WebP 70" was what
 * this scale calls about 40, while "AVIF 70" was about 81.
 */
type Table = [number, number][];

const NATIVE_QUALITY: Record<'jpeg' | 'webp' | 'avif', Table> = {
  jpeg: [[0, 0], [100, 100]],
  webp: [[0, 0], [30, 49], [40, 72], [50, 76], [60, 77], [70, 80], [75, 84], [80, 86], [85, 93], [90, 97], [95, 100], [100, 100]],
  avif: [[0, 0], [30, 25], [40, 33], [50, 49], [60, 55], [70, 60], [75, 62], [80, 67], [85, 82], [90, 89], [95, 92], [100, 100]],
};

/**
 * Visual score (dB, see electron/main/quality.ts) the reference reaches at each slider value: what smart mode
 * must reach on every image. Checked by eye at 200%: ~17 small text and skin grain start to go, ~20 clean,
 * ~23 hard to tell from the original, 26+ indistinguishable.
 */
const TARGET_SCORE: Table = [[0, 10], [30, 13.5], [40, 14.8], [50, 16.3], [60, 17.5], [70, 18.4], [75, 19.3], [80, 20], [85, 22.6], [90, 24.3], [95, 26.8], [100, 34.7]];

function interpolate(table: Table, x: number): number {
  for (let i = 1; i < table.length; i++) {
    const [x0, y0] = table[i - 1], [x1, y1] = table[i];
    if (x <= x1) return y0 + ((y1 - y0) * Math.max(0, x - x0)) / (x1 - x0);
  }
  return table[table.length - 1][1];
}

/** The encoder's own quality number (1-100) for a slider value (0-100). */
export function nativeQuality(format: 'jpeg' | 'webp' | 'avif', slider: number): number {
  return Math.max(1, Math.min(100, Math.round(interpolate(NATIVE_QUALITY[format], slider))));
}

export function targetScore(slider: number): number {
  return interpolate(TARGET_SCORE, slider);
}
