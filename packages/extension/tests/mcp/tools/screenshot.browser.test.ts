import { MCP_GET_SCREENSHOT_TIMEOUT_MS } from '@tempad-dev/shared'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ensureAssetUploaded } from '@/mcp/assets'
import { cropPngWithCanvas, handleGetScreenshot } from '@/mcp/tools/screenshot'

vi.mock('@/mcp/assets', () => ({ ensureAssetUploaded: vi.fn() }))

function canvasToPng(canvas: HTMLCanvasElement): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(async (blob) => {
      if (!blob) {
        reject(new Error('Could not encode test PNG.'))
        return
      }
      resolve(new Uint8Array(await blob.arrayBuffer()))
    }, 'image/png')
  })
}

describe('screenshot export in a background tab', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.clearAllMocks()
  })

  it('reports the visibility at the export deadline and discards the late PNG', async () => {
    vi.useFakeTimers()
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    const pending = Promise.withResolvers<Uint8Array>()
    const node = { exportAsync: vi.fn(() => pending.promise) } as unknown as SceneNode
    const request = expect(handleGetScreenshot(node)).rejects.toThrow(/Figma tab was hidden/)
    visibility.mockReturnValue('hidden')
    await vi.advanceTimersByTimeAsync(MCP_GET_SCREENSHOT_TIMEOUT_MS - 1)
    await request
    pending.resolve(new Uint8Array(24))
    await vi.advanceTimersByTimeAsync(0)
    expect(node.exportAsync).toHaveBeenCalledOnce()
    expect(ensureAssetUploaded).not.toHaveBeenCalled()
  })

  it('allows a working background export and identifies a subsequent upload timeout', async () => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    const bytes = await canvasToPng(document.createElement('canvas'))
    vi.useFakeTimers()
    const slowExport = Promise.withResolvers<Uint8Array>()
    const exportAsync = vi.fn<() => Promise<Uint8Array>>().mockReturnValueOnce(slowExport.promise)
    const node = { exportAsync } as unknown as SceneNode
    const asset = {
      hash: 'a'.repeat(64),
      url: 'https://example.com/test.png',
      mimeType: 'image/png',
      size: bytes.length
    }
    vi.mocked(ensureAssetUploaded).mockResolvedValueOnce(asset)
    const background = expect(handleGetScreenshot(node)).resolves.toMatchObject({ asset })
    await vi.advanceTimersByTimeAsync(59_999)
    slowExport.resolve(bytes)
    await background

    const pending = Promise.withResolvers<Uint8Array>()
    exportAsync.mockReturnValueOnce(pending.promise)
    vi.mocked(ensureAssetUploaded).mockImplementationOnce(() => new Promise(() => {}))
    const request = expect(handleGetScreenshot(node)).rejects.toThrow(
      /Screenshot asset upload timed out/
    )
    const exportTime = MCP_GET_SCREENSHOT_TIMEOUT_MS / 2
    await vi.advanceTimersByTimeAsync(exportTime)
    pending.resolve(bytes)
    await vi.advanceTimersByTimeAsync(MCP_GET_SCREENSHOT_TIMEOUT_MS - exportTime - 1)
    await request
  })
})

describe('mcp/tools/screenshot browser crop', () => {
  it('decodes, crops, and re-encodes the exact requested PNG region', async () => {
    const source = document.createElement('canvas')
    source.width = 4
    source.height = 2
    const sourceContext = source.getContext('2d')
    if (!sourceContext) throw new Error('Expected source canvas context.')
    sourceContext.fillStyle = '#ff0000'
    sourceContext.fillRect(0, 0, 2, 2)
    sourceContext.fillStyle = '#0000ff'
    sourceContext.fillRect(2, 0, 2, 2)

    const croppedBytes = await cropPngWithCanvas(await canvasToPng(source), {
      x: 2,
      y: 0,
      width: 2,
      height: 2
    })
    const bitmap = await createImageBitmap(
      new Blob([croppedBytes.slice().buffer], { type: 'image/png' })
    )

    try {
      expect(bitmap.width).toBe(2)
      expect(bitmap.height).toBe(2)
      const output = document.createElement('canvas')
      output.width = 2
      output.height = 2
      const outputContext = output.getContext('2d')
      if (!outputContext) throw new Error('Expected output canvas context.')
      outputContext.drawImage(bitmap, 0, 0)
      expect([...outputContext.getImageData(0, 0, 1, 1).data]).toEqual([0, 0, 255, 255])
    } finally {
      bitmap.close()
    }
  })
})
