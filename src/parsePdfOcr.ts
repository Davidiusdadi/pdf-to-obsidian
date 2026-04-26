import fs from 'node:fs'
import sharp from 'sharp'

import { getPdfPageCount } from './getPdfPageCount.js'
import { readOcrCache, writeOcrCache } from './ocrCache.js'
import { slicePdfToTemp } from './qpdf.js'
import { pdfPage2Image, encodeImage } from './pdfPage2Image.js'
import { dotsOcr, dotsOcrModel } from './model/dotsOcrClient.js'
import { DOTS_OCR_PROMPT, parseDotsOcrOutput } from './model/dotsOcrPrompt.js'
import { adaptDotsOcrToOcrResponse } from './dotsOcrAdapter.js'
import type { OCRResponse } from './types.js'

export type OcrResponse = OCRResponse

export interface OcrPatchOptions {
	pdfPath: string
	/** Start page (0-based) */
	fromPage?: number
	/** End page inclusive (0-based) */
	toPage?: number
	includeImageBase64?: boolean
	/** If specified, enables caching to this directory */
	cacheDir?: string
	/** Kept for API compatibility; ignored (single-image VLM is always per-page) */
	maxSizeMb?: number
	/** Kept for API compatibility; ignored (single-image VLM is always per-page) */
	maxSeqPages?: number
	/** Kept for API compatibility; ignored */
	recursionLevel?: number
}

const RETRYABLE_STATUS_CODES = [408, 409, 429, 500, 502, 503, 504]
const RETRY_BASE_DELAY_MS = 2000
const MAX_RETRIES = 3
const RENDER_DPI = 300

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms))
}

export async function parsePdfOcrPatch(options: OcrPatchOptions): Promise<OcrResponse[]> {
	const { pdfPath, fromPage, toPage, includeImageBase64 = true, cacheDir } = options

	const totalPages = getPdfPageCount(pdfPath)
	const start = fromPage ?? 0
	const end = toPage ?? totalPages - 1

	if (start < 0 || end >= totalPages || start > end) {
		throw new Error(`Invalid page range: ${start}-${end} (PDF has ${totalPages} pages, 0-based: 0-${totalPages - 1})`)
	}

	console.log(`[OCR] Pages ${start}-${end} (${end - start + 1} pages) | backend=dots.ocr model=${dotsOcrModel}`)

	const responses: OcrResponse[] = []
	for (let p = start; p <= end; p++) {
		responses.push(await ocrSinglePage({ pdfPath, page: p, includeImageBase64, cacheDir }))
	}
	return responses
}

async function ocrSinglePage(args: { pdfPath: string; page: number; includeImageBase64: boolean; cacheDir?: string }): Promise<OcrResponse> {
	const { pdfPath, page, includeImageBase64, cacheDir } = args

	if (cacheDir) {
		const cached = readOcrCache<OcrResponse>({ cacheDir, fromPage: page, toPage: page })
		if (cached) {
			const pageCount = cached.pages?.length ?? 0
			console.log(`[OCR] page ${page}: cache hit (${pageCount} pages)`)
			for (const p of cached.pages ?? []) {
				const preview = p.markdown?.slice(0, 100).replace(/\n/g, '\\n') ?? '(empty)'
				console.log(`[OCR]   page.index=${p.index} preview="${preview}..."`)
			}
			return cached
		}
	}

	const tempPdf = slicePdfToTemp(pdfPath, page, page, 'ocr-slice', false)
	let tempImg: string | null = null
	try {
		tempImg = pdfPage2Image(tempPdf)
		const jpegBuf = fs.readFileSync(tempImg)
		const meta = await sharp(jpegBuf).metadata()
		const pageWidthPx = meta.width ?? 0
		const pageHeightPx = meta.height ?? 0
		if (!pageWidthPx || !pageHeightPx) {
			throw new Error(`Could not read dimensions from rasterized page ${page}`)
		}
		const dataUrl = `data:image/jpeg;base64,${encodeImage(tempImg)}`

		let lastErr: any
		for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
			try {
				console.log(`[OCR] page ${page}: sending to dots.ocr (${pageWidthPx}x${pageHeightPx}, attempt ${attempt + 1}/${MAX_RETRIES + 1})`)
				const resp = await dotsOcr.chat.completions.create({
					model: dotsOcrModel,
					temperature: 0,
					max_tokens: 16000,
					messages: [
						{
							role: 'user',
							content: [
								{ type: 'image_url', image_url: { url: dataUrl } },
								{ type: 'text', text: DOTS_OCR_PROMPT }
							] as any
						}
					]
				})
				const raw = resp.choices[0]?.message?.content ?? ''
				if (!raw) throw new Error(`dots.ocr returned empty content for page ${page}`)
				const blocks = parseDotsOcrOutput(typeof raw === 'string' ? raw : JSON.stringify(raw))
				const adapted = await adaptDotsOcrToOcrResponse({
					pageIndex: page,
					blocks,
					pageImageJpegBuffer: jpegBuf,
					pageWidthPx,
					pageHeightPx,
					dpi: RENDER_DPI,
					includeImageBase64,
					modelId: dotsOcrModel
				})

				if (cacheDir) writeOcrCache({ cacheDir, fromPage: page, toPage: page, data: adapted })

				const p = adapted.pages[0]
				const preview = p.markdown?.slice(0, 100).replace(/\n/g, '\\n') ?? '(empty)'
				console.log(`[OCR] page ${page}: ok (${p.markdown.length} chars, ${p.images?.length ?? 0} images) preview="${preview}..."`)
				return adapted
			} catch (err: any) {
				lastErr = err
				const status: number | undefined = err?.status ?? err?.statusCode ?? err?.response?.status
				const msg: string = err?.message ?? String(err)
				const transient = (status && RETRYABLE_STATUS_CODES.includes(status)) || /ECONN|ETIMEDOUT|socket|timeout|network/i.test(msg)
				if (!transient || attempt === MAX_RETRIES) {
					console.error(`[OCR] page ${page}: failed (status=${status}, attempt ${attempt + 1}): ${msg}`)
					throw err
				}
				const delay = RETRY_BASE_DELAY_MS * (attempt + 1)
				console.log(`[OCR] page ${page}: transient error (status=${status}, attempt ${attempt + 1}), retrying in ${delay}ms...`)
				await sleep(delay)
			}
		}
		throw lastErr
	} finally {
		if (tempPdf && fs.existsSync(tempPdf)) fs.unlinkSync(tempPdf)
		if (tempImg && fs.existsSync(tempImg)) fs.unlinkSync(tempImg)
	}
}

/**
 * @deprecated Use parsePdfOcrPatch instead
 */
export const parsePdfOcr = parsePdfOcrPatch
