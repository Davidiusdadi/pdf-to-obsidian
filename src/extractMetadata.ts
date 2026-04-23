import { EXTRACT_METADATA_PROMPT } from './prompts/extract_metadata.js'
import type { BaseChatModel } from '@langchain/core/language_models/chat_models'
import { z } from 'zod'
import { readCache, writeCache, type PromptCacheOptions } from './ocrCache.js'

const ExtractMetadataSchema = z.object({
	title: z.string().optional().describe('The title of the book'),
	sub_title: z.string().optional().describe('Optional subtitle of the book'),
	author: z.string().optional().describe('Author(s) of the book'),
	copyright: z.string().optional().describe('Copyright information if mentioned'),
	ISBN: z.string().optional().describe('ISBN if present'),
	publisher: z.string().optional().describe('Publisher if specified'),
	website: z.string().optional().describe('Website URL if present')
})

export interface BookMetadata {
	title?: string
	sub_title?: string
	author?: string
	copyright?: string
	ISBN?: string
	publisher?: string
	website?: string
}

export interface MetadataExtractionResult {
	metadata: BookMetadata
}

export interface ExtractMetadataOptions {
	/** Cache directory for LLM responses */
	cacheDir: string
}

/**
 * Extracts metadata from the first N markdown pages of a book using LangChain.
 *
 * @param combinedContent - Combined markdown content from pages
 * @param model - LangChain chat model instance
 * @param options - Options including cache directory
 * @returns Promise with metadata
 */
export async function extractMetadata(combinedContent: string, model: BaseChatModel, options: ExtractMetadataOptions): Promise<MetadataExtractionResult> {
	const { cacheDir } = options

	// Extract model identifier from the model instance
	const modelId = model._modelType()

	// Try to read from cache
	const cacheOpts: PromptCacheOptions = {
		cacheDir,
		params: {
			operation: 'extract_metadata',
			model: modelId,
			prompt: EXTRACT_METADATA_PROMPT,
			content: combinedContent
		}
	}

	const cached = readCache<MetadataExtractionResult>(cacheOpts)
	if (cached) {
		return cached
	}

	// Use JSON Schema format directly for compatibility
	const metadataJsonSchema = {
		type: 'object',
		properties: {
			title: { type: 'string', description: 'The title of the book' },
			sub_title: { type: 'string', description: 'Optional subtitle of the book' },
			author: { type: 'string', description: 'Author(s) of the book' },
			copyright: { type: 'string', description: 'Copyright information if mentioned' },
			ISBN: { type: 'string', description: 'ISBN if present' },
			publisher: { type: 'string', description: 'Publisher if specified' },
			website: { type: 'string', description: 'Website URL if present' }
		},
		additionalProperties: false
	}

	const modelWithStructuredOutput = model.withStructuredOutput(metadataJsonSchema)

	const result = await modelWithStructuredOutput.invoke(`${EXTRACT_METADATA_PROMPT}\n\n## Book Pages:\n\n${combinedContent}`)

	const extractionResult: MetadataExtractionResult = { metadata: result as BookMetadata }

	// Write to cache
	writeCache({ ...cacheOpts, data: extractionResult })

	return extractionResult
}
