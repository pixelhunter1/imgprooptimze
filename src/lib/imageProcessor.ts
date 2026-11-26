/**
 * Image Processor
 *
 * Encoding: Electron uses Sharp in the main process (electron/main/index.ts); the browser uses the
 * jsquash WASM encoders (mozjpeg, libwebp, AVIF, lossless PNG + oxipng), with a plain canvas encode
 * only if WASM fails. optimizeImage() applies the same rules on both platforms: EXIF only in JPEG,
 * smart PNG conversion, maxSizeMB target. PNG output is lossless on both.
 */

import JSZip from 'jszip';
import piexif from 'piexifjs';
import { encode as encodeAvif } from '@jsquash/avif';
import { encode as encodeJpeg } from '@jsquash/jpeg';
import { encode as encodeWebp } from '@jsquash/webp';
import { encode as encodePng } from '@jsquash/png';
import { optimise as optimisePng } from '@jsquash/oxipng';
import { type CropArea } from '@/types/crop';
import { drawFrame, type FrameStyle } from './drawFrame';
import '@/types/electron.d.ts';
import {
  type ImageFormat,
  ensureUniqueFilename as ensureUniqueFilenameUtil,
  formatFileSize as formatFileSizeUtil,
  generateFileName as generateFileNameUtil,
  getExtensionFromFormat as getExtensionFromFormatUtil,
  getFileType as getFileTypeUtil,
  getFormatFromMimeType as getFormatFromMimeTypeUtil,
  sanitizeFilename as sanitizeFilenameUtil
} from './image/fileUtils';
import {
  type BatchValidationResult as BatchValidationResultType,
  type FileValidationResult as FileValidationResultType,
  validateImageFile as validateImageFileUtil,
  validateImageFiles as validateImageFilesUtil,
  verifyImageIntegrity as verifyImageIntegrityUtil
} from './image/validator';

// Check if running in Electron
const isElectron = typeof window !== 'undefined' && !!window.electronAPI;

export interface OptimizationOptions {
  format: 'webp' | 'jpeg' | 'png' | 'avif';
  quality: number; // 0.1 to 1.0 (1.0 = maximum quality)
  maxSizeMB?: number; // Optional file size limit - now configurable in UI
  maxWidthOrHeight?: number; // Maximum dimension in pixels
  preserveExif?: boolean; // Preserve EXIF metadata (camera, GPS, copyright)
  progressiveJpeg?: boolean; // Create progressive JPEG (better web loading)
  losslessWebP?: boolean; // Use lossless WebP compression
  pngCompressionLevel?: number; // PNG compression level 0-9 (higher = smaller but slower)
  cropArea?: CropArea; // Optional crop area to apply before optimization
}

// File validation types re-exported from dedicated module
export type FileValidationResult = FileValidationResultType;
type BatchValidationResult = BatchValidationResultType;

const IMAGE_LOAD_TIMEOUT_MS = 15000;
const CANVAS_BLOB_TIMEOUT_MS = 15000;
// Desktop Chrome/Edge/Safari canvas limits, so big camera photos (e.g. 8500x5700) work like in Electron.
// iOS Safari allows far less (about 16.7 MP) and fails with a visible error there.
const MAX_CANVAS_SIDE = 16384;
const MAX_CANVAS_PIXELS = 268_435_456;

export interface ProcessedImage {
  id: string;
  originalFile: File;
  optimizedFile: File;
  originalSize: number;
  optimizedSize: number;
  compressionRatio: number;
  originalUrl: string;
  optimizedUrl: string;
  quality: number;
  uploadId?: string; // id of the upload it came from, so removal targets the right file
  customFilename?: string; // User-defined filename (without extension)
  optimizationOptions?: OptimizationOptions; // Store options used for re-optimization after crop
  // Snapshot of the pre-crop state so the user can restore the original
  // image after an accidental crop. Not persisted, only kept in memory.
  preCropSnapshot?: {
    originalFile: File;
    originalSize: number;
    originalUrl: string;
    optimizedFile: File;
    optimizedSize: number;
    optimizedUrl: string;
    compressionRatio: number;
  };
}

export class ImageProcessor {
  private static async yieldToMainThread(): Promise<void> {
    await new Promise<void>((resolve) => {
      if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
        window.requestAnimationFrame(() => resolve());
        return;
      }

      setTimeout(resolve, 0);
    });
  }

  private static createFileFromBlob(blob: Blob, filename: string, fallbackMime: string): File {
    return new File([blob], filename, {
      type: blob.type || fallbackMime,
      lastModified: Date.now(),
    });
  }

  private static async nativeElectronOptimization(
    file: File,
    options: OptimizationOptions,
    onProgress?: (progress: number) => void
  ): Promise<File> {
    if (!window.electronAPI?.optimizeImage) {
      throw new Error('Electron optimization API is not available')
    }

    if (onProgress) onProgress(15)
    await this.yieldToMainThread()

    const buffer = await file.arrayBuffer()
    const result = await window.electronAPI.optimizeImage({
      buffer,
      fileName: file.name,
      mimeType: file.type,
      options: {
        format: options.format,
        quality: options.quality,
        maxSizeMB: options.maxSizeMB,
        maxWidthOrHeight: options.maxWidthOrHeight,
        preserveExif: options.preserveExif,
        progressiveJpeg: options.progressiveJpeg,
        losslessWebP: options.losslessWebP,
        pngCompressionLevel: options.pngCompressionLevel,
      }
    })

    if (!result.success || !result.buffer || !result.mimeType) {
      throw new Error(result.error || 'Electron optimization failed')
    }

    const actualFormat = this.getFormatFromMimeType(result.mimeType)
    const fileName = this.generateFileName(file.name, actualFormat)
    const optimizedBlob = new Blob([result.buffer], { type: result.mimeType })

    if (onProgress) onProgress(100)
    return this.createFileFromBlob(optimizedBlob, fileName, result.mimeType)
  }

  private static loadImageFromUrl(
    imageUrl: string,
    operationName: string,
    timeoutMs: number = IMAGE_LOAD_TIMEOUT_MS
  ): Promise<HTMLImageElement> {
    return new Promise((resolve, reject) => {
      const img = new Image();
      let settled = false;

      const cleanup = () => {
        img.onload = null;
        img.onerror = null;
      };

      const timeout = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error(`${operationName} timed out while loading image`));
      }, timeoutMs);

      img.onload = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        cleanup();
        resolve(img);
      };

      img.onerror = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        cleanup();
        reject(new Error(`${operationName} failed to load image`));
      };

      img.src = imageUrl;
    });
  }

  private static async loadImageFromFile(
    file: File,
    operationName: string,
    timeoutMs: number = IMAGE_LOAD_TIMEOUT_MS
  ): Promise<HTMLImageElement> {
    const imageUrl = URL.createObjectURL(file);
    try {
      return await this.loadImageFromUrl(imageUrl, operationName, timeoutMs);
    } finally {
      URL.revokeObjectURL(imageUrl);
    }
  }

  private static canvasToBlobWithTimeout(
    canvas: HTMLCanvasElement,
    mimeType: string,
    quality: number | undefined,
    operationName: string,
    timeoutMs: number = CANVAS_BLOB_TIMEOUT_MS
  ): Promise<Blob> {
    return new Promise((resolve, reject) => {
      let settled = false;

      const timeout = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error(`${operationName} timed out while encoding image`));
      }, timeoutMs);

      try {
        canvas.toBlob((blob) => {
          if (settled) return;
          settled = true;
          clearTimeout(timeout);

          if (!blob) {
            reject(new Error(`${operationName} failed to encode image`));
            return;
          }

          resolve(blob);
        }, mimeType, quality);
      } catch (error) {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        reject(error);
      }
    });
  }

  private static assertValidCanvasSize(width: number, height: number, operationName: string): void {
    const safeWidth = Math.round(width);
    const safeHeight = Math.round(height);

    if (!Number.isFinite(safeWidth) || !Number.isFinite(safeHeight) || safeWidth <= 0 || safeHeight <= 0) {
      throw new Error(`${operationName}: invalid output dimensions ${width}x${height}`);
    }

    if (safeWidth > MAX_CANVAS_SIDE || safeHeight > MAX_CANVAS_SIDE) {
      throw new Error(
        `${operationName}: output dimensions ${safeWidth}x${safeHeight} exceed browser canvas limit (${MAX_CANVAS_SIDE}px max side)`
      );
    }

    if (safeWidth * safeHeight > MAX_CANVAS_PIXELS) {
      throw new Error(
        `${operationName}: output size ${safeWidth}x${safeHeight} exceeds browser canvas pixel limit (${MAX_CANVAS_PIXELS.toLocaleString()} px)`
      );
    }
  }

  /**
   * Crops an image file based on the provided crop area
   * @param file The image file to crop
   * @param cropArea The crop area coordinates and dimensions
   * @returns A new cropped File
   */
  static async cropImage(file: File, cropArea: CropArea): Promise<File> {
    const img = await this.loadImageFromFile(file, 'Crop');

    const srcX = Math.max(0, Math.floor(cropArea.x));
    const srcY = Math.max(0, Math.floor(cropArea.y));
    const srcW = Math.min(img.width - srcX, Math.max(1, Math.floor(cropArea.width)));
    const srcH = Math.min(img.height - srcY, Math.max(1, Math.floor(cropArea.height)));

    if (srcW <= 0 || srcH <= 0) {
      throw new Error(`Crop: invalid crop area ${cropArea.width}x${cropArea.height} at (${cropArea.x}, ${cropArea.y})`);
    }

    this.assertValidCanvasSize(srcW, srcH, 'Crop');

    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');

    if (!ctx) {
      throw new Error('Could not get canvas context');
    }

    canvas.width = srcW;
    canvas.height = srcH;

    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, srcX, srcY, srcW, srcH, 0, 0, srcW, srcH);

    const blob = await this.canvasToBlobWithTimeout(
      canvas,
      'image/png',
      1.0,
      'Crop'
    );

    const croppedFile = this.createFileFromBlob(blob, file.name, 'image/png');
    console.log(`✂️ Image cropped: ${srcW}x${srcH} from ${img.width}x${img.height}`);
    return croppedFile;
  }

  // piexif works on JPEG "binary strings". Build them in chunks: byte-by-byte
  // concatenation plus a base64 round trip is very slow on 20-30 MB photos.
  private static async toBinaryString(file: File): Promise<string> {
    const bytes = new Uint8Array(await file.arrayBuffer());
    let out = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
      out += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return out;
  }

  private static fromBinaryString(binary: string, name: string, type: string): File {
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new File([bytes], name, { type });
  }

  /** EXIF of a JPEG as JSON, or null if it has none. */
  static async extractExifData(file: File): Promise<string | null> {
    try {
      const exifObj = piexif.load(await this.toBinaryString(file));
      return Object.keys(exifObj).length === 0 ? null : JSON.stringify(exifObj);
    } catch (error) {
      console.warn('Failed to extract EXIF data:', error);
      return null;
    }
  }

  /** Writes EXIF (from extractExifData) into a JPEG; returns the input unchanged on failure. */
  static async insertExifData(optimizedFile: File, exifDataJson: string): Promise<File> {
    try {
      const exifBytes = piexif.dump(JSON.parse(exifDataJson));
      const withExif = piexif.insert(exifBytes, await this.toBinaryString(optimizedFile));
      return this.fromBinaryString(withExif, optimizedFile.name, optimizedFile.type);
    } catch (error) {
      console.warn('Failed to insert EXIF data:', error);
      return optimizedFile;
    }
  }

  /**
   * Removes the EXIF block (GPS, camera serial) from a JPEG without re-encoding.
   * shortcut: only the EXIF segment goes; XMP location tags survive. Strip XMP too if users report it.
   */
  static async stripJpegExif(file: File): Promise<File | null> {
    try {
      return this.fromBinaryString(piexif.remove(await this.toBinaryString(file)), file.name, file.type);
    } catch {
      return null; // not a JPEG piexif can parse
    }
  }

  /**
   * Determines if processing can be skipped (no compression needed)
   */
  static shouldSkipProcessing(file: File, options: OptimizationOptions): boolean {
    const inputFormat = this.getFormatFromMimeType(file.type);
    const outputFormat = options.format;
    const hasResizeConstraint = typeof options.maxWidthOrHeight === 'number' && options.maxWidthOrHeight > 0;
    const hasSizeLimit = typeof options.maxSizeMB === 'number' && options.maxSizeMB > 0;

    // The untouched original still carries EXIF (GPS, camera serial); only hand it back if the user keeps metadata.
    if (inputFormat !== outputFormat || hasResizeConstraint || hasSizeLimit || !options.preserveExif) {
      return false;
    }

    // Preserve originals when the user requests maximum quality with no resize or file-size target.
    if ((outputFormat === 'jpeg' || outputFormat === 'webp' || outputFormat === 'avif') && options.quality >= 1.0) {
      return true;
    }

    // For PNG: Skip if same format and maximum quality (100%)
    if (outputFormat === 'png' && options.quality >= 1.0) {
      return true;
    }

    return false;
  }

  /**
   * Creates a processed image result without actual processing
   */
  static createUnprocessedResult(file: File, options: OptimizationOptions): ProcessedImage {
    const originalUrl = URL.createObjectURL(file);
    const optimizedUrl = URL.createObjectURL(file); // Create separate URL even for same file

    // Unprocessed URLs created successfully

    return {
      id: crypto.randomUUID(),
      originalFile: file,
      optimizedFile: file, // Same file, no processing
      originalSize: file.size,
      optimizedSize: file.size,
      compressionRatio: 0, // No compression applied
      originalUrl,
      optimizedUrl,
      quality: options.quality,
    };
  }

  /** Browser encoder: jsquash WASM first, a plain canvas encode only if WASM fails. */
  static async selectOptimizationMethod(
    file: File,
    options: OptimizationOptions,
    onProgress?: (progress: number) => void
  ): Promise<File> {
    if (options.format === 'avif') {
      try {
        return await this.avifOptimization(file, options, onProgress);
      } catch (error) {
        console.warn('AVIF encoding failed, falling back to WebP:', error);
        return await this.selectOptimizationMethod(file, { ...options, format: 'webp' }, onProgress);
      }
    }
    try {
      return await this.wasmOptimization(file, options, onProgress);
    } catch (error) {
      console.warn(`WASM ${options.format} encoding failed, falling back to canvas:`, error);
      return await this.canvasOptimization(file, options, onProgress);
    }
  }

  /** Browser encode honouring maxSizeMB the same way the Electron encoder does (quality -8 per step, floor 35). */
  private static async encodeInBrowser(
    file: File,
    options: OptimizationOptions,
    onProgress?: (progress: number) => void
  ): Promise<File> {
    let result = await this.selectOptimizationMethod(file, options, onProgress);
    const maxBytes = options.maxSizeMB ? options.maxSizeMB * 1024 * 1024 : 0;
    const lossy = options.format !== 'png' && !(options.format === 'webp' && options.losslessWebP);
    for (let q = Math.round(options.quality * 100) - 8; lossy && maxBytes && result.size > maxBytes && q >= 35; q -= 8) {
      result = await this.selectOptimizationMethod(file, { ...options, quality: q / 100 }, onProgress);
    }
    return result;
  }

  /**
   * AVIF optimization using jsquash WASM encoder
   * Note: AVIF encoding is slower than other formats but provides better compression
   * Uses simulated progress since encodeAvif doesn't report intermediate progress
   */
  static async avifOptimization(
    file: File,
    options: OptimizationOptions,
    onProgress?: (progress: number) => void
  ): Promise<File> {
    if (onProgress) onProgress(5);

    return new Promise((resolve, reject) => {
      const canvas = document.createElement('canvas');
      const ctx = canvas.getContext('2d');
      const img = new Image();

      const imageUrl = URL.createObjectURL(file);

      img.onload = async () => {
        let progressInterval: ReturnType<typeof setInterval> | null = null;
        let currentProgress = 10;

        try {
          if (onProgress) onProgress(10);

          // Calculate dimensions respecting maxWidthOrHeight
          let { width, height } = img;
          if (options.maxWidthOrHeight) {
            const maxDimension = options.maxWidthOrHeight;
            if (width > maxDimension || height > maxDimension) {
              const ratio = Math.min(maxDimension / width, maxDimension / height);
              width = Math.round(width * ratio);
              height = Math.round(height * ratio);
            }
          }

          canvas.width = width;
          canvas.height = height;

          if (!ctx) {
            reject(new Error('Could not get canvas context'));
            return;
          }

          // Use high-quality rendering settings
          ctx.imageSmoothingEnabled = true;
          ctx.imageSmoothingQuality = 'high';

          // Draw image
          ctx.drawImage(img, 0, 0, width, height);

          if (onProgress) onProgress(15);

          // Yield before extracting raw pixels and running the AVIF encoder.
          await this.yieldToMainThread();

          // Get ImageData for jsquash encoder
          const imageData = ctx.getImageData(0, 0, width, height);

          if (onProgress) onProgress(20);
          currentProgress = 20;

          // AVIF quality: jsquash uses 0-100 scale
          // Speed: 0-10 (higher = faster but lower quality)
          const avifQuality = Math.round(options.quality * 100);
          const speed = options.quality >= 0.9 ? 4 : 6; // Slower for high quality

          console.log(`🖼️ AVIF encoding: ${width}x${height}, quality: ${avifQuality}, speed: ${speed}`);

          // Estimate encoding time based on image size and quality
          // Larger images and higher quality = slower encoding
          const pixels = width * height;
          const estimatedSeconds = Math.max(3, Math.min(30, (pixels / 500000) * (11 - speed)));
          const progressPerInterval = (75 - currentProgress) / (estimatedSeconds * 10); // Update every 100ms

          // Start simulated progress during encoding
          if (onProgress) {
            progressInterval = setInterval(() => {
              currentProgress = Math.min(currentProgress + progressPerInterval, 90);
              onProgress(Math.round(currentProgress));
            }, 100);
          }

          // Encode to AVIF using jsquash
          const avifBuffer = await encodeAvif(imageData, {
            quality: avifQuality,
            speed: speed,
          });

          if (onProgress) onProgress(95);

          // Create File from ArrayBuffer
          const fileName = this.generateFileName(file.name, 'avif');
          const avifFile = new File([avifBuffer], fileName, {
            type: 'image/avif',
          });

          console.log(`✅ AVIF encoded: ${this.formatFileSize(avifFile.size)}`);

          if (onProgress) onProgress(100);
          resolve(avifFile);
        } catch (error) {
          console.error('AVIF encoding failed:', error);
          reject(new Error(`AVIF encoding failed: ${error instanceof Error ? error.message : 'Unknown error'}`));
        } finally {
          if (progressInterval) {
            clearInterval(progressInterval);
            progressInterval = null;
          }
          URL.revokeObjectURL(imageUrl);
        }
      };

      img.onerror = () => {
        URL.revokeObjectURL(imageUrl);
        reject(new Error('Failed to load image for AVIF encoding'));
      };

      img.src = imageUrl;
    });
  }

  /**
   * WASM (jsquash) optimization for JPEG, WebP and PNG.
   *
   * Uses the same near-native encoders as the desktop/Sharp path — mozjpeg for
   * JPEG, libwebp for WebP, and lossless PNG + oxipng — instead of the browser's
   * canvas encoder, which produces noticeably worse quality per byte. AVIF is
   * handled separately by avifOptimization.
   *
   * Throws on failure so the caller can fall back to the canvas/library pipeline.
   */
  static async wasmOptimization(
    file: File,
    options: OptimizationOptions,
    onProgress?: (progress: number) => void
  ): Promise<File> {
    if (options.format !== 'jpeg' && options.format !== 'webp' && options.format !== 'png') {
      throw new Error(`wasmOptimization does not support format: ${options.format}`);
    }

    if (onProgress) onProgress(10);

    const img = await this.loadImageFromFile(file, 'WASM encode');

    let { width, height } = img;
    if (options.maxWidthOrHeight && (width > options.maxWidthOrHeight || height > options.maxWidthOrHeight)) {
      const ratio = Math.min(options.maxWidthOrHeight / width, options.maxWidthOrHeight / height);
      width = Math.round(width * ratio);
      height = Math.round(height * ratio);
    }

    this.assertValidCanvasSize(width, height, 'WASM encode');

    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) {
      throw new Error('Could not get canvas context');
    }

    canvas.width = width;
    canvas.height = height;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';

    // JPEG has no alpha channel — flatten transparency onto white.
    if (options.format === 'jpeg') {
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, width, height);
    }

    ctx.drawImage(img, 0, 0, width, height);

    if (onProgress) onProgress(35);
    await this.yieldToMainThread();

    const imageData = ctx.getImageData(0, 0, width, height);
    if (onProgress) onProgress(45);

    const quality = Math.max(1, Math.min(100, Math.round(options.quality * 100)));

    let buffer: ArrayBuffer;
    if (options.format === 'jpeg') {
      buffer = await encodeJpeg(imageData, {
        quality,
        progressive: options.progressiveJpeg ?? true,
        // 4:4:4 (full colour) at high quality, otherwise let mozjpeg subsample.
        auto_subsample: quality < 85,
        chroma_subsample: quality >= 85 ? 1 : 2
      });
    } else if (options.format === 'webp') {
      buffer = options.losslessWebP
        ? await encodeWebp(imageData, { lossless: 1, quality: 100, method: 6 })
        : await encodeWebp(imageData, { quality, method: 6, alpha_quality: 100, use_sharp_yuv: 1 });
    } else {
      // PNG is lossless: encode then run oxipng to shrink it further.
      const pngBuffer = await encodePng(imageData);
      try {
        buffer = await optimisePng(pngBuffer, { level: 3 });
      } catch (error) {
        console.warn('oxipng optimisation failed, using unoptimised PNG:', error);
        buffer = pngBuffer;
      }
    }

    if (onProgress) onProgress(95);

    const fileName = this.generateFileName(file.name, options.format);
    const optimizedFile = new File([buffer], fileName, {
      type: this.getFileType(options.format)
    });

    console.log(`✅ WASM ${options.format.toUpperCase()} encoded: ${this.formatFileSize(optimizedFile.size)}`);

    if (onProgress) onProgress(100);
    return optimizedFile;
  }

  /** Plain canvas encode: last resort when the WASM encoders fail. */
  static async canvasOptimization(
    file: File,
    options: OptimizationOptions,
    onProgress?: (progress: number) => void
  ): Promise<File> {
    if (onProgress) onProgress(10);
    const img = await this.loadImageFromFile(file, 'Canvas encode');
    if (onProgress) onProgress(30);

    let { width, height } = img;

    if (options.maxWidthOrHeight && (width > options.maxWidthOrHeight || height > options.maxWidthOrHeight)) {
      const maxDimension = options.maxWidthOrHeight;
      const ratio = Math.min(maxDimension / width, maxDimension / height);
      width = Math.round(width * ratio);
      height = Math.round(height * ratio);
    }

    this.assertValidCanvasSize(width, height, 'Canvas encode');

    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');

    if (!ctx) {
      throw new Error('Canvas context not available');
    }

    canvas.width = width;
    canvas.height = height;
    if (onProgress) onProgress(50);

    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, width, height);
    if (onProgress) onProgress(80);

    const targetType = this.getFileType(options.format);
    const blob = await this.canvasToBlobWithTimeout(
      canvas,
      targetType,
      options.quality,
      'Canvas encode'
    );
    const fileName = this.generateFileName(file.name, options.format);
    const compressedFile = this.createFileFromBlob(blob, fileName, targetType);

    if (onProgress) onProgress(100);
    return compressedFile;
  }

  /**
   * Validates a single file for allowed image formats
   * Checks both MIME type and file extension for security
   */
  static validateImageFile(file: File): FileValidationResult {
    return validateImageFileUtil(file);
  }

  /**
   * Validates multiple files and separates valid from invalid ones
   */
  static validateImageFiles(files: File[] | FileList): BatchValidationResult {
    return validateImageFilesUtil(files);
  }

  /**
   * Checks if the file appears to be a real image by attempting to load it
   * This provides additional security against renamed files
   */
  static async verifyImageIntegrity(file: File): Promise<boolean> {
    return verifyImageIntegrityUtil(file);
  }

  static async optimizeImage(
    file: File,
    options: OptimizationOptions,
    onProgress?: (progress: number) => void
  ): Promise<ProcessedImage> {
    try {
      const useElectron = isElectron && !!window.electronAPI?.optimizeImage;
      // EXIF is only offered for JPEG output; a flag left on from an earlier JPEG run must not
      // carry GPS into WebP/PNG/AVIF (Sharp would keep it in Electron).
      options = { ...options, preserveExif: options.preserveExif === true && options.format === 'jpeg' };

      let workingFile = file;
      if (options.cropArea) {
        onProgress?.(2);
        workingFile = await this.cropImage(file, options.cropArea);
        onProgress?.(5);
      }
      const inputFormat = this.getFormatFromMimeType(workingFile.type);

      if (this.shouldSkipProcessing(workingFile, options)) {
        onProgress?.(100);
        return this.createUnprocessedResult(workingFile, options);
      }

      // Sharp keeps EXIF itself in Electron; the browser encoders drop it, so copy it back for JPEG.
      const exifData = !useElectron && options.preserveExif && inputFormat === 'jpeg'
        ? await this.extractExifData(workingFile)
        : null;

      onProgress?.(5);
      const encode = (opts: OptimizationOptions) => useElectron
        ? this.nativeElectronOptimization(workingFile, opts, onProgress)
        : this.encodeInBrowser(workingFile, opts, onProgress);

      let finalFile = await encode(options);

      // Smart PNG conversion (both platforms): a photo converted to PNG can grow several times;
      // keep its own format when PNG is more than 20% larger.
      if (options.format === 'png' && inputFormat !== 'png' && finalFile.size > workingFile.size * 1.2) {
        finalFile = await encode({ ...options, format: inputFormat });
      }

      if (exifData && finalFile.type === 'image/jpeg') {
        finalFile = await this.insertExifData(finalFile, exifData);
      }

      // SAFEGUARD: if the re-encode came out larger in the same format (as actually written, so smart PNG
      // fallbacks count too), keep the original instead. Untouched only when the user keeps metadata: the
      // original still carries EXIF (GPS, camera serial). If a crop was applied we compare against the cropped file.
      const outputFormat = this.getFormatFromMimeType(finalFile.type);
      if (finalFile.size > workingFile.size && inputFormat === outputFormat && !options.cropArea) {
        if (options.preserveExif) {
          finalFile = workingFile;
        } else if (inputFormat === 'jpeg') {
          // Keep the original's size and quality, minus its metadata. If stripping fails, keep the clean re-encode.
          finalFile = (await this.stripJpegExif(workingFile)) ?? finalFile;
        }
      }

      const originalSize = file.size;
      const optimizedSize = finalFile.size;
      // Positive = smaller, negative = the file grew.
      const compressionRatio = ((originalSize - optimizedSize) / originalSize) * 100;

      return {
        id: crypto.randomUUID(),
        originalFile: file,
        optimizedFile: finalFile,
        originalSize,
        optimizedSize,
        compressionRatio,
        originalUrl: URL.createObjectURL(file),
        optimizedUrl: URL.createObjectURL(finalFile),
        quality: options.quality,
        optimizationOptions: { ...options }, // reused when re-optimizing after a crop
      };
    } catch (error) {
      console.error('Image optimization failed:', error);
      throw new Error(`Failed to optimize image: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  static getFileType(format: ImageFormat): string {
    return getFileTypeUtil(format);
  }

  static getFormatFromMimeType(mimeType: string): ImageFormat {
    return getFormatFromMimeTypeUtil(mimeType);
  }

  /**
   * Sanitizes a filename for Google Merchant Center compatibility
   */
  static sanitizeFilename(filename: string): string {
    return sanitizeFilenameUtil(filename);
  }

  static generateFileName(originalName: string, format: ImageFormat): string {
    return generateFileNameUtil(originalName, format);
  }

  static formatFileSize(bytes: number): string {
    return formatFileSizeUtil(bytes);
  }

  static async downloadFile(file: File, filename?: string): Promise<void> {
    const finalFilename = filename || file.name;

    // Use native Electron dialog if available
    if (isElectron && window.electronAPI) {
      const buffer = await file.arrayBuffer();
      const result = await window.electronAPI.saveFile(buffer, finalFilename);
      if (!result.success && !result.canceled) {
        throw new Error(result.error || 'Failed to save file');
      }
      return;
    }

    // Fallback to browser download
    const url = URL.createObjectURL(file);
    const link = document.createElement('a');
    link.href = url;
    link.download = finalFilename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  }

  /**
   * Creates and downloads a ZIP file containing all processed images
   * @param files Array of processed images
   * @param zipFilename Name for the ZIP file (without .zip extension)
   * @param onProgress Optional progress callback
   */
  static async downloadAsZip(
    files: ProcessedImage[],
    zipFilename: string = 'optimized-images',
    onProgress?: (progress: number) => void
  ): Promise<void> {
    if (files.length === 0) {
      throw new Error('No files to download');
    }

    const zip = new JSZip();
    const totalFiles = files.length;
    const usedFilenames = new Set<string>();

    // Add each file to the ZIP
    for (let i = 0; i < files.length; i++) {
      const processedImage = files[i];
      const baseFilename = this.getFinalFilename(processedImage);
      const filename = this.ensureUniqueFilename(baseFilename, usedFilenames);
      usedFilenames.add(filename);

      // Convert file to array buffer
      const arrayBuffer = await processedImage.optimizedFile.arrayBuffer();
      zip.file(filename, arrayBuffer);

      // Update progress
      if (onProgress) {
        onProgress(Math.round(((i + 1) / totalFiles) * 80)); // 80% for adding files
      }
    }

    // Generate ZIP file
    if (onProgress) onProgress(90);

    // Use native Electron dialog if available
    if (isElectron && window.electronAPI) {
      const zipArrayBuffer = await zip.generateAsync({ type: 'arraybuffer' });
      if (onProgress) onProgress(100);
      const result = await window.electronAPI.saveZip(zipArrayBuffer, `${zipFilename}.zip`);
      if (!result.success && !result.canceled) {
        throw new Error(result.error || 'Failed to save ZIP file');
      }
      return;
    }

    // Fallback to browser download
    const zipBlob = await zip.generateAsync({ type: 'blob' });
    if (onProgress) onProgress(100);
    const zipFile = new File([zipBlob], `${zipFilename}.zip`, { type: 'application/zip' });
    await this.downloadFile(zipFile, `${zipFilename}.zip`);
  }

  /**
   * Gets the final filename for a processed image, considering custom naming
   * Applies sanitization for Google Merchant Center compatibility
   * @param processedImage The processed image
   * @returns Final filename with extension (sanitized)
   */
  static getFinalFilename(processedImage: ProcessedImage): string {
    // Extension follows the real bytes: encoders may fall back (AVIF -> WebP, PNG -> original format).
    const extension = this.getExtensionFromFormat(this.getFormatFromMimeType(processedImage.optimizedFile.type));

    let baseName: string;
    if (processedImage.customFilename) {
      // Use custom filename, ensuring it doesn't already have an extension
      baseName = processedImage.customFilename.replace(/\.[^/.]+$/, '');
    } else {
      // Use original filename without extension
      baseName = processedImage.originalFile.name.replace(/\.[^/.]+$/, '');
    }

    const sanitizedName = this.sanitizeFilename(baseName);
    return `${sanitizedName}${extension}`;
  }

  /**
   * Ensures a filename is unique within a set by appending -1, -2, ...
   */
  static ensureUniqueFilename(filename: string, used: Set<string>): string {
    return ensureUniqueFilenameUtil(filename, used);
  }

  /**
   * Gets file extension from format
   */
  static getExtensionFromFormat(format: ImageFormat): string {
    return getExtensionFromFormatUtil(format);
  }

  /**
   * Cleans up blob URLs from processed images to prevent memory leaks
   * @param processedImages Array of processed images to clean up
   */
  /**
   * Cleans up a single processed image's blob URLs
   * @param processedImage The processed image to clean up
   */
  static cleanupProcessedImage(processedImage: ProcessedImage): void {
    if (processedImage.originalUrl) {
      URL.revokeObjectURL(processedImage.originalUrl);
    }
    if (processedImage.optimizedUrl && processedImage.optimizedUrl !== processedImage.originalUrl) {
      URL.revokeObjectURL(processedImage.optimizedUrl);
    }
    const snapshot = processedImage.preCropSnapshot;
    if (snapshot) {
      if (snapshot.originalUrl) {
        URL.revokeObjectURL(snapshot.originalUrl);
      }
      if (snapshot.optimizedUrl && snapshot.optimizedUrl !== snapshot.originalUrl) {
        URL.revokeObjectURL(snapshot.optimizedUrl);
      }
    }
  }

  /**
   * Crops an image to a specific aspect ratio, centered, then resizes to target dimensions
   * Works with any image size - crops with correct aspect ratio and scales to target
   * @param file The image file to crop
   * @param targetWidth Target width in pixels
   * @param targetHeight Target height in pixels
   * @returns A new cropped File at the exact target dimensions
   */
  static async cropImageToSize(file: File, targetWidth: number, targetHeight: number): Promise<File> {
    const safeTargetWidth = Math.max(1, Math.round(targetWidth));
    const safeTargetHeight = Math.max(1, Math.round(targetHeight));
    this.assertValidCanvasSize(safeTargetWidth, safeTargetHeight, 'Batch crop');

    const img = await this.loadImageFromFile(file, 'Batch crop');
    const targetRatio = safeTargetWidth / safeTargetHeight;
    const imageRatio = img.width / img.height;

    let cropX: number, cropY: number, cropWidth: number, cropHeight: number;

    if (imageRatio > targetRatio) {
      cropHeight = img.height;
      cropWidth = cropHeight * targetRatio;
      cropX = (img.width - cropWidth) / 2;
      cropY = 0;
    } else {
      cropWidth = img.width;
      cropHeight = cropWidth / targetRatio;
      cropX = 0;
      cropY = (img.height - cropHeight) / 2;
    }

    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');

    if (!ctx) {
      throw new Error('Could not get canvas context');
    }

    canvas.width = safeTargetWidth;
    canvas.height = safeTargetHeight;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, cropX, cropY, cropWidth, cropHeight, 0, 0, safeTargetWidth, safeTargetHeight);

    const blob = await this.canvasToBlobWithTimeout(
      canvas,
      'image/png',
      1.0,
      'Batch crop'
    );

    const croppedFile = this.createFileFromBlob(blob, file.name, 'image/png');
    console.log(`✂️ Batch crop: ${img.width}x${img.height} → ${safeTargetWidth}x${safeTargetHeight}`);
    return croppedFile;
  }

  /**
   * Crop image with advanced style options (padding, background, shadow, frame, border radius)
   * Similar to CropEditor output but for batch processing
   */
  static async cropImageWithStyles(
    file: File,
    targetWidth: number,
    targetHeight: number,
    styleOptions: {
      padding: number;
      borderRadius: number;
      bgColor: string;
      shadow: 'none' | 'spread' | 'hug' | 'lg';
      frameStyle: FrameStyle;
      borderWidth: number;
      borderColor: string;
    }
  ): Promise<File> {
    const safeTargetWidth = Math.max(1, Math.round(targetWidth));
    const safeTargetHeight = Math.max(1, Math.round(targetHeight));
    const safePadding = Math.max(0, Math.round(styleOptions.padding));
    const safeBorderRadius = Math.max(0, Math.round(styleOptions.borderRadius));
    const safeBorderWidth = Math.max(1, Math.round(styleOptions.borderWidth));

    this.assertValidCanvasSize(safeTargetWidth, safeTargetHeight, 'Styled batch crop');

    const outW = safeTargetWidth;
    const outH = safeTargetHeight;
    const finalW = outW + safePadding * 2;
    const finalH = outH + safePadding * 2;
    this.assertValidCanvasSize(finalW, finalH, 'Styled batch crop');

    const img = await this.loadImageFromFile(file, 'Styled batch crop');
    const targetRatio = outW / outH;
    const imageRatio = img.width / img.height;

    let cropX: number, cropY: number, cropWidth: number, cropHeight: number;

    if (imageRatio > targetRatio) {
      cropHeight = img.height;
      cropWidth = cropHeight * targetRatio;
      cropX = (img.width - cropWidth) / 2;
      cropY = 0;
    } else {
      cropWidth = img.width;
      cropHeight = cropWidth / targetRatio;
      cropX = 0;
      cropY = (img.height - cropHeight) / 2;
    }

    const { bgColor, shadow, frameStyle, borderColor } = styleOptions;
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');

    if (!ctx) {
      throw new Error('Could not get canvas context');
    }

    canvas.width = finalW;
    canvas.height = finalH;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';

    if (bgColor !== 'transparent') {
      ctx.fillStyle = bgColor;
      ctx.fillRect(0, 0, finalW, finalH);
    }

    if (shadow !== 'none') {
      const shadowSizes = {
        spread: { blur: 30, offset: 0, opacity: 0.15, spread: true },
        hug: { blur: 8, offset: 4, opacity: 0.25, spread: false },
        lg: { blur: 40, offset: 15, opacity: 0.35, spread: false },
      };
      const shadowConfig = shadowSizes[shadow];

      ctx.save();
      ctx.shadowColor = `rgba(0, 0, 0, ${shadowConfig.opacity})`;
      ctx.shadowBlur = shadowConfig.blur;
      ctx.shadowOffsetX = 0;
      ctx.shadowOffsetY = shadowConfig.spread ? 0 : shadowConfig.offset;
      ctx.fillStyle = bgColor !== 'transparent' ? bgColor : '#ffffff';

      if (safeBorderRadius > 0) {
        const r = Math.min(safeBorderRadius, outW / 2, outH / 2);
        ctx.beginPath();
        ctx.roundRect(safePadding, safePadding, outW, outH, r);
        ctx.fill();
      } else {
        ctx.fillRect(safePadding, safePadding, outW, outH);
      }
      ctx.restore();
    }

    if (safeBorderRadius > 0) {
      ctx.save();
      const r = Math.min(safeBorderRadius, outW / 2, outH / 2);
      ctx.beginPath();
      ctx.roundRect(safePadding, safePadding, outW, outH, r);
      ctx.clip();
    }

    ctx.drawImage(img, cropX, cropY, cropWidth, cropHeight, safePadding, safePadding, outW, outH);

    if (safeBorderRadius > 0) {
      ctx.restore();
    }

    drawFrame(ctx, frameStyle, safePadding, safePadding, outW, outH, Math.min(safeBorderRadius, outW / 2, outH / 2), safeBorderWidth, borderColor);

    const blob = await this.canvasToBlobWithTimeout(canvas, 'image/png', 1.0, 'Styled batch crop');
    const croppedFile = this.createFileFromBlob(blob, file.name, 'image/png');
    console.log(`✂️ Styled crop: ${img.width}x${img.height} → ${finalW}x${finalH} (with styles)`);
    return croppedFile;
  }

  /**
   * Applies batch renaming to multiple images
   * @param images Array of processed images
   * @param pattern Renaming pattern object
   * @returns Updated array of processed images
   */
  static applyBatchRename(
    images: ProcessedImage[],
    pattern: {
      prefix?: string;
      suffix?: string;
      useNumbering?: boolean;
      startNumber?: number;
      originalName?: boolean;
      customNames?: string[];
    }
  ): ProcessedImage[] {
    return images.map((image, index) => {
      let newName = '';

      if (pattern.customNames && pattern.customNames[index]) {
        // Individual custom names mode
        newName = pattern.customNames[index].trim();
      } else if (pattern.originalName) {
        // Simple mode: Keep original names unchanged
        newName = image.originalFile.name.replace(/\.[^/.]+$/, '');
      } else if (pattern.useNumbering) {
        // Numbered mode: Use prefix (baseName) + number
        if (pattern.prefix) {
          newName += pattern.prefix;
        }
        const number = (pattern.startNumber || 1) + index;
        newName += `_${number.toString().padStart(3, '0')}`;
      } else {
        // Custom mode: prefix + original name + suffix
        const originalName = image.originalFile.name.replace(/\.[^/.]+$/, '');

        if (pattern.prefix && pattern.suffix) {
          // Both prefix and suffix: prefix + original name + suffix
          newName = pattern.prefix + originalName + pattern.suffix;
        } else if (pattern.prefix) {
          // Only prefix: prefix + original name
          newName = pattern.prefix + originalName;
        } else if (pattern.suffix) {
          // Only suffix: original name + suffix
          newName = originalName + pattern.suffix;
        } else {
          // Neither prefix nor suffix: keep original name
          newName = originalName;
        }
      }

      // Fallback to original name if somehow empty
      if (!newName) {
        newName = image.originalFile.name.replace(/\.[^/.]+$/, '');
      }

      return {
        ...image,
        customFilename: newName
      };
    });
  }
}
