import type { BaseChatModel } from '@langchain/core/language_models/chat_models'
import { createModel, type CreateModelOptions } from './model/langchain.js'
import { readCache, writeCache, type PromptCacheOptions } from './ocrCache.js'
import type { OutputFile } from './types.js'

export interface DetectTocOptions {
	/** Pre-OCR'd files to analyze */
	files: OutputFile[]
	/** Model configuration options */
	modelOptions?: CreateModelOptions
	/** Pre-configured model instance (overrides modelOptions) */
	model?: BaseChatModel
	/** Initial number of pages to analyze (default: 10) */
	initialPages?: number
	/** Maximum page to search up to (default: 25) */
	maxPage?: number
	/** Cache directory for LLM responses */
	cacheDir?: string
}

export interface TocDetectionResult {
	/** True if TOC was found */
	found: boolean
	/** Starting page number of the TOC (0-based) */
	startPage?: number
	/** Ending page number of the TOC (0-based) */
	endPage?: number
}

/**
 * Analyzes pages to detect if they contain a table of contents
 * All page numbers are 0-based
 */
async function analyzePagesForToc(
	files: OutputFile[],
	fromPage: number,
	toPage: number,
	model: BaseChatModel,
	cacheDir?: string
): Promise<{ hasToc: boolean; tocStartPage?: number; tocEndPage?: number }> {
	// Filter to markdown files in the requested page range
	const markdownFiles = files
		.filter((f): f is Extract<OutputFile, { type: 'markdown' }> => f.type === 'markdown')
		.filter((f) => f.page >= fromPage && f.page <= toPage)
		.sort((a, b) => a.page - b.page)

	if (markdownFiles.length === 0) {
		return { hasToc: false }
	}

	// Combine the markdown content from all pages (display as 1-based for human readability in prompt)
	const combinedContent = markdownFiles.map((file) => `### Page ${file.page + 1}\n\n${file.content}`).join('\n\n---\n\n')

	// Extract model identifier
	const modelId = model._modelType

	// Try to read from cache if cacheDir is provided
	if (cacheDir) {
		const cacheOpts: PromptCacheOptions = {
			cacheDir,
			params: {
				operation: 'detect_toc',
				model: modelId,
				fromPage,
				toPage,
				content: combinedContent
			}
		}

		const cached = readCache<{ hasToc: boolean; tocStartPage?: number; tocEndPage?: number }>(cacheOpts)
		if (cached) {
			return cached
		}
	}

	// Use structured output to detect TOC
	const detectionSchema = {
		type: 'object',
		properties: {
			has_toc: {
				type: 'boolean',
				description: 'Whether these pages contain a table of contents'
			},
			toc_start_page: {
				type: 'number',
				description: 'The page number where the TOC starts (1-based, if found)'
			},
			toc_end_page: {
				type: 'number',
				description: 'The page number where the TOC ends (1-based, must be within the analyzed range)'
			}
		},
		required: ['has_toc'],
		additionalProperties: false
	}

	const modelWithStructuredOutput = model.withStructuredOutput(detectionSchema)

	const prompt = `You are analyzing pages from a book to detect if they contain a Table of Contents (TOC).

A Table of Contents typically has:
- Chapter or section titles
- Page numbers corresponding to those sections
- Hierarchical structure (main chapters, sub-chapters)
- Usually appears near the beginning of a book

Please analyze the following pages (${fromPage + 1}-${toPage + 1}) and determine:
1. Whether these pages contain a TOC (even partially)
2. The exact page number where the TOC starts (if found)
3. The exact page number where the TOC ends within this range (if applicable)

## Pages to analyze:

${combinedContent}`

	const result = (await modelWithStructuredOutput.invoke(prompt)) as {
		has_toc: boolean
		toc_start_page?: number
		toc_end_page?: number
	}

	const detectionResult = {
		hasToc: result.has_toc,
		// Convert from 1-based (LLM response) to 0-based
		tocStartPage: result.toc_start_page !== undefined ? result.toc_start_page - 1 : undefined,
		tocEndPage: result.toc_end_page !== undefined ? result.toc_end_page - 1 : undefined
	}

	// Write to cache if cacheDir is provided
	if (cacheDir) {
		const cacheOpts: PromptCacheOptions = {
			cacheDir,
			params: {
				operation: 'detect_toc',
				model: modelId,
				fromPage,
				toPage,
				content: combinedContent
			}
		}

		writeCache({ ...cacheOpts, data: detectionResult })
	}

	return detectionResult
}

/**
 * Detects the precise page range where the Table of Contents is located.
 *
 * Strategy:
 * 1. Analyze the first N pages (default: 10)
 * 2. If TOC is found, assume it continues and analyze one more page at a time
 * 3. Continue until has_toc = false or max page limit is reached (default: 25)
 * 4. Each page is only analyzed once
 *
 * All returned page numbers are 0-based.
 *
 * @param options - Detection options
 * @returns Promise with TOC location result (0-based page numbers)
 */
export async function detectToc(options: DetectTocOptions): Promise<TocDetectionResult> {
	const { files, modelOptions, model: providedModel, initialPages = 10, maxPage = 25, cacheDir } = options

	// Use provided model or create new one
	const model = providedModel ?? createModel(modelOptions)

	// Get markdown files sorted by page
	const markdownFiles = files.filter((f): f is Extract<OutputFile, { type: 'markdown' }> => f.type === 'markdown').sort((a, b) => a.page - b.page)

	const totalPages = markdownFiles.length

	if (totalPages === 0) {
		throw new Error('No markdown pages provided')
	}

	// Determine initial chunk size (as count, not index)
	const initialChunkSize = Math.min(initialPages, totalPages, maxPage)

	console.log(`Analyzing first ${initialChunkSize} pages for TOC...`)
	// 0-based: pages 0 to initialChunkSize-1
	let result = await analyzePagesForToc(files, 0, initialChunkSize - 1, model, cacheDir)

	// If no TOC found in initial pages, stop
	if (!result.hasToc) {
		console.log('No TOC found in the initial pages')
		return { found: false }
	}

	// TOC was found (0-based)
	let currentEndPage = result.tocEndPage ?? initialChunkSize - 1
	const startPage = result.tocStartPage ?? 0

	console.log(`TOC found starting at page ${startPage} (0-based)`)

	// Assume TOC continues and analyze more pages one by one until has_toc = false
	let currentPage = initialChunkSize - 1 // 0-based index of last analyzed page
	while (currentPage < Math.min(totalPages - 1, maxPage - 1)) {
		currentPage++
		console.log(`Analyzing page ${currentPage} (0-based)...`)

		result = await analyzePagesForToc(files, currentPage, currentPage, model, cacheDir)

		if (result.hasToc) {
			// This page still contains TOC
			currentEndPage = currentPage
		} else {
			// This page doesn't contain TOC, so previous page was the end
			console.log(`Page ${currentPage} does not contain TOC, stopping`)
			break
		}
	}

	console.log(`TOC detected from page ${startPage} to page ${currentEndPage} (0-based)`)
	return {
		found: true,
		startPage,
		endPage: currentEndPage
	}
}
