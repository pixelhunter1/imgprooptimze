import type { EncodeOptions } from '@/types/optimization';

export type ProfileId =
  | 'maximum-quality'
  | 'fashion'
  | 'ecommerce'
  | 'balanced'
  | 'ai'
  | 'maximum-compression'
  | 'lossless'
  | 'custom';

export interface Profile {
  id: ProfileId;
  label: string;
  hint: string;
  /** What the profile sets. Format is only set where the profile needs one. */
  options: Partial<EncodeOptions>;
}

// Everything a profile controls, so switching profiles never leaves a setting behind from the previous one.
const BASE: Partial<EncodeOptions> = { smart: true, sharpen: true, chroma: 'auto', losslessWebP: false, resizeKernel: 'lanczos3' };

/**
 * Quality values are slider points on the calibrated scale (src/lib/qualityScale.ts); results per profile are printed by scripts/benchmark-images.ts.
 */
export const PROFILES: Profile[] = [
  { id: 'maximum-quality', label: 'Maximum Quality', hint: 'Visually identical to the original at 200% zoom. Largest files.', options: { ...BASE, quality: 0.95, chroma: '4:4:4' } },
  { id: 'fashion', label: 'Fashion Photography', hint: 'Keeps fabric weave, hair and skin texture; full colour resolution.', options: { ...BASE, quality: 0.9, chroma: '4:4:4' } },
  { id: 'ecommerce', label: 'E-commerce', hint: 'Clean product edges and text on plain backgrounds, light files.', options: { ...BASE, quality: 0.85 } },
  { id: 'balanced', label: 'Balanced', hint: 'Good quality at a small size for general web use.', options: { ...BASE, quality: 0.8 } },
  { id: 'ai', label: 'AI Generated', hint: 'Smooth renders compress well; no sharpening, so no artificial texture.', options: { ...BASE, quality: 0.8, sharpen: false } },
  { id: 'maximum-compression', label: 'Maximum Compression', hint: 'Smallest AVIF that still looks acceptable at normal size.', options: { ...BASE, quality: 0.65, format: 'avif' } },
  { id: 'lossless', label: 'Lossless', hint: 'No quality loss at all (lossless WebP, or PNG if selected).', options: { ...BASE, smart: false, losslessWebP: true } },
  { id: 'custom', label: 'Custom', hint: 'Your own settings.', options: {} },
];

/** Options after selecting a profile. Lossless keeps PNG if that is the current format, otherwise uses WebP. */
export function applyProfile<T extends EncodeOptions>(current: T, id: ProfileId): T {
  const profile = PROFILES.find(p => p.id === id);
  if (!profile || id === 'custom') return current;
  const next = { ...current, ...profile.options };
  if (id === 'lossless' && current.format !== 'png') next.format = 'webp';
  return next;
}
