import { parseFileOcrPatch, type OcrResponse, type OcrProvider } from './parseFileOcr.js'
import { processOCRResponse } from './processOCRResponse.js'
import type { OutputFile } from './types.js'
import type { InputSource, ImageLoadOptions } from './loadFile.js'

/**
 * Escapes special regex characters in a string
 */
function escapeRegex(str: string): string {
	return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Renames files with clean sequential numbering.
 * Markdown files: {sequenceNum}_page[_{bookTitle}].md
 * Image files: {batchPrefix}_{originalName}
 * Also updates markdown image references to use the new prefixed names.
 */
export function prefixBatchName(files: OutputFile[], batchPrefix: string, startSequence: number, bookTitle?: string): OutputFile[] {
	let currentSequence = startSequence

	// Sanitize book title for filename use
	const sanitizedTitle = bookTitle
		? bookTitle
				.toLowerCase()
				.replace(/[^a-z0-9]+/g, '_')
				.replace(/^_+|_+$/g, '')
				.substring(0, 50) // Limit length
		: undefined

	const clonedFiles: OutputFile[] = files.map((file) => {
		if (file.type === 'markdown') {
			const sequenceStr = String(currentSequence).padStart(3, '0')
			const pageNum = currentSequence - 1 // 0-based page number
			currentSequence++

			const fileName = sanitizedTitle ? `${sequenceStr}_page_${sanitizedTitle}.md` : `${sequenceStr}_page.md`

			return {
				...file,
				file_name: fileName,
				content: file.content,
				page: pageNum,
				orginal_page_contrib: file.orginal_page_contrib ? [...file.orginal_page_contrib] : undefined,
				header: file.header,
				footer: file.footer
			}
		} else {
			return {
				...file,
				file_name: `${batchPrefix}${file.file_name}`,
				content: file.content,
				annotation: file.annotation ? { ...file.annotation } : undefined
			}
		}
	})

	// Update image references in markdown files
	for (const file of files) {
		if (file.type === 'image') {
			const oldName = file.file_name
			const newName = `${batchPrefix}${oldName}`

			// Match ![any label](oldName) - the path is what matters
			const imageRefRegex = new RegExp(`!\\[[^\\]]*\\]\\(${escapeRegex(oldName)}\\)`, 'g')

			// Update all markdown files and count replacements
			let totalReplacements = 0
			for (const f of clonedFiles) {
				if (f.type === 'markdown') {
					const matches = f.content.match(imageRefRegex)
					if (matches) {
						totalReplacements += matches.length
						console.log(`[prefixBatchName] Replacing ${matches.length}x "${oldName}" -> "${newName}" in ${f.file_name}`)
					}
					f.content = f.content.replace(imageRefRegex, `![${newName}](${newName})`)
				}
			}

			if (totalReplacements === 0) {
				throw new Error(`[prefixBatchName] No replacements found for image "${oldName}" -> "${newName}". Image reference may be missing or malformed.`)
			}
		}
	}

	return clonedFiles
}

export interface MergeBatchesOptions {
	/** Input source (PDF, single image, or image sequence) */
	source: InputSource
	/** Cache directory for OCR results */
	cacheDir: string
	/** Optional book title for filename generation */
	bookTitle?: string
	/** Maximum file size in MB (default: 25) */
	maxSizeMb?: number
	/** Maximum number of sequential pages (default: 1000) */
	maxSeqPages?: number
	/** OCR provider (default: 'dots-1.0') */
	provider?: OcrProvider
	/** Override prompt name */
	promptName?: string
	/** Last page to process inclusive, 0-based (default: last page) */
	toPage?: number
	/** Image scaling options (DPI, max-edge clamp) */
	imageOptions?: ImageLoadOptions
}

/**
 * Processes any input source via OCR and returns OutputFiles.
 * Automatically handles segmentation based on file size and page count limits.
 */
export async function mergeBatches(opts: MergeBatchesOptions): Promise<OutputFile[]> {
	const { source, cacheDir, bookTitle, maxSizeMb, maxSeqPages, provider, promptName, toPage, imageOptions } = opts

	console.log(`Processing source: ${source.type}`)

	const ocrResponses: OcrResponse[] = await parseFileOcrPatch({
		source,
		includeImageBase64: true,
		cacheDir,
		maxSizeMb,
		maxSeqPages,
		provider,
		promptName,
		toPage,
		imageOptions
	})

	// Process each OcrResponse and prefix to avoid image reference conflicts
	let allFiles: OutputFile[] = []
	let currentPage = 0

	for (let i = 0; i < ocrResponses.length; i++) {
		const ocrResponse = ocrResponses[i]

		// Convert this response to OutputFile[]
		const files = processOCRResponse(ocrResponse)

		// Prefix files for this batch
		const prefixedFiles = prefixBatchName(files, `batch-${i}-`, currentPage, bookTitle)
		currentPage += files.filter((f) => f.type === 'markdown').length

		allFiles = [...allFiles, ...prefixedFiles]
	}

	return allFiles
}
