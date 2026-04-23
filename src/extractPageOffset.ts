import type { BaseChatModel } from '@langchain/core/language_models/chat_models'
import type { TocDetectionResult } from './detectToc.js'
import type { TocEntry } from './extractToc.js'
import type { OutputFile } from './types.js'
import { readCache, writeCache, type PromptCacheOptions } from './ocrCache.js'

export interface ExtractPageOffsetOptions {
	/** Cache directory for LLM responses */
	cacheDir: string
	/** Number of pages to analyze after TOC ends (default: 7) */
	pagesToAnalyze?: number
}

export interface PageOffsetResult {
	/** The calculated offset between TOC page numbers and PDF indices */
	offset: number
	/** Confidence in the calculation (0-1) */
	confidence?: number
	/** Explanation of how the offset was determined */
	reasoning?: string
}

/**
 * Extracts the page offset by comparing TOC page numbers with actual PDF page indices.
 *
 * The offset is calculated by analyzing the first N pages after the TOC ends and comparing
 * their content with the page numbers listed in the TOC.
 *
 * @param tocDetection - TOC detection result from detectToc
 * @param tocEntries - TOC entries from extractToc
 * @param files - Array of OutputFile objects (markdown pages with header, content, footer)
 * @param model - LangChain chat model instance
 * @param options - Options including cache directory
 * @returns Promise with page offset result
 */
export async function extractPageOffset(
	tocDetection: TocDetectionResult,
	tocEntries: TocEntry[],
	files: OutputFile[],
	model: BaseChatModel,
	options: ExtractPageOffsetOptions
): Promise<PageOffsetResult> {
	const { cacheDir, pagesToAnalyze = 7 } = options

	if (!tocDetection.found || tocDetection.endPage === undefined || tocDetection.endPage === null) {
		throw new Error(`TOC must be detected before extracting page offset (found: ${tocDetection.found}, endPage: ${tocDetection.endPage})`)
	}

	if (!tocEntries || tocEntries.length === 0) {
		throw new Error('TOC entries must be extracted before determining page offset')
	}

	// Extract model identifier from the model instance
	const modelId = model._modelType()

	// Filter markdown files and get pages after TOC ends
	const markdownFiles = files.filter((f): f is Extract<OutputFile, { type: 'markdown' }> => f.type === 'markdown')
	const startPage = tocDetection.endPage + 1 // 0-based
	const endPage = Math.min(startPage + pagesToAnalyze - 1, markdownFiles.length - 1)

	const pagesToCheck = markdownFiles.filter((f) => f.page >= startPage && f.page <= endPage).sort((a, b) => a.page - b.page)

	if (pagesToCheck.length === 0) {
		throw new Error('No pages available after TOC to analyze')
	}

	// Combine page content with header and footer
	// Show actual PDF page numbers so LLM can calculate offset from PDF to book pages
	const combinedContent = pagesToCheck
		.map((file) => {
			const pdfPageNum = file.page + 1 // Convert 0-based index to 1-based page number
			let content = `### PDF Page ${pdfPageNum}\n\n`

			if (file.header) {
				content += `**Header:** ${file.header}\n\n`
			}

			content += file.content + '\n\n'

			if (file.footer) {
				content += `**Footer:** ${file.footer}\n\n`
			}

			return content
		})
		.join('\n---\n\n')

	// Format TOC entries for the prompt
	const tocSummary = tocEntries
		.slice(0, 10) // First 10 entries
		.map((entry) => `${entry.heading}${entry.page_num ? ` - Page ${entry.page_num}` : ''}`)
		.join('\n')

	// Try to read from cache
	const cacheOpts: PromptCacheOptions = {
		cacheDir,
		params: {
			operation: 'extract_page_offset',
			model: modelId,
			toc_summary: tocSummary,
			content: combinedContent,
			start_page: startPage,
			end_page: endPage
		}
	}

	const cached = readCache<PageOffsetResult>(cacheOpts)
	if (cached) {
		return cached
	}

	// Define the tool schema for reporting offset
	const toolSchema = {
		type: 'object',
		properties: {
			reasoning: {
				type: 'string',
				description: 'Detailed explanation of how the offset was determined, including which pages were matched and what evidence was used'
			},
			confidence: {
				type: 'number',
				description: 'Confidence level in this calculation (0-1 scale)',
				minimum: 0,
				maximum: 1
			},
			offset: {
				type: 'number',
				description: 'The calculated offset between TOC page numbers and PDF page indices. For example, if TOC says page 1 but it appears at PDF index 10, the offset is 9.'
			}
		},
		required: ['reasoning', 'confidence', 'offset'],
		additionalProperties: false
	}

	const modelWithStructuredOutput = model.withStructuredOutput(toolSchema)

	const prompt = `You are analyzing a book to determine the page offset between the Table of Contents (TOC) page numbers and where the content actually appears.

## Your Task
Determine how many pages off the TOC page numbers are from where the content actually appears in the PDF.

## TOC Entries (first 10)
${tocSummary}

## Pages to Analyze
Below are ${pagesToCheck.length} consecutive pages that appear after the TOC ends.
${combinedContent}

## Instructions
1. Look for clues in headers, footers, and content that indicate what page number the book thinks these are
2. Try to match content from these pages with entries in the TOC
3. Calculate the offset between where the TOC says content appears and where it actually is
4. Report your findings using the provided tool — specify them in this order: \`reasoning\`, \`confidence\`, \`offset\`

## Example
If the TOC says "Chapter 1 - Page 1" and you find Chapter 1 starts on Page 10 above, the offset is 9.
If the footer shows "Page 5" and that's Page 12 above, the offset is 7.

Please analyze carefully and report the offset with your reasoning.`

	const llmResult = (await modelWithStructuredOutput.invoke(prompt)) as PageOffsetResult

	// Use the LLM's offset directly - no adjustment needed
	// The LLM calculates the offset between book page numbers and the sequential pages we showed it
	const result: PageOffsetResult = {
		offset: llmResult.offset,
		confidence: llmResult.confidence,
		reasoning: llmResult.reasoning
	}

	// Write to cache
	writeCache({ ...cacheOpts, data: result })

	return result
}
