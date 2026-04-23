import { EXTRACT_TOC_PROMPT } from './prompts/extract_toc.js'
import type { BaseChatModel } from '@langchain/core/language_models/chat_models'
import { z } from 'zod'
import { readCache, writeCache, type PromptCacheOptions } from './ocrCache.js'

const TocEntrySchema = z.object({
	heading: z.string().describe('The heading/chapter/section title'),
	page_num: z.string().optional().describe('Page number if available'),
	indent_level: z.number().describe('Indentation level: 0 for main chapters, 1 for sub-chapters, 2 for sub-sub-chapters, etc.')
})

const ExtractTocSchema = z.object({
	entries: z.array(TocEntrySchema).describe('Array of table of contents entries')
})

export interface TocEntry {
	heading: string
	page_num?: string
	indent_level: number
}

export interface TocExtractionResult {
	found: boolean
	entries?: TocEntry[]
}

export interface ExtractTocOptions {
	/** Cache directory for LLM responses */
	cacheDir: string
}

/**
 * Extracts table of contents from the first N markdown pages of a book using LangChain.
 *
 * @param combinedContent - Combined markdown content from pages
 * @param model - LangChain chat model instance
 * @param options - Options including cache directory
 * @returns Promise with TOC result
 */
export async function extractToc(combinedContent: string, model: BaseChatModel, options: ExtractTocOptions): Promise<TocExtractionResult> {
	const { cacheDir } = options

	// Extract model identifier from the model instance
	const modelId = model._modelType()

	// Try to read from cache
	const cacheOpts: PromptCacheOptions = {
		cacheDir,
		params: {
			operation: 'extract_toc',
			model: modelId,
			prompt: EXTRACT_TOC_PROMPT,
			content: combinedContent
		}
	}

	const cached = readCache<TocExtractionResult>(cacheOpts)
	if (cached) {
		return cached
	}

	// Use JSON Schema format directly for compatibility
	const tocJsonSchema = {
		type: 'object',
		properties: {
			tool_choice: {
				type: 'string',
				enum: ['extract_toc', 'no_toc_found'],
				description: 'Whether a TOC was found or not'
			},
			entries: {
				type: 'array',
				description: 'Array of table of contents entries (only if tool_choice is extract_toc)',
				items: {
					type: 'object',
					properties: {
						heading: {
							type: 'string',
							description: 'The heading/chapter/section title'
						},
						page_num: {
							type: 'number',
							description: 'Page number if available'
						},
						indent_level: {
							type: 'number',
							description: 'Indentation level: 0 for main chapters, 1 for sub-chapters, 2 for sub-sub-chapters, etc.'
						}
					},
					required: ['heading', 'indent_level'],
					additionalProperties: false
				}
			}
		},
		required: ['tool_choice'],
		additionalProperties: false
	}

	const modelWithStructuredOutput = model.withStructuredOutput(tocJsonSchema)

	const result = (await modelWithStructuredOutput.invoke(`${EXTRACT_TOC_PROMPT}\n\n## Book Pages:\n\n${combinedContent}`)) as {
		tool_choice: 'extract_toc' | 'no_toc_found'
		entries?: TocEntry[]
	}

	const extractionResult: TocExtractionResult = result.tool_choice === 'no_toc_found' ? { found: false } : { found: true, entries: result.entries }

	// Write to cache
	writeCache({ ...cacheOpts, data: extractionResult })

	return extractionResult
}
