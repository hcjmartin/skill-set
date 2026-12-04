const ESC = 0x1b
const BEL = 0x07

/**
 * Removes ANSI escape sequences (CSI, OSC and other string sequences, two-byte escapes)
 * and C0/C1 controls from captured terminal output. Newlines survive.
 */
export function stripTerminalSequences(value: string): string {
  let plain = ''
  for (let index = 0; index < value.length; index++) {
    const codePoint = value.codePointAt(index)!
    if (codePoint === ESC) {
      index = skipEscape(value, index)
      continue
    }
    if (codePoint <= 0x1f || (codePoint >= 0x7f && codePoint <= 0x9f)) {
      if (codePoint === 0x0a) plain += '\n'
      continue
    }
    plain += value[index]!
  }
  return plain
}

/** Like {@link stripTerminalSequences}, but for one-line labels: line breaks and tabs become spaces. */
export function terminalLabel(value: string): string {
  return stripTerminalSequences(value.replace(/[\t\n\v\f]/g, ' ')).replace(/ {2,}/g, ' ').trim()
}

/** Returns the index of the last code unit of the escape sequence starting at `start`. */
function skipEscape(value: string, start: number): number {
  const introducer = value.codePointAt(start + 1)
  if (introducer === undefined) return start
  // CSI: ESC [ params... final byte (0x40-0x7e).
  if (introducer === 0x5b) {
    let index = start + 2
    while (index < value.length) {
      const final = value.codePointAt(index)!
      if (final >= 0x40 && final <= 0x7e) return index
      index++
    }
    return value.length
  }
  // OSC, DCS, SOS, PM, APC: ESC ] P X ^ _ ... terminated by BEL or ST (ESC \).
  if (introducer === 0x5d || introducer === 0x50 || introducer === 0x58 || introducer === 0x5e || introducer === 0x5f) {
    let index = start + 2
    while (index < value.length) {
      const code = value.codePointAt(index)!
      if (code === BEL) return index
      if (code === ESC && value.codePointAt(index + 1) === 0x5c) return index + 1
      index++
    }
    return value.length
  }
  // Other escapes: optional intermediates (0x20-0x2f) then a final byte, e.g. ESC c, ESC 7, ESC ( B.
  let index = start + 1
  while (index < value.length && value.codePointAt(index)! >= 0x20 && value.codePointAt(index)! <= 0x2f) index++
  const final = value.codePointAt(index)
  return final !== undefined && final >= 0x30 && final <= 0x7e ? index : index - 1
}
