import fs from 'node:fs'

import { readOcrCache, writeOcrCache } from './ocrCache.js'
import { slicePdfToTemp } from './qpdf.js'
import { pdfPage2Image, encodeImage } from './pdfPage2Image.js'
import { dotsOcr, dotsOcrModel } from './model/dotsOcrClient.js'
import { DOTS_OCR_PROMPT, parseDotsOcrOutput } from './model/dotsOcrPrompt.js'
import { adaptDotsOcrToOcrResponse } from './dotsOcrAdapter.js'
import type { OCRResponse } from './types.js'
import { getFileSize } from './getFileSize.js'
import { type InputSource, type ImageLoadOptions, getSourcePageCount, loadPage, describeSource } from './loadFile.js'

export type OcrProvider = 'dots' | 'mistral'
export type OcrResponse = OCRResponse

export interface OcrPatchOptions {
	source: InputSource
	/** Start page (0-based) */
	fromPage?: number
	/** End page inclusive (0-based) */
	toPage?: number
	includeImageBase64?: boolean
	/** If specified, enables caching to this directory */
	cacheDir?: string
	/** OCR provider (default: 'dots') */
	provider?: OcrProvider
	/** Image scaling options (DPI for PDF render, max-edge clamp for downscale) */
	imageOptions?: ImageLoadOptions
	/** Maximum file size in MB — used by Mistral PDF-batch path (default: 25) */
	maxSizeMb?: number
	/** Maximum sequential pages per Mistral batch (default: 1000) */
	maxSeqPages?: number
	/** Internal recursion depth for Mistral retry/split logic */
	recursionLevel?: number
}

/**
 * Run OCR over any input source (PDF, single image, image sequence) with the selected provider.
 * Returns an array of OcrResponses; each may contain multiple pages (Mistral PDF batch) or a single page.
 */
export async function parseFileOcrPatch(options: OcrPatchOptions): Promise<OcrResponse[]> {
	const provider = options.provider ?? 'dots'
	if (provider === 'mistral' && options.source.type === 'pdf') {
		return parseMistralPdfBatch(options)
	}
	return parsePerPage(options)
}

const RENDER_DPI = 300
const RETRYABLE_STATUS_CODES = [408, 409, 429, 500, 502, 503, 504]
const RETRY_BASE_DELAY_MS = 2000
const MAX_RETRIES = 3

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms))
}

// --- per-page path (dots.ocr always; Mistral for image / image-sequence) ---

async function parsePerPage(options: OcrPatchOptions): Promise<OcrResponse[]> {
	const { source, fromPage, toPage, includeImageBase64 = true, cacheDir, provider = 'dots', imageOptions } = options

	const totalPages = getSourcePageCount(source)
	const start = fromPage ?? 0
	const end = toPage ?? totalPages - 1

	if (start < 0 || end >= totalPages || start > end) {
		throw new Error(`Invalid page range: ${start}-${end} (source has ${totalPages} pages, 0-based: 0-${totalPages - 1})`)
	}

	console.log(`[OCR] Pages ${start}-${end} (${end - start + 1} pages) | source=${describeSource(source)} provider=${provider}`)

	const responses: OcrResponse[] = []
	const failures: Array<{ page: number; error: string }> = []
	for (let p = start; p <= end; p++) {
		try {
			responses.push(await ocrSinglePage({ source, page: p, provider, includeImageBase64, cacheDir, imageOptions }))
		} catch (err: any) {
			const msg = err?.message ?? String(err)
			console.error(`[OCR] page ${p} (${provider}): SKIPPED after error — ${msg.slice(0, 200)}`)
			failures.push({ page: p, error: msg })
		}
	}
	if (failures.length > 0) {
		console.warn(`[OCR] ${failures.length}/${end - start + 1} page(s) failed and were skipped: ${failures.map((f) => f.page).join(', ')}`)
	}
	return responses
}

async function ocrSinglePage(args: { source: InputSource; page: number; provider: OcrProvider; includeImageBase64: boolean; cacheDir?: string; imageOptions?: ImageLoadOptions }): Promise<OcrResponse> {
	const { source, page, provider, includeImageBase64, cacheDir, imageOptions } = args

	if (cacheDir) {
		const cached = readOcrCache<OcrResponse>({ cacheDir, fromPage: page, toPage: page, prefix: provider })
		if (cached) {
			console.log(`[OCR] page ${page} (${provider}): cache hit`)
			return cached
		}
	}

	const loaded = await loadPage(source, page, imageOptions)

	let lastErr: any
	for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
		try {
			console.log(`[OCR] page ${page} (${provider}): sending (${loaded.widthPx}x${loaded.heightPx}, attempt ${attempt + 1}/${MAX_RETRIES + 1})`)
			const adapted = provider === 'mistral' ? await ocrPageMistral(loaded, includeImageBase64) : await ocrPageDots(loaded, includeImageBase64)

			if (cacheDir) writeOcrCache({ cacheDir, fromPage: page, toPage: page, prefix: provider, data: adapted })

			const p = adapted.pages[0]
			const preview = p?.markdown?.slice(0, 100).replace(/\n/g, '\\n') ?? '(empty)'
			console.log(`[OCR] page ${page} (${provider}): ok (${p?.markdown.length ?? 0} chars, ${p?.images?.length ?? 0} images) preview="${preview}..."`)
			return adapted
		} catch (err: any) {
			lastErr = err
			const status: number | undefined = err?.status ?? err?.statusCode ?? err?.response?.status
			const msg: string = err?.message ?? String(err)
			const transient = (status && RETRYABLE_STATUS_CODES.includes(status)) || /ECONN|ETIMEDOUT|socket|timeout|network/i.test(msg)
			if (!transient || attempt === MAX_RETRIES) {
				console.error(`[OCR] page ${page} (${provider}): failed (status=${status}, attempt ${attempt + 1}): ${msg}`)
				throw err
			}
			const delay = RETRY_BASE_DELAY_MS * (attempt + 1)
			console.log(`[OCR] page ${page} (${provider}): transient error (status=${status}, attempt ${attempt + 1}), retrying in ${delay}ms...`)
			await sleep(delay)
		}
	}
	throw lastErr
}

async function ocrPageDots(loaded: { pageIndex: number; jpegBuffer: Buffer; widthPx: number; heightPx: number }, includeImageBase64: boolean): Promise<OcrResponse> {
	const dataUrl = `data:image/jpeg;base64,${loaded.jpegBuffer.toString('base64')}`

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
	if (!raw) throw new Error(`dots.ocr returned empty content for page ${loaded.pageIndex}`)
	const blocks = parseDotsOcrOutput(typeof raw === 'string' ? raw : JSON.stringify(raw))
	return adaptDotsOcrToOcrResponse({
		pageIndex: loaded.pageIndex,
		blocks,
		pageImageJpegBuffer: loaded.jpegBuffer,
		pageWidthPx: loaded.widthPx,
		pageHeightPx: loaded.heightPx,
		dpi: RENDER_DPI,
		includeImageBase64,
		modelId: dotsOcrModel
	})
}

async function ocrPageMistral(loaded: { pageIndex: number; jpegBuffer: Buffer; widthPx: number; heightPx: number }, includeImageBase64: boolean): Promise<OcrResponse> {
	const mistral = await getMistralClient()
	const dataUrl = `data:image/jpeg;base64,${loaded.jpegBuffer.toString('base64')}`
	const rawResponse = await mistral.ocr.process({
		model: MISTRAL_OCR_MODEL,
		document: { type: 'image_url', imageUrl: dataUrl },
		includeImageBase64
	})
	const adapted = adaptMistralResponse(rawResponse, loaded.jpegBuffer.length)
	// Force pageIndex to match the loader's index so caching/merging works correctly across image sequences.
	adapted.pages = adapted.pages.map((p) => ({ ...p, index: loaded.pageIndex }))
	return adapted
}

// --- Mistral PDF-batch path (file-level upload, multi-page response) ---

const MISTRAL_OCR_MODEL = 'mistral-ocr-latest'
const MISTRAL_RETRY_DELAY_MS = 2000
const MISTRAL_RETRYABLE_5XX = [502, 503, 504]

let _mistralClient: any = null
async function getMistralClient() {
	if (!_mistralClient) {
		if (!process.env.MISTRAL_API_KEY) throw new Error('MISTRAL_API_KEY environment variable is not set')
		const { Mistral } = await import('@mistralai/mistralai')
		_mistralClient = new Mistral({ apiKey: process.env.MISTRAL_API_KEY })
	}
	return _mistralClient
}

function encodePdf(pdfPath: string): string {
	return fs.readFileSync(pdfPath).toString('base64')
}

function getMistralStrategy(recursionLevel: number, initialMaxSeqPages: number) {
	let maxSeqPages: number
	let compress: boolean

	if (recursionLevel >= 3) {
		maxSeqPages = 4
		compress = true
	} else if (recursionLevel >= 2) {
		maxSeqPages = 4
		compress = false
	} else if (recursionLevel >= 1) {
		maxSeqPages = 20
		compress = false
	} else {
		maxSeqPages = 1000
		compress = false
	}

	return { maxSeqPages: Math.min(maxSeqPages, initialMaxSeqPages), compress, modelId: MISTRAL_OCR_MODEL }
}

function adaptMistralResponse(raw: any, docSizeBytes: number): OcrResponse {
	const pages = (raw.pages ?? []).map((p: any) => ({
		index: p.index ?? 0,
		markdown: p.markdown ?? '',
		images: (p.images ?? []).map((img: any) => ({
			id: img.id ?? `img-p${p.index}-0.jpeg`,
			topLeftX: img.top_left_x ?? img.topLeftX ?? 0,
			topLeftY: img.top_left_y ?? img.topLeftY ?? 0,
			bottomRightX: img.bottom_right_x ?? img.bottomRightX ?? 0,
			bottomRightY: img.bottom_right_y ?? img.bottomRightY ?? 0,
			imageBase64: img.image_base64 ?? img.imageBase64 ?? '',
			imageAnnotation: img.image_annotation != null ? JSON.stringify(img.image_annotation) : null
		})),
		dimensions: p.dimensions ?? { dpi: 72, width: 0, height: 0 },
		header: p.header ?? null,
		footer: p.footer ?? null
	}))

	return {
		pages,
		model: raw.model ?? MISTRAL_OCR_MODEL,
		documentAnnotation: raw.document_annotation ?? null,
		usageInfo: { pagesProcessed: pages.length, docSizeBytes }
	}
}

async function parseMistralPdfBatch(options: OcrPatchOptions): Promise<OcrResponse[]> {
	if (options.source.type !== 'pdf') throw new Error('parseMistralPdfBatch requires a pdf source')
	const pdfPath = options.source.path
	const { fromPage, toPage, includeImageBase64 = true, cacheDir, maxSizeMb = 25, maxSeqPages: initialMaxSeqPages = 1000, recursionLevel = 0 } = options

	const strategy = getMistralStrategy(recursionLevel, initialMaxSeqPages)
	const totalPages = getSourcePageCount(options.source)
	const start = fromPage ?? 0
	const end = toPage ?? totalPages - 1
	const pageCount = end - start + 1

	if (start < 0 || end >= totalPages || start > end) {
		throw new Error(`Invalid page range: ${start}-${end} (PDF has ${totalPages} pages, 0-based: 0-${totalPages - 1})`)
	}

	console.log(`[OCR] Pages ${start}-${end} (${pageCount} pages) | backend=mistral model=${strategy.modelId} recursion=${recursionLevel}`)

	if (pageCount > strategy.maxSeqPages) {
		return mistralSplitAndRecurse(options, start, end, recursionLevel)
	}

	if (cacheDir) {
		const cached = readOcrCache<OcrResponse | { split: true; midPoint: number }>({ cacheDir, fromPage: start, toPage: end, prefix: 'mistral' })
		if (cached) {
			if ('split' in cached && cached.split === true) {
				return mistralSplitAndRecurse(options, start, end, recursionLevel)
			}
			const resp = cached as OcrResponse
			console.log(`[OCR] Pages ${start}-${end}: cache hit (${resp.pages?.length ?? 0} pages)`)
			return [resp]
		}
	}

	const tempFile = slicePdfToTemp(pdfPath, start, end, 'ocr-slice', strategy.compress)
	const fileSize = getFileSize(tempFile)
	let tempImageFile: string | null = null

	if (fileSize.mb > maxSizeMb) {
		console.log(`[OCR] Pages ${start}-${end}: file too large (${fileSize.mb.toFixed(2)} MB > ${maxSizeMb} MB), splitting`)
		fs.unlinkSync(tempFile)
		if (start === end) throw new Error(`Single page ${start} is too large (${fileSize.mb.toFixed(2)} MB)`)
		return mistralSplitAndRecurse(options, start, end, recursionLevel)
	}

	let documentData: any
	if (start === end) {
		tempImageFile = pdfPage2Image(tempFile)
		documentData = { type: 'image_url', imageUrl: `data:image/jpeg;base64,${encodeImage(tempImageFile)}` }
	} else {
		documentData = { type: 'document_url', documentUrl: `data:application/pdf;base64,${encodePdf(tempFile)}` }
	}

	try {
		console.log(`[OCR] Pages ${start}-${end}: sending to Mistral OCR...`)
		const mistral = await getMistralClient()
		const rawResponse = await mistral.ocr.process({
			model: strategy.modelId,
			document: documentData,
			includeImageBase64
		})

		mistralCleanup(tempFile, tempImageFile)

		const adapted = adaptMistralResponse(rawResponse, fs.statSync(pdfPath).size)
		if (cacheDir) writeOcrCache({ cacheDir, fromPage: start, toPage: end, prefix: 'mistral', data: adapted })

		console.log(`[OCR] Pages ${start}-${end}: ok (${adapted.pages.length} pages)`)
		return [adapted]
	} catch (err: any) {
		mistralCleanup(tempFile, tempImageFile)
		const statusCode = err?.status ?? err?.statusCode

		if (MISTRAL_RETRYABLE_5XX.includes(statusCode)) {
			console.log(`[OCR] Pages ${start}-${end}: got ${statusCode}, retrying in ${MISTRAL_RETRY_DELAY_MS}ms...`)
			await sleep(MISTRAL_RETRY_DELAY_MS)
			return parseMistralPdfBatch(options)
		}
		if (statusCode === 500) {
			console.log(`[OCR] Pages ${start}-${end}: got 500, recursing to level ${recursionLevel + 1}`)
			return parseMistralPdfBatch({ ...options, recursionLevel: recursionLevel + 1 })
		}
		if (/ConnectionError|socket/i.test(err?.message ?? '')) {
			console.log(`[OCR] Pages ${start}-${end}: connection error, retrying...`)
			await sleep(MISTRAL_RETRY_DELAY_MS)
			return parseMistralPdfBatch(options)
		}
		console.error(`[OCR] Pages ${start}-${end}: non-retryable error (${statusCode})`)
		throw err
	}
}

async function mistralSplitAndRecurse(options: OcrPatchOptions, start: number, end: number, recursionLevel: number): Promise<OcrResponse[]> {
	const midPoint = Math.floor((start + end) / 2)
	console.log(`[OCR] Pages ${start}-${end}: split into [${start}-${midPoint}] and [${midPoint + 1}-${end}]`)

	if (options.cacheDir) {
		writeOcrCache({ cacheDir: options.cacheDir, fromPage: start, toPage: end, prefix: 'mistral', data: { split: true, midPoint } as any })
	}

	const [first, second] = await Promise.all([
		parseMistralPdfBatch({ ...options, fromPage: start, toPage: midPoint, recursionLevel }),
		parseMistralPdfBatch({ ...options, fromPage: midPoint + 1, toPage: end, recursionLevel })
	])
	return [...first, ...second]
}

function mistralCleanup(tempFile: string | null, tempImageFile: string | null) {
	if (tempFile && fs.existsSync(tempFile)) fs.unlinkSync(tempFile)
	if (tempImageFile && fs.existsSync(tempImageFile)) fs.unlinkSync(tempImageFile)
}
