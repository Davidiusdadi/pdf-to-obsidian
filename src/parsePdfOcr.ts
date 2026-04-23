import { responseFormatFromZodObject } from '@mistralai/mistralai/extra/structChat.js'

import fs from 'fs'

import { mistral } from './model/client.js'
import { zImageAnnotation } from './types.js'
import { ocr_model_latest, ocr_model_fallback } from './model/ocr-model-latest.js'
import { getPdfPageCount } from './getPdfPageCount.js'
import { readOcrCache, writeOcrCache } from './ocrCache.js'
import { slicePdfToTemp } from './qpdf.js'
import { getFileSize } from './getFileSize.js'
import { pdfPage2Image, encodeImage } from './pdfPage2Image.js'

function encodePdf(pdfPath: string): string {
	const pdfBuffer = fs.readFileSync(pdfPath)
	return pdfBuffer.toString('base64')
}

export interface OcrPatchOptions {
	pdfPath: string
	/** Start page (0-based) */
	fromPage?: number
	/** End page inclusive (0-based) */
	toPage?: number
	includeImageBase64?: boolean
	/** If specified, enables caching to this directory */
	cacheDir?: string
	/** Maximum file size in MB (default: 25) */
	maxSizeMb?: number
	/** Maximum number of sequential pages (default: 1000) */
	maxSeqPages?: number
	/** Recursion depth for split operations (internal use) */
	recursionLevel?: number
}

export type OcrResponse = Awaited<ReturnType<typeof mistral.ocr.process>>

const RETRYABLE_5XX_CODES = [502, 503, 504]
const RETRY_DELAY_MS = 2000

async function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Determines OCR strategy based on recursion level.
 * All retry/fallback logic is controlled here - easy to trace how options change.
 */
function getStrategyForLevel(recursionLevel: number, initialMaxSeqPages: number) {
	// Level 0: Initial attempt - large batches, no compression, latest model
	// Level 1: First retry - medium batches (10 pages)
	// Level 2: Second retry - small batches (4 pages)
	// Level 3: Third retry - enable compression
	// Level 4+: Use fallback model

	let maxSeqPages: number
	let compress: boolean
	let modelId: string

	if (recursionLevel >= 4) {
		maxSeqPages = 1
		compress = true
		modelId = ocr_model_fallback.id
	} else if (recursionLevel >= 3) {
		maxSeqPages = 4
		compress = false
		modelId = ocr_model_fallback.id
	} else if (recursionLevel >= 2) {
		maxSeqPages = 4
		compress = false
		modelId = ocr_model_latest.id
	} else if (recursionLevel >= 1) {
		maxSeqPages = 20
		compress = false
		modelId = ocr_model_latest.id
	} else {
		maxSeqPages = 1000
		compress = false
		modelId = ocr_model_latest.id
	}

	// Respect user's initialMaxSeqPages
	maxSeqPages = Math.min(maxSeqPages, initialMaxSeqPages)

	return { maxSeqPages, compress, modelId }
}

export async function parsePdfOcrPatch(options: OcrPatchOptions): Promise<OcrResponse[]> {
	const { pdfPath, fromPage, toPage, includeImageBase64 = true, cacheDir, maxSizeMb = 25, maxSeqPages: initialMaxSeqPages = 1000, recursionLevel = 0 } = options

	// Get strategy based on recursion level
	const strategy = getStrategyForLevel(recursionLevel, initialMaxSeqPages)

	const totalPages = getPdfPageCount(pdfPath)
	const start = fromPage ?? 0
	const end = toPage ?? totalPages - 1
	const pageCount = end - start + 1

	console.log(
		`[OCR] Pages ${start}-${end} (${pageCount} pages) | recursion=${recursionLevel} | maxSeqPages=${strategy.maxSeqPages} | compress=${strategy.compress} | model=${strategy.modelId}`
	)

	// Validate page range
	if (start < 0 || end >= totalPages || start > end) {
		throw new Error(`Invalid page range: ${start}-${end} (PDF has ${totalPages} pages, 0-based: 0-${totalPages - 1})`)
	}

	// Check if page count exceeds limit - split if needed
	if (pageCount > strategy.maxSeqPages) {
		console.log(`[OCR] Pages ${start}-${end}: Splitting (${pageCount} > ${strategy.maxSeqPages})`)
		return await splitAndRecurse(options, start, end, recursionLevel)
	}

	// Check cache first
	if (cacheDir) {
		const cached = readOcrCache<OcrResponse | { split: true; midPoint: number }>({ cacheDir, fromPage: start, toPage: end })
		if (cached) {
			// Check if this is a split marker
			if ('split' in cached && cached.split === true) {
				console.log(`[OCR] Pages ${start}-${end}: Cache indicates split at ${cached.midPoint}`)
				return await splitAndRecurse(options, start, end, recursionLevel)
			}
			const ocrResponse = cached as OcrResponse
			const pageCount = ocrResponse.pages?.length ?? 0
			console.log(`[OCR] Pages ${start}-${end}: Cache hit (${pageCount} pages)`)

			// Log page contents for debugging
			for (const page of ocrResponse.pages ?? []) {
				const preview = page.markdown?.slice(0, 100).replace(/\n/g, '\\n') ?? '(empty)'
				console.log(`[OCR]   page.index=${page.index} preview="${preview}..."`)
			}

			return [ocrResponse]
		}
	}

	// Prepare the PDF slice
	const tempFile = slicePdfToTemp(pdfPath, start, end, 'ocr-slice', strategy.compress)
	const fileSize = getFileSize(tempFile)

	// Check if file is too large - split if needed
	if (fileSize.mb > maxSizeMb) {
		console.log(`[OCR] Pages ${start}-${end}: File too large (${fileSize.mb.toFixed(2)}MB > ${maxSizeMb}MB), splitting`)
		fs.unlinkSync(tempFile)

		if (start === end) {
			throw new Error(`Single page ${start} is too large (${fileSize.mb.toFixed(2)}MB > ${maxSizeMb}MB)`)
		}

		return await splitAndRecurse(options, start, end, recursionLevel)
	}

	// Prepare document data (JPEG for single pages, PDF for multi-page)
	let documentData: any
	let tempImageFile: string | null = null

	if (start === end) {
		console.log(`[OCR] Pages ${start}-${end}: Converting single page to JPEG...`)
		tempImageFile = pdfPage2Image(tempFile)
		const base64Image = encodeImage(tempImageFile)
		documentData = {
			type: 'image_url',
			imageUrl: `data:image/jpeg;base64,${base64Image}`
		}
	} else {
		const base64Pdf = encodePdf(tempFile)
		documentData = {
			type: 'document_url',
			documentUrl: `data:application/pdf;base64,${base64Pdf}`
		}
	}

	// Attempt OCR
	try {
		console.log(`[OCR] Pages ${start}-${end}: Sending to OCR API...`)

		const ocrResponse = await mistral.ocr.process({
			model: strategy.modelId,
			document: documentData,
			includeImageBase64,
			extractHeader: true,
			extractFooter: true,
			bboxAnnotationFormat: responseFormatFromZodObject(zImageAnnotation as any)
		})

		// Success - clean up and cache
		cleanup(tempFile, tempImageFile)

		if (cacheDir) {
			writeOcrCache({ cacheDir, fromPage: start, toPage: end, data: ocrResponse })
		}

		const pageCount = ocrResponse.pages?.length ?? 0
		console.log(`[OCR] Pages ${start}-${end}: Success (${pageCount} pages)`)

		// Log page contents for debugging
		for (const page of ocrResponse.pages ?? []) {
			const preview = page.markdown?.slice(0, 100).replace(/\n/g, '\\n') ?? '(empty)'
			console.log(`[OCR]   page.index=${page.index} preview="${preview}..."`)
		}
		return [ocrResponse]
	} catch (err: any) {
		cleanup(tempFile, tempImageFile)

		const statusCode = err?.status || err?.statusCode

		// Retryable 5xx - wait and retry at same level
		if (RETRYABLE_5XX_CODES.includes(statusCode)) {
			console.log(`[OCR] Pages ${start}-${end}: Got ${statusCode}, retrying after ${RETRY_DELAY_MS}ms...`)
			await sleep(RETRY_DELAY_MS)
			return await parsePdfOcrPatch(options) // Same recursion level
		}

		// 500 error - recurse to next level (which changes strategy)
		if (statusCode === 500) {
			console.log(`[OCR] Pages ${start}-${end}: Got 500, recursing to level ${recursionLevel + 1}`)

			// // For multi-page docs, split
			// if (start !== end) {
			// 	return await splitAndRecurse(options, start, end, recursionLevel)
			// }

			// For single page, just recurse with higher level (changes model/compression)
			return await parsePdfOcrPatch({ ...options, recursionLevel: recursionLevel + 1 })
		}

		// Connection errors - retry without incrementing recursion
		if (err?.message?.includes('ConnectionError') || err?.message?.includes('socket')) {
			console.log(`[OCR] Pages ${start}-${end}: Connection error, retrying after ${RETRY_DELAY_MS}ms...`)
			await sleep(RETRY_DELAY_MS)
			return await parsePdfOcrPatch(options) // Same recursion level
		}

		// Non-retryable error
		console.error(`[OCR] Pages ${start}-${end}: Non-retryable error (${statusCode})`)
		throw err
	}
}

/** Split page range in half and recurse */
async function splitAndRecurse(options: OcrPatchOptions, start: number, end: number, recursionLevel: number): Promise<OcrResponse[]> {
	const midPoint = Math.floor((start + end) / 2)

	console.log(`[OCR] Pages ${start}-${end}: Split into [${start}-${midPoint}] and [${midPoint + 1}-${end}]`)

	// Cache the split decision so we always split this range on future runs
	if (options.cacheDir) {
		writeOcrCache({
			cacheDir: options.cacheDir,
			fromPage: start,
			toPage: end,
			data: { split: true, midPoint } as any
		})
	}

	const firstHalf = await parsePdfOcrPatch({
		...options,
		fromPage: start,
		toPage: midPoint,
		recursionLevel: recursionLevel // not counting up to not trigger any fallback behaviors
	})

	const secondHalf = await parsePdfOcrPatch({
		...options,
		fromPage: midPoint + 1,
		toPage: end,
		recursionLevel: recursionLevel // not counting up to not trigger any fallback behaviors
	})

	return [...firstHalf, ...secondHalf]
}

/** Clean up temp files */
function cleanup(tempFile: string | null, tempImageFile: string | null): void {
	if (tempFile && fs.existsSync(tempFile)) {
		fs.unlinkSync(tempFile)
	}
	if (tempImageFile && fs.existsSync(tempImageFile)) {
		fs.unlinkSync(tempImageFile)
	}
}

/**
 * @deprecated Use parsePdfOcrPatch instead
 */
export const parsePdfOcr = parsePdfOcrPatch
