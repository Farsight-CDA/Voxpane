const header = 44
const second = 16000 * 2 // 16 kHz mono PCM16
const part = 5 * 60 * second
const search = 30 * second
const frame = second / 10

export function isLong(base64: string) {
  return base64.length * 3 / 4 > header + part
}

function wav(pcm: Buffer) {
  const head = Buffer.alloc(header)
  head.write("RIFF", 0)
  head.writeUInt32LE(header - 8 + pcm.length, 4)
  head.write("WAVEfmt ", 8)
  head.writeUInt32LE(16, 16)
  head.writeUInt16LE(1, 20)
  head.writeUInt16LE(1, 22)
  head.writeUInt32LE(second / 2, 24)
  head.writeUInt32LE(second, 28)
  head.writeUInt16LE(2, 32)
  head.writeUInt16LE(16, 34)
  head.write("data", 36)
  head.writeUInt32LE(pcm.length, 40)
  return Buffer.concat([head, pcm])
}

export const placeholder = wav(Buffer.alloc(frame)).toString("base64")

// Models limit the size of a request. Split at the quietest moment of the
// last 30 seconds of each part to avoid cutting words.
export function segments(file: Buffer) {
  if (file.toString("latin1", 0, 4) !== "RIFF" || file.toString("latin1", 36, 40) !== "data") throw Error("Unsupported recording")
  const pcm = file.subarray(header)
  const parts = []
  let start = 0
  while (pcm.length - start > part) {
    let cut = start + part
    let quietest = Infinity
    for (let offset = start + part - search; offset < start + part; offset += frame) {
      let energy = 0
      for (let i = offset; i < offset + frame; i += 2) energy += pcm.readInt16LE(i) ** 2
      if (energy < quietest) [quietest, cut] = [energy, offset + frame / 2]
    }
    parts.push(wav(pcm.subarray(start, cut)))
    start = cut
  }
  parts.push(wav(pcm.subarray(start)))
  return parts
}
