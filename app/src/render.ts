// Draws Thai text on a phone-side canvas and turns it into image tiles for the G2.
//
// Why: the glasses render text with one firmware font, and characters missing
// from it are silently dropped. Thai is not listed as supported, so we draw Thai
// ourselves with the phone's fonts (which shape vowels and tone marks correctly)
// and send pixels. The SDK takes raw 8-bit grey, one byte per pixel, and
// converts it to the display's 4-bit greyscale.
//
// Only the Thai body is sent as pixels. The status line (header) and the gesture
// hints (footer) are symbols + English, which the firmware font has, so they are
// native text containers: updated instantly, with no image upload per timer tick.
// The body band (576 x 228) is 4 image tiles of 288 x 114.

export const SCREEN_W = 576
export const SCREEN_H = 288
export const HEADER_H = 32
export const FOOTER_H = 28
export const BODY_Y = HEADER_H
export const BODY_H = SCREEN_H - HEADER_H - FOOTER_H
export const TILE_W = 288
export const TILE_H = BODY_H / 2

// Google Sans is bundled (see index.html @font-face); the rest are fallbacks for glyphs it lacks.
const THAI_FONTS = '"Google Sans", "Noto Sans Thai", "Sukhumvit Set", "Thonburi", "Leelawadee UI", "Tahoma", sans-serif'

/** Canvas text never triggers a web-font download, so load Google Sans before the first draw. */
export async function loadFonts(): Promise<void> {
  if (typeof document === 'undefined' || !document.fonts) return
  // The sample text covers the Thai and Latin subsets, so both files are fetched.
  try { await document.fonts.load(`${BODY_PX}px "Google Sans"`, 'กa') } catch { /* system fonts */ }
}
export const BODY_PX = 26
export const LINE_H = 38 // Thai needs room above and below for vowels and tone marks
const HEADER_PX = 18
const FOOTER_PX = 16
export const LINES_PER_PAGE = Math.floor(BODY_H / LINE_H)

export interface ScreenModel {
  header: string
  lines: string[] // already wrapped body lines for this page
  footer: string
}

export interface Tile {
  x: number
  y: number
  pixels: Uint8Array
}

type Ctx = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D

function segmenter(granularity: 'word' | 'grapheme'): ((s: string) => string[]) {
  const Seg = (Intl as unknown as { Segmenter?: new (l: string, o: object) => { segment(s: string): Iterable<{ segment: string }> } }).Segmenter
  if (!Seg) return s => Array.from(s) // old engines: fall back to code points
  const seg = new Seg('th', { granularity })
  return s => Array.from(seg.segment(s), part => part.segment)
}
const words = segmenter('word')
const graphemes = segmenter('grapheme')

/** Wrap Thai (no spaces between words) on word boundaries using Intl.Segmenter. */
export function wrapText(ctx: Ctx, text: string, maxWidth: number, px = BODY_PX): string[] {
  ctx.font = `${px}px ${THAI_FONTS}`
  const out: string[] = []
  for (const paragraph of text.replace(/\r/g, '').split('\n')) {
    let line = ''
    const push = () => { out.push(line.trimEnd()); line = '' }
    for (const word of words(paragraph)) {
      const candidate = line + word
      if (ctx.measureText(candidate).width <= maxWidth) { line = candidate; continue }
      if (line.trim()) push()
      if (ctx.measureText(word).width <= maxWidth) { line = word.trimStart(); continue }
      // A single "word" wider than the line (URLs, long numbers): break by grapheme.
      for (const g of graphemes(word)) {
        if (ctx.measureText(line + g).width > maxWidth && line) push()
        line += g
      }
    }
    push()
  }
  while (out.length > 1 && out[out.length - 1] === '') out.pop()
  return out
}

export function paginate(lines: string[], perPage = LINES_PER_PAGE): string[][] {
  if (!lines.length) return [[]]
  const pages: string[][] = []
  for (let i = 0; i < lines.length; i += perPage) pages.push(lines.slice(i, i + perPage))
  return pages
}

/**
 * Draw the whole 576 x 288 screen and return 8-bit grey pixels (one byte per pixel).
 * The header and footer are drawn only so the phone preview looks like the glasses; the glasses
 * get them as text, and splitTiles sends the body band alone.
 */
export function renderGray(ctx: Ctx, model: ScreenModel): Uint8Array {
  ctx.fillStyle = '#000'
  ctx.fillRect(0, 0, SCREEN_W, SCREEN_H)
  ctx.textBaseline = 'alphabetic'

  ctx.fillStyle = '#9a9a9a'
  ctx.font = `${HEADER_PX}px ${THAI_FONTS}`
  ctx.fillText(model.header, 8, 22)

  ctx.fillStyle = '#fff'
  ctx.font = `${BODY_PX}px ${THAI_FONTS}`
  model.lines.slice(0, LINES_PER_PAGE).forEach((line, i) => {
    ctx.fillText(line, 10, BODY_Y + LINE_H * i + BODY_PX + 2)
  })

  ctx.fillStyle = '#9a9a9a'
  ctx.font = `${FOOTER_PX}px ${THAI_FONTS}`
  ctx.fillText(model.footer, 8, SCREEN_H - 8)

  const rgba = ctx.getImageData(0, 0, SCREEN_W, SCREEN_H).data
  const gray = new Uint8Array(SCREEN_W * SCREEN_H)
  for (let i = 0; i < gray.length; i++) {
    // Luma from RGB so antialiased edges keep their in-between levels.
    gray[i] = (rgba[i * 4] * 77 + rgba[i * 4 + 1] * 150 + rgba[i * 4 + 2] * 29) >> 8
  }
  return gray
}

/** Split the body band into four 288 x 114 tiles: top-left, top-right, bottom-left, bottom-right. */
export function splitTiles(gray: Uint8Array): Tile[] {
  if (gray.length !== SCREEN_W * SCREEN_H) throw new Error('bad screen buffer size')
  const tiles: Tile[] = []
  for (let y = BODY_Y; y < BODY_Y + BODY_H; y += TILE_H) {
    for (let x = 0; x < SCREEN_W; x += TILE_W) {
      const pixels = new Uint8Array(TILE_W * TILE_H)
      for (let row = 0; row < TILE_H; row++) {
        const start = (y + row) * SCREEN_W + x
        pixels.set(gray.subarray(start, start + TILE_W), row * TILE_W)
      }
      tiles.push({ x, y, pixels })
    }
  }
  return tiles
}

export function samePixels(a: Uint8Array | undefined, b: Uint8Array): boolean {
  if (!a || a.length !== b.length) return false
  for (let i = 0; i < b.length; i++) if (a[i] !== b[i]) return false
  return true
}
