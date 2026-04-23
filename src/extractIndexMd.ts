import { OutputFile } from './types.js'
import { createModel, type CreateModelOptions } from './model/langchain.js'
import type { BaseChatModel } from '@langchain/core/language_models/chat_models'
import { extractMetadata, type BookMetadata, type MetadataExtractionResult } from './extractMetadata.js'
import { extractToc, type TocEntry, type TocExtractionResult } from './extractToc.js'

export interface ExtractIndexOptions {
	/** Number of pages to analyze (default: 15) */
	maxPages?: number
	/** Model configuration options */
	modelOptions?: CreateModelOptions
	/** Pre-configured model instance (overrides modelOptions) */
	model?: BaseChatModel
	/** Cache directory for LLM responses (mandatory) */
	cacheDir: string
}

export interface ExtractIndexResult {
	/** True if table of contents was found */
	found: boolean
	/** Extracted TOC entries as structured array (only if found) */
	toc?: TocEntry[]
	/** Extracted metadata */
	metadata: BookMetadata
}

// Re-export types for backwards compatibility
export type { BookMetadata, TocEntry, MetadataExtractionResult, TocExtractionResult }

/**
 * Extracts table of contents and metadata from the first N markdown pages of a book.
 * Uses LangChain with Anthropic Claude by default, but supports custom model instances.
 *
 * @param files - Array of OutputFile objects (markdown and images)
 * @param options - Configuration options (cacheDir is mandatory)
 * @returns Promise with extraction result
 */
export async function extractIndexMd(files: OutputFile[], options: ExtractIndexOptions): Promise<ExtractIndexResult> {
	const { maxPages = 15, modelOptions, model: providedModel, cacheDir } = options

	// Use provided model or create new one
	const model = providedModel ?? createModel(modelOptions)

	// Filter only markdown files and take first N pages
	const markdownFiles = files.filter((f): f is Extract<OutputFile, { type: 'markdown' }> => f.type === 'markdown').slice(0, maxPages)

	if (markdownFiles.length === 0) {
		throw new Error('No markdown files found in the provided files array')
	}

	// Combine markdown content
	const combinedContent = markdownFiles.map((f, idx) => `### Page ${idx + 1} (${f.file_name})\n\n${f.content}`).join('\n\n---\n\n')

	// Extract metadata and TOC in parallel, with caching support
	const [metadataResult, tocResult] = await Promise.all([extractMetadata(combinedContent, model, { cacheDir }), extractToc(combinedContent, model, { cacheDir })])

	return {
		found: tocResult.found,
		toc: tocResult.entries,
		metadata: metadataResult.metadata
	}
}
