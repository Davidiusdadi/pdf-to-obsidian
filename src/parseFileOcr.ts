import fs from 'node:fs'
import OpenAI from 'openai'

import { readOcrCache, writeOcrCache } from './ocrCache.js'
import { slicePdfToTemp } from './qpdf.js'
import { pdfPage2Image, encodeImage } from './pdfPage2Image.js'
import { parseDotsOcrOutput } from './model/dotsOcrPrompt.js'
import { adaptDotsOcrToOcrResponse } from './dotsOcrAdapter.js'
import { adaptQwenVlToOcrResponse } from './qwenVlAdapter.js'
import { getProvider, type ProviderId, type ProviderProfile, type DotsVllmProfile, type QwenOllamaProfile } from './providers/profiles.js'
import { getPrompt } from './providers/prompts.js'
import type { OCRResponse } from './types.js'
import { getFileSize } from './getFileSize.js'
import { type InputSource, type ImageLoadOptions, getSourcePageCount, loadPage, describeSource } from './loadFile.js'

export type OcrProvider = ProviderId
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
	/** OCR provider id (default: 'dots-1.0') */
	provider?: ProviderId
	/** Override prompt name (defaults to the provider profile's prompt) */
	promptName?: string
	/** Image scaling options. Merged on top of the provider profile's defaults. */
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
	const providerId = options.provider ?? 'dots-1.0'
	const profile = getProvider(providerId)

	if (profile.kind === 'mistral' && options.source.type === 'pdf') {
		return parseMistralPdfBatch(options, providerId)
	}
	return parsePerPage(options, providerId, profile)
}

const RETRYABLE_STATUS_CODES = [408, 409, 429, 500, 502, 503, 504]
const RETRY_BASE_DELAY_MS = 2000
const MAX_RETRIES = 3

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms))
}

function mergeImageOptions(profile: ProviderProfile, override?: ImageLoadOptions): ImageLoadOptions {
	return { ...(profile.imageOptions ?? {}), ...(override ?? {}) }
}

// --- per-page path ---

async function parsePerPage(options: OcrPatchOptions, providerId: ProviderId, profile: ProviderProfile): Promise<OcrResponse[]> {
	const { source, fromPage, toPage, includeImageBase64 = true, cacheDir, promptName } = options
	const imageOptions = mergeImageOptions(profile, options.imageOptions)

	const totalPages = getSourcePageCount(source)
	const start = fromPage ?? 0
	const end = toPage ?? totalPages - 1

	if (start < 0 || end >= totalPages || start > end) {
		throw new Error(`Invalid page range: ${start}-${end} (source has ${totalPages} pages, 0-based: 0-${totalPages - 1})`)
	}

	console.log(`[OCR] Pages ${start}-${end} (${end - start + 1} pages) | source=${describeSource(source)} provider=${providerId} kind=${profile.kind}`)

	const responses: OcrResponse[] = []
	const failures: Array<{ page: number; error: string }> = []
	for (let p = start; p <= end; p++) {
		try {
			responses.push(await ocrSinglePage({ source, page: p, providerId, profile, includeImageBase64, cacheDir, imageOptions, promptName }))
		} catch (err: any) {
			const msg = err?.message ?? String(err)
			console.error(`[OCR] page ${p} (${providerId}): SKIPPED after error — ${msg.slice(0, 200)}`)
			failures.push({ page: p, error: msg })
		}
	}
	if (failures.length > 0) {
		console.warn(`[OCR] ${failures.length}/${end - start + 1} page(s) failed and were skipped: ${failures.map((f) => f.page).join(', ')}`)
	}
	return responses
}

async function ocrSinglePage(args: {
	source: InputSource
	page: number
	providerId: ProviderId
	profile: ProviderProfile
	includeImageBase64: boolean
	cacheDir?: string
	imageOptions: ImageLoadOptions
	promptName?: string
}): Promise<OcrResponse> {
	const { source, page, providerId, profile, includeImageBase64, cacheDir, imageOptions, promptName } = args

	if (cacheDir) {
		const cached = readOcrCache<OcrResponse>({ cacheDir, fromPage: page, toPage: page, prefix: providerId })
		if (cached) {
			console.log(`[OCR] page ${page} (${providerId}): cache hit`)
			return cached
		}
	}

	const loaded = await loadPage(source, page, imageOptions)

	let lastErr: any
	for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
		try {
			console.log(`[OCR] page ${page} (${providerId}): sending (${loaded.widthPx}x${loaded.heightPx}, attempt ${attempt + 1}/${MAX_RETRIES + 1})`)
			let adapted: OcrResponse
			if (profile.kind === 'dots-vllm') {
				adapted = await ocrPageDotsVllm(loaded, profile, promptName ?? profile.prompt, includeImageBase64)
			} else if (profile.kind === 'qwen-ollama') {
				adapted = await ocrPageQwenOllama(loaded, profile, promptName ?? profile.prompt, includeImageBase64)
			} else if (profile.kind === 'mistral') {
				adapted = await ocrPageMistral(loaded, includeImageBase64)
			} else {
				throw new Error(`Unsupported provider kind: ${(profile as any).kind}`)
			}

			if (cacheDir) writeOcrCache({ cacheDir, fromPage: page, toPage: page, prefix: providerId, data: adapted })

			const p = adapted.pages[0]
			const preview = p?.markdown?.slice(0, 100).replace(/\n/g, '\\n') ?? '(empty)'
			console.log(`[OCR] page ${page} (${providerId}): ok (${p?.markdown.length ?? 0} chars, ${p?.images?.length ?? 0} images) preview="${preview}..."`)
			return adapted
		} catch (err: any) {
			lastErr = err
			const status: number | undefined = err?.status ?? err?.statusCode ?? err?.response?.status
			const msg: string = err?.message ?? String(err)
			const transient = (status && RETRYABLE_STATUS_CODES.includes(status)) || /ECONN|ETIMEDOUT|socket|timeout|network/i.test(msg)
			if (!transient || attempt === MAX_RETRIES) {
				console.error(`[OCR] page ${page} (${providerId}): failed (status=${status}, attempt ${attempt + 1}): ${msg}`)
				throw err
			}
			const delay = RETRY_BASE_DELAY_MS * (attempt + 1)
			console.log(`[OCR] page ${page} (${providerId}): transient error (status=${status}, attempt ${attempt + 1}), retrying in ${delay}ms...`)
			await sleep(delay)
		}
	}
	throw lastErr
}

// --- dots-vllm adapter ---

const _vllmClients = new Map<string, OpenAI>()
function getVllmClient(baseUrl: string): OpenAI {
	let c = _vllmClients.get(baseUrl)
	if (!c) {
		c = new OpenAI({
			baseURL: baseUrl,
			apiKey: process.env.DOTS_OCR_API_KEY ?? 'dummy',
			timeout: 5 * 60 * 1000,
			maxRetries: 0
		})
		_vllmClients.set(baseUrl, c)
	}
	return c
}

async function ocrPageDotsVllm(
	loaded: { pageIndex: number; jpegBuffer: Buffer; widthPx: number; heightPx: number },
	profile: DotsVllmProfile,
	promptName: string,
	includeImageBase64: boolean
): Promise<OcrResponse> {
	const dataUrl = `data:image/jpeg;base64,${loaded.jpegBuffer.toString('base64')}`
	const client = getVllmClient(profile.baseUrl)
	const prompt = getPrompt(promptName)

	const resp = await client.chat.completions.create({
		model: profile.model,
		temperature: 0,
		max_tokens: 16000,
		messages: [
			{
				role: 'user',
				content: [
					{ type: 'image_url', image_url: { url: dataUrl } },
					{ type: 'text', text: prompt }
				] as any
			}
		]
	})
	const raw = resp.choices[0]?.message?.content ?? ''
	if (!raw) throw new Error(`${profile.model} returned empty content for page ${loaded.pageIndex}`)
	const blocks = parseDotsOcrOutput(typeof raw === 'string' ? raw : JSON.stringify(raw))
	return adaptDotsOcrToOcrResponse({
		pageIndex: loaded.pageIndex,
		blocks,
		pageImageJpegBuffer: loaded.jpegBuffer,
		pageWidthPx: loaded.widthPx,
		pageHeightPx: loaded.heightPx,
		dpi: 200,
		includeImageBase64,
		modelId: profile.model
	})
}

// --- qwen-ollama adapter ---

const _ollamaClients = new Map<string, OpenAI>()
function getOllamaClient(baseUrl: string): OpenAI {
	let c = _ollamaClients.get(baseUrl)
	if (!c) {
		c = new OpenAI({
			baseURL: baseUrl,
			apiKey: process.env.OLLAMA_API_KEY ?? 'dummy',
			timeout: 10 * 60 * 1000,
			maxRetries: 0
		})
		_ollamaClients.set(baseUrl, c)
	}
	return c
}

async function ocrPageQwenOllama(
	loaded: { pageIndex: number; jpegBuffer: Buffer; widthPx: number; heightPx: number },
	profile: QwenOllamaProfile,
	promptName: string,
	includeImageBase64: boolean
): Promise<OcrResponse> {
	const dataUrl = `data:image/jpeg;base64,${loaded.jpegBuffer.toString('base64')}`
	const client = getOllamaClient(profile.baseUrl)
	const prompt = getPrompt(promptName)

	const resp = await client.chat.completions.create({
		model: profile.model,
		temperature: 0,
		max_tokens: 16000,
		messages: [
			{
				role: 'user',
				content: [
					{ type: 'image_url', image_url: { url: dataUrl } },
					{ type: 'text', text: prompt }
				] as any
			}
		]
	})
	const raw = resp.choices[0]?.message?.content ?? ''
	if (!raw) throw new Error(`${profile.model} returned empty content for page ${loaded.pageIndex}`)
	return adaptQwenVlToOcrResponse({
		pageIndex: loaded.pageIndex,
		html: typeof raw === 'string' ? raw : JSON.stringify(raw),
		pageImageJpegBuffer: loaded.jpegBuffer,
		pageWidthPx: loaded.widthPx,
		pageHeightPx: loaded.heightPx,
		includeImageBase64,
		modelId: profile.model
	})
}

// --- Mistral per-page adapter (used for image / image-sequence sources) ---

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

async function parseMistralPdfBatch(options: OcrPatchOptions, providerId: ProviderId): Promise<OcrResponse[]> {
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

	console.log(`[OCR] Pages ${start}-${end} (${pageCount} pages) | provider=${providerId} model=${strategy.modelId} recursion=${recursionLevel}`)

	if (pageCount > strategy.maxSeqPages) {
		return mistralSplitAndRecurse(options, providerId, start, end, recursionLevel)
	}

	if (cacheDir) {
		const cached = readOcrCache<OcrResponse | { split: true; midPoint: number }>({ cacheDir, fromPage: start, toPage: end, prefix: providerId })
		if (cached) {
			if ('split' in cached && cached.split === true) {
				return mistralSplitAndRecurse(options, providerId, start, end, recursionLevel)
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
		return mistralSplitAndRecurse(options, providerId, start, end, recursionLevel)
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
		if (cacheDir) writeOcrCache({ cacheDir, fromPage: start, toPage: end, prefix: providerId, data: adapted })

		console.log(`[OCR] Pages ${start}-${end}: ok (${adapted.pages.length} pages)`)
		return [adapted]
	} catch (err: any) {
		mistralCleanup(tempFile, tempImageFile)
		const statusCode = err?.status ?? err?.statusCode

		if (MISTRAL_RETRYABLE_5XX.includes(statusCode)) {
			console.log(`[OCR] Pages ${start}-${end}: got ${statusCode}, retrying in ${MISTRAL_RETRY_DELAY_MS}ms...`)
			await sleep(MISTRAL_RETRY_DELAY_MS)
			return parseMistralPdfBatch(options, providerId)
		}
		if (statusCode === 500) {
			console.log(`[OCR] Pages ${start}-${end}: got 500, recursing to level ${recursionLevel + 1}`)
			return parseMistralPdfBatch({ ...options, recursionLevel: recursionLevel + 1 }, providerId)
		}
		if (/ConnectionError|socket/i.test(err?.message ?? '')) {
			console.log(`[OCR] Pages ${start}-${end}: connection error, retrying...`)
			await sleep(MISTRAL_RETRY_DELAY_MS)
			return parseMistralPdfBatch(options, providerId)
		}
		console.error(`[OCR] Pages ${start}-${end}: non-retryable error (${statusCode})`)
		throw err
	}
}

async function mistralSplitAndRecurse(options: OcrPatchOptions, providerId: ProviderId, start: number, end: number, recursionLevel: number): Promise<OcrResponse[]> {
	const midPoint = Math.floor((start + end) / 2)
	console.log(`[OCR] Pages ${start}-${end}: split into [${start}-${midPoint}] and [${midPoint + 1}-${end}]`)

	if (options.cacheDir) {
		writeOcrCache({ cacheDir: options.cacheDir, fromPage: start, toPage: end, prefix: providerId, data: { split: true, midPoint } as any })
	}

	const [first, second] = await Promise.all([
		parseMistralPdfBatch({ ...options, fromPage: start, toPage: midPoint, recursionLevel }, providerId),
		parseMistralPdfBatch({ ...options, fromPage: midPoint + 1, toPage: end, recursionLevel }, providerId)
	])
	return [...first, ...second]
}

function mistralCleanup(tempFile: string | null, tempImageFile: string | null) {
	if (tempFile && fs.existsSync(tempFile)) fs.unlinkSync(tempFile)
	if (tempImageFile && fs.existsSync(tempImageFile)) fs.unlinkSync(tempImageFile)
}
