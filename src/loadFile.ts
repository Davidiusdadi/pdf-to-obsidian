import fs from 'node:fs'
import path from 'node:path'
import sharp from 'sharp'
import { getPdfPageCount } from './getPdfPageCount.js'
import { slicePdfToTemp } from './qpdf.js'
import { pdfPage2Image } from './pdfPage2Image.js'

/**
 * Discriminated union describing any OCR input source.
 * The loading stage knows how to resolve any of these into a sequence of pages.
 */
export type InputSource =
	| { type: 'pdf'; path: string }
	| { type: 'image'; path: string }
	| { type: 'image-sequence'; files: string[] }

/** A page materialized as a JPEG buffer with dimensions. */
export interface LoadedPage {
	pageIndex: number
	jpegBuffer: Buffer
	widthPx: number
	heightPx: number
}

/** Image scaling controls applied during page loading. */
export interface ImageLoadOptions {
	/** PDF render DPI (default: 200). Lower = smaller image, faster OCR. 150 is the floor for legible text. */
	dpi?: number
	/** Cap longest image edge to this many pixels (downscale only, never upscale). Default: undefined (no cap). */
	maxDimensionPx?: number
}

/**
 * Detect the input source type from a path or glob pattern.
 * - `*.pdf` → pdf
 * - `*.{jpg,jpeg,png}` (single, no glob chars) → image
 * - Pattern with glob chars (`*`, `?`, `[`) → image-sequence (resolves matches)
 */
export function resolveInputSource(input: string): InputSource {
	const isGlob = /[*?[\]]/.test(input)
	if (isGlob) {
		const files = (fs.globSync(input) as string[]).filter((f) => /\.(jpg|jpeg|png)$/i.test(f)).sort()
		if (files.length === 0) throw new Error(`No images matched glob: ${input}`)
		return { type: 'image-sequence', files }
	}
	if (fs.existsSync(input) && fs.statSync(input).isDirectory()) {
		const files = fs.readdirSync(input).filter((f) => /\.(jpg|jpeg|png)$/i.test(f)).sort().map((f) => path.join(input, f))
		if (files.length === 0) throw new Error(`Directory has no images: ${input}`)
		return { type: 'image-sequence', files }
	}
	const ext = path.extname(input).toLowerCase()
	if (ext === '.pdf') return { type: 'pdf', path: input }
	if (['.jpg', '.jpeg', '.png'].includes(ext)) return { type: 'image', path: input }
	throw new Error(`Unsupported input: ${input} (expected .pdf, .jpg, .jpeg, .png, directory, or glob pattern)`)
}

/** Number of pages produced by a source. */
export function getSourcePageCount(source: InputSource): number {
	switch (source.type) {
		case 'pdf':
			return getPdfPageCount(source.path)
		case 'image':
			return 1
		case 'image-sequence':
			return source.files.length
	}
}

/**
 * Materialize a single page from any source as a JPEG buffer.
 * For PDFs, rasterizes via pdftoppm at the configured DPI (default 200).
 * For images, reads the file directly (re-encoded as JPEG if needed via sharp).
 * If `maxDimensionPx` is set, the longest edge is downscaled to fit (never upscaled).
 */
export async function loadPage(source: InputSource, pageIndex: number, opts: ImageLoadOptions = {}): Promise<LoadedPage> {
	let buf = await readPageBuffer(source, pageIndex, opts)
	let meta = await sharp(buf).metadata()
	let widthPx = meta.width ?? 0
	let heightPx = meta.height ?? 0
	if (!widthPx || !heightPx) throw new Error(`Could not read dimensions for page ${pageIndex} of ${describeSource(source)}`)

	if (opts.maxDimensionPx && Math.max(widthPx, heightPx) > opts.maxDimensionPx) {
		const resized = await sharp(buf).resize({ width: opts.maxDimensionPx, height: opts.maxDimensionPx, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 95 }).toBuffer()
		const newMeta = await sharp(resized).metadata()
		buf = resized
		widthPx = newMeta.width ?? widthPx
		heightPx = newMeta.height ?? heightPx
	}

	return { pageIndex, jpegBuffer: buf, widthPx, heightPx }
}

async function readPageBuffer(source: InputSource, pageIndex: number, opts: ImageLoadOptions): Promise<Buffer> {
	if (source.type === 'pdf') {
		const tempPdf = slicePdfToTemp(source.path, pageIndex, pageIndex, 'ocr-slice', false)
		const tempImg = pdfPage2Image(tempPdf, opts.dpi)
		try {
			return fs.readFileSync(tempImg)
		} finally {
			if (fs.existsSync(tempPdf)) fs.unlinkSync(tempPdf)
			if (fs.existsSync(tempImg)) fs.unlinkSync(tempImg)
		}
	}
	const filePath = source.type === 'image' ? source.path : source.files[pageIndex]
	const buf = fs.readFileSync(filePath)
	const ext = path.extname(filePath).toLowerCase()
	if (ext === '.png') return await sharp(buf).jpeg({ quality: 95 }).toBuffer()
	return buf
}

export function describeSource(source: InputSource): string {
	switch (source.type) {
		case 'pdf':
			return `pdf:${source.path}`
		case 'image':
			return `image:${source.path}`
		case 'image-sequence':
			return `image-sequence:[${source.files.length} files]`
	}
}
