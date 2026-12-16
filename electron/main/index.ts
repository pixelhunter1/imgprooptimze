import { app, BrowserWindow, shell, ipcMain, dialog } from 'electron'
import { join } from 'path'
import { electronApp, optimizer, is } from '@electron-toolkit/utils'
import { writeFile } from 'fs/promises'
import { createMenu } from './menu'
import { encodeImage } from './imagePipeline.ts'
import type { EncodeOptions } from '../../src/types/optimization.ts'

let mainWindow: BrowserWindow | null = null

const MAX_INPUT_BYTES = 500 * 1024 * 1024
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024 * 1024
const ALLOWED_FORMATS = new Set(['webp', 'jpeg', 'png', 'avif'])
const ALLOWED_KERNELS = new Set([undefined, 'lanczos3', 'lanczos2', 'mitchell', 'cubic'])
const ALLOWED_CHROMA = new Set([undefined, 'auto', '4:4:4', '4:2:0'])

function assertArrayBuffer(value: unknown, label: string, maxBytes: number): ArrayBuffer {
  if (!(value instanceof ArrayBuffer)) {
    throw new Error(`${label} must be an ArrayBuffer`)
  }
  if (value.byteLength === 0) {
    throw new Error(`${label} is empty`)
  }
  if (value.byteLength > maxBytes) {
    throw new Error(`${label} exceeds maximum size of ${Math.round(maxBytes / 1024 / 1024)} MB`)
  }
  return value
}

function assertSafeFileName(name: unknown): string {
  if (typeof name !== 'string' || name.length === 0 || name.length > 255) {
    throw new Error('Invalid file name')
  }
  if (name.includes('/') || name.includes('\\') || name.includes('\0')) {
    throw new Error('File name contains invalid characters')
  }
  return name
}

type OptimizeImageRequest = {
  buffer: ArrayBuffer
  fileName: string
  mimeType: string
  options: EncodeOptions
}

type OptimizeImageResponse = {
  success: boolean
  buffer?: ArrayBuffer
  mimeType?: string
  width?: number
  height?: number
  error?: string
}

function toArrayBuffer(buffer: Buffer): ArrayBuffer {
  return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) as ArrayBuffer
}

function getTargetMimeType(format: OptimizeImageRequest['options']['format']): string {
  switch (format) {
    case 'jpeg':
      return 'image/jpeg'
    case 'png':
      return 'image/png'
    case 'webp':
      return 'image/webp'
    case 'avif':
      return 'image/avif'
    default:
      throw new Error(`Unsupported format: ${format}`)
  }
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 800,
    minHeight: 600,
    show: false,
    autoHideMenuBar: false,
    titleBarStyle: 'default',
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false
    }
  })

  mainWindow.on('ready-to-show', () => {
    mainWindow?.show()
  })

  // Only real web/mail links leave the app; never file:// (e.g. a dropped image) or custom schemes.
  const openIfSafe = (url: string): void => {
    if (/^(https:|mailto:)/i.test(url)) shell.openExternal(url)
  }
  mainWindow.webContents.setWindowOpenHandler((details) => {
    openIfSafe(details.url)
    return { action: 'deny' }
  })
  // The window only ever shows the app itself.
  mainWindow.webContents.on('will-navigate', (event, url) => {
    event.preventDefault()
    openIfSafe(url)
  })

  // Load the app
  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

// IPC Handlers for native file operations
ipcMain.handle('save-file', async (_event, buffer: ArrayBuffer, defaultName: string) => {
  const parentWindow = mainWindow ?? BrowserWindow.getFocusedWindow()
  if (!parentWindow) {
    return { success: false, error: 'No window available' }
  }
  try {
    assertArrayBuffer(buffer, 'File buffer', MAX_OUTPUT_BYTES)
    defaultName = assertSafeFileName(defaultName)
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) }
  }
  const result = await dialog.showSaveDialog(parentWindow, {
    title: 'Guardar Imagem',
    defaultPath: defaultName,
    filters: [
      { name: 'Imagens', extensions: ['png', 'jpg', 'jpeg', 'webp', 'avif'] },
      { name: 'Todos os ficheiros', extensions: ['*'] }
    ]
  })

  if (result.canceled || !result.filePath) {
    return { success: false, canceled: true }
  }

  try {
    await writeFile(result.filePath, Buffer.from(buffer))
    return { success: true, filePath: result.filePath }
  } catch (error) {
    console.error('Error saving file:', error)
    return { success: false, error: String(error) }
  }
})

ipcMain.handle('save-zip', async (_event, buffer: ArrayBuffer, defaultName: string) => {
  const parentWindow = mainWindow ?? BrowserWindow.getFocusedWindow()
  if (!parentWindow) {
    return { success: false, error: 'No window available' }
  }
  try {
    assertArrayBuffer(buffer, 'ZIP buffer', MAX_OUTPUT_BYTES)
    defaultName = assertSafeFileName(defaultName)
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) }
  }
  const result = await dialog.showSaveDialog(parentWindow, {
    title: 'Guardar ZIP',
    defaultPath: defaultName,
    filters: [
      { name: 'Arquivo ZIP', extensions: ['zip'] },
      { name: 'Todos os ficheiros', extensions: ['*'] }
    ]
  })

  if (result.canceled || !result.filePath) {
    return { success: false, canceled: true }
  }

  try {
    await writeFile(result.filePath, Buffer.from(buffer))
    return { success: true, filePath: result.filePath }
  } catch (error) {
    console.error('Error saving ZIP:', error)
    return { success: false, error: String(error) }
  }
})

ipcMain.handle('optimize-image', async (_event, payload: OptimizeImageRequest): Promise<OptimizeImageResponse> => {
  try {
    if (!payload || typeof payload !== 'object') {
      throw new Error('Invalid payload')
    }
    assertArrayBuffer(payload.buffer, 'Image buffer', MAX_INPUT_BYTES)
    if (!payload.options || !ALLOWED_FORMATS.has(payload.options.format)) {
      throw new Error(`Unsupported format: ${payload.options?.format}`)
    }
    if (typeof payload.options.quality !== 'number' || payload.options.quality <= 0 || payload.options.quality > 1) {
      throw new Error('Quality must be in (0, 1]')
    }
    if (
      payload.options.maxWidthOrHeight !== undefined &&
      (!Number.isFinite(payload.options.maxWidthOrHeight) ||
        payload.options.maxWidthOrHeight <= 0 ||
        payload.options.maxWidthOrHeight > 32000)
    ) {
      throw new Error('maxWidthOrHeight out of range')
    }
    if (!ALLOWED_KERNELS.has(payload.options.resizeKernel) || !ALLOWED_CHROMA.has(payload.options.chroma)) {
      throw new Error('Unsupported resize kernel or chroma mode')
    }
    const result = await encodeImage(Buffer.from(payload.buffer), payload.options)

    return {
      success: true,
      buffer: toArrayBuffer(result.data),
      mimeType: getTargetMimeType(payload.options.format),
      width: result.info.width,
      height: result.info.height
    }
  } catch (error) {
    console.error('Error optimizing image:', error)
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error)
    }
  }
})

ipcMain.handle('get-app-version', () => {
  return app.getVersion()
})

// App lifecycle
app.whenReady().then(() => {
  // Set app user model id for windows
  electronApp.setAppUserModelId('com.imgoptimizerpro.app')

  // Default open or close DevTools by F12 in development
  // and ignore CommandOrControl + R in production.
  app.on('browser-window-created', (_, window) => {
    optimizer.watchWindowShortcuts(window)
  })

  createWindow()
  createMenu()

  app.on('activate', function () {
    // On macOS it's common to re-create a window in the app when the
    // dock icon is clicked and there are no other windows open.
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

// Quit when all windows are closed, except on macOS.
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})
