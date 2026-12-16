import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'

import { base64ToBytes, bytesToBase64, sha256Hex } from '@/mcp/encoding'

describe('asset encoding', () => {
  it.each([true, false])(
    'round trips subarrays across chunk boundaries with native APIs %s',
    (native) => {
      const bytes = Uint8Array.from({ length: 65600 }, (_, index) => index).subarray(1, -3)
      if (!native) {
        class LegacyBytes extends Uint8Array {}
        Object.defineProperty(LegacyBytes, 'fromBase64', { value: undefined })
        Object.defineProperty(bytes, 'toBase64', { value: undefined })
        vi.stubGlobal('Uint8Array', LegacyBytes)
      }
      try {
        const base64 = bytesToBase64(bytes)
        expect(base64).toBe(Buffer.from(bytes).toString('base64'))
        expect(Buffer.from(base64ToBytes(base64)).equals(bytes)).toBe(true)
        expect(() => base64ToBytes('A')).toThrow()
        expect(() => base64ToBytes('AA?!')).toThrow()
      } finally {
        vi.unstubAllGlobals()
      }
    }
  )

  it('hashes exactly the visible range of shared and ordinary buffers', async () => {
    for (const buffer of [new ArrayBuffer(8), new SharedArrayBuffer(8)]) {
      const bytes = new Uint8Array(buffer)
      bytes.set([255, 0, 1, 2, 3, 4, 5, 254])
      const slice = bytes.subarray(1, -1)
      await expect(sha256Hex(slice)).resolves.toBe(createHash('sha256').update(slice).digest('hex'))
    }
  })
})
