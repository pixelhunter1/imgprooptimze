/** Encoding options shared by the renderer, the preload bridge and the Sharp pipeline in the main process. */

export type OutputFormat = 'webp' | 'jpeg' | 'png' | 'avif';
export type ResizeKernel = 'lanczos3' | 'lanczos2' | 'mitchell' | 'cubic';
export type ChromaMode = 'auto' | '4:4:4' | '4:2:0';

export interface EncodeOptions {
  format: OutputFormat;
  /** 0.1 to 1.0. Visual quality on one scale for every format (not the encoder's own number). */
  quality: number;
  maxSizeMB?: number;
  maxWidthOrHeight?: number;
  preserveExif?: boolean;
  progressiveJpeg?: boolean;
  losslessWebP?: boolean;
  pngCompressionLevel?: number;
  /** Search the smallest file that still reaches the visual quality of `quality`, measured per image. Desktop only. */
  smart?: boolean;
  /** Adaptive sharpening after a resize (default on). Never applied when the size is kept. Desktop only. */
  sharpen?: boolean;
  /** Resize kernel (default lanczos3). Desktop only. */
  resizeKernel?: ResizeKernel;
  /** JPEG chroma subsampling (default auto: decided from the image). Desktop only. */
  chroma?: ChromaMode;
}
