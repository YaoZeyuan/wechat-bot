const JPEG_FRAMES = new Set([192, 193, 194, 195, 197, 198, 199, 201, 202, 203, 205, 206, 207])

export function rasterDimensions(data: Buffer, mime: string): [number, number] | undefined {
  switch (mime) {
    case 'image/png':
      if (data.length >= 24) return [data.readUInt32BE(16), data.readUInt32BE(20)]
      break
    case 'image/gif':
      if (data.length >= 10) return [data.readUInt16LE(6), data.readUInt16LE(8)]
      break
    case 'image/bmp':
      if (data.length >= 26) return [Math.abs(data.readInt32LE(18)), Math.abs(data.readInt32LE(22))]
      break
    case 'image/jpeg':
      for (let offset = 2; offset < data.length - 8 && data[offset] === 255;) {
        while (data[offset] === 255) offset++
        const marker = data[offset++]
        if ([217, 218].includes(marker) || offset + 2 > data.length) break
        const size = data.readUInt16BE(offset)
        if (size < 2 || offset + size > data.length) break
        if (JPEG_FRAMES.has(marker) && size >= 8) return [data.readUInt16BE(offset + 5), data.readUInt16BE(offset + 3)]
        offset += size
      }
      break
    case 'image/webp': {
      const codec = data.toString('ascii', 12, 16)
      if (codec === 'VP8X' && data.length >= 30) {
        return [data.readUIntLE(24, 3) + 1, data.readUIntLE(27, 3) + 1]
      }
      if (codec === 'VP8L' && data.length >= 25 && data[20] === 0x2f) {
        const dimensions = data.readUInt32LE(21)
        return [(dimensions & 0x3fff) + 1, ((dimensions >>> 14) & 0x3fff) + 1]
      }
      if (codec === 'VP8 ' && data.length >= 30
          && data.subarray(23, 26).equals(Buffer.from([0x9d, 1, 0x2a]))) {
        return [data.readUInt16LE(26) & 0x3fff, data.readUInt16LE(28) & 0x3fff]
      }
      break
    }
  }
}
