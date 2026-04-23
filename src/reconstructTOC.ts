import type { OutputFile } from './types.js'

/**
 * Represents a TOC entry reconstructed from markdown headings
 */
export interface ReconstructedTocEntry {
	heading: string
	page_num?: string
	indent_level: number
}

/**
 * Options for reconstructing TOC from markdown headings
 */
export interface ReconstructTocOptions {
	/**
	 * The markdown files to analyze for headings
	 */
	files: OutputFile[]

	/**
	 * Maximum heading level to include (1-6), default: 1 (only h1 headings)
	 */
	max_h_level?: number
	/**
	 * Optional page offset to apply to reconstructed TOC entries
	 */
	pageOffset?: number
}

/**
 * Reconstructs a table of contents from markdown headings when no TOC is detected
 *
 * @param options - Configuration for TOC reconstruction
 * @returns Array of TOC entries reconstructed from markdown headings
 */
export function reconstructTocFromHeadings(options: ReconstructTocOptions): ReconstructedTocEntry[] {
	const { files, max_h_level = 1, pageOffset = 0 } = options

	// Filter to only markdown files
	const markdownFiles = files.filter((f): f is Extract<OutputFile, { type: 'markdown' }> => f.type === 'markdown')

	// Sort files by page number
	const sortedFiles = [...markdownFiles].sort((a, b) => a.page - b.page)

	const tocEntries: ReconstructedTocEntry[] = []

	for (const file of sortedFiles) {
		const lines = file.content.split('\n')

		for (const line of lines) {
			// Match markdown headings (# ## ### etc.)
			const headingMatch = line.match(/^(#{1,6})\s+(.+)$/)

			if (headingMatch) {
				const level = headingMatch[1].length
				const heading = headingMatch[2].trim()
				// Only include headings up to the specified max_h_level
				if (level > max_h_level) continue

				// Calculate page number (1-based) with offset
				const pageNumber = file.page + 1 + pageOffset

				tocEntries.push({
					heading,
					page_num: String(pageNumber),
					indent_level: level - 1 // Convert heading level to indent level (0-5)
				})
			}
		}
	}

	return tocEntries
}
