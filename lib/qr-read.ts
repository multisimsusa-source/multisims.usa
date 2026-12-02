/**
 * Reads the QR codes in an image, in the browser, before it is saved as one SIM's QR code.
 * One eSIM image holds one QR code with its activation code ("LPA:1$..."). A page of the
 * carrier's file holds several, a screenshot of something else holds none: both are caught
 * here so they are never saved as a SIM's QR (MS-10051, 2 Dec).
 */
import jsQR from "jsqr"

export type QrReading = { codes: string[] }
export type QrVerdict = "one" | "several" | "none"

const MAX_SIDE = 1600
const MAX_CODES = 8

function loadImage(file: File): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file)
    const img = new Image()
    img.onload = () => {
      URL.revokeObjectURL(url)
      resolve(img)
    }
    img.onerror = () => {
      URL.revokeObjectURL(url)
      reject(new Error("unreadable image"))
    }
    img.src = url
  })
}

export async function readQrCodes(file: File): Promise<QrReading> {
  let img: HTMLImageElement
  try {
    img = await loadImage(file)
  } catch {
    return { codes: [] }
  }
  const scale = Math.min(1, MAX_SIDE / Math.max(img.naturalWidth, img.naturalHeight))
  const width = Math.max(1, Math.round(img.naturalWidth * scale))
  const height = Math.max(1, Math.round(img.naturalHeight * scale))
  const canvas = document.createElement("canvas")
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext("2d", { willReadFrequently: true })
  if (!ctx) return { codes: [] }
  ctx.fillStyle = "#ffffff"
  ctx.fillRect(0, 0, width, height)
  ctx.drawImage(img, 0, 0, width, height)

  // jsQR reads one code per call, and on a page with several codes it often reads none at all.
  // So the whole image is read, then windows about the size of one code, and the distinct
  // codes are counted (a real MS-10051 page: 4 codes in under a second).
  const data = ctx.getImageData(0, 0, width, height).data
  const codes = new Set<string>()
  const whole = jsQR(data, width, height, { inversionAttempts: "attemptBoth" })
  if (whole) codes.add(whole.data.trim())
  for (const frac of [0.5, 0.34]) {
    const win = Math.round(Math.min(width, height) * frac)
    const step = Math.max(1, Math.round(win / 2))
    if (win < 60) continue
    for (let y = 0; y < height; y += step) {
      for (let x = 0; x < width; x += step) {
        const cw = Math.min(win, width - x)
        const ch = Math.min(win, height - y)
        if (cw < win / 2 || ch < win / 2) continue
        const crop = new Uint8ClampedArray(cw * ch * 4)
        for (let r = 0; r < ch; r++) crop.set(data.subarray(((y + r) * width + x) * 4, ((y + r) * width + x + cw) * 4), r * cw * 4)
        const found = jsQR(crop, cw, ch, { inversionAttempts: "dontInvert" })
        if (found?.data.trim()) codes.add(found.data.trim())
        if (codes.size >= MAX_CODES) return { codes: [...codes] }
      }
    }
  }
  return { codes: [...codes] }
}

export function verdict(reading: QrReading): QrVerdict {
  if (reading.codes.length > 1) return "several"
  return reading.codes.length === 1 ? "one" : "none"
}

/** An eSIM activation code: LPA:1$<SM-DP+ address>$<matching ID>. */
export function isEsimCode(code: string) {
  return /^LPA:1\$[^$\s]+\$/i.test(code.trim())
}
