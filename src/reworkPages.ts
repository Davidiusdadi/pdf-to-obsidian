import { OutputFile } from './types.js'

/**
 * Represents a markdown heading with its content
 */
interface Chapter {
	/** The heading text (without the # symbols) */
	heading: string
	/** The full markdown content of this chapter (including the heading) */
	content: string
	/** Heading level (1-6) */
	level: number
}

/**
 * Sanitizes a heading to create a valid filename
 */
function sanitizeFilename(heading: string): string {
	return heading
		.trim()
		.replace(/[^\w\s-]/g, '') // Remove special characters except spaces and hyphens
		.replace(/\s+/g, '_') // Replace spaces with underscores
		.replace(/_+/g, '_') // Collapse multiple underscores
		.replace(/^_+|_+$/g, '') // Remove leading/trailing underscores
		.toLowerCase()
}

/**
 * Parses markdown content to extract headings and split into chapters
 */
function parseMarkdownChapters(combinedMarkdown: string): Chapter[] {
	const lines = combinedMarkdown.split('\n')
	const chapters: Chapter[] = []
	let currentChapter: { heading: string; level: number; lines: string[] } | null = null

	for (const line of lines) {
		// Match markdown headings (# ## ### etc.)
		const headingMatch = line.match(/^(#{1,6})\s+(.+)$/)

		if (headingMatch) {
			// Save previous chapter if exists
			if (currentChapter) {
				chapters.push({
					heading: currentChapter.heading,
					level: currentChapter.level,
					content: currentChapter.lines.join('\n')
				})
			}

			// Start new chapter
			const level = headingMatch[1].length
			const heading = headingMatch[2].trim()
			currentChapter = {
				heading,
				level,
				lines: [line] // Include the heading line
			}
		} else if (currentChapter) {
			// Add line to current chapter
			currentChapter.lines.push(line)
		}
		// Lines before first heading are ignored
	}

	// Save last chapter
	if (currentChapter) {
		chapters.push({
			heading: currentChapter.heading,
			level: currentChapter.level,
			content: currentChapter.lines.join('\n')
		})
	}

	return chapters
}

export interface ReworkPagesOptions {
	/**
	 * Maximum number of pages in the document. Used to calculate padding for page numbers.
	 * @example If maxPages is 150, page numbers will be padded to 3 digits (001, 002, ..., 150)
	 */
	maxPages: number
	/**
	 * Optional function to inject a custom string between the page number and heading.
	 * Receives the page number (1-based) and returns a string to insert.
	 * @example (pageNum) => `part${Math.ceil(pageNum / 10)}_`
	 */
	injectString?: (pageNumber: number) => string
}

/**
 * Reworks markdown pages by splitting at headings and creating chapter-based files.
 *
 * - Parses all markdown pages looking for `#`-style markdown headings
 * - Removes old page-based markdown files
 * - Creates new markdown files split at headings
 * - Each new file is named after the heading
 * - Content is the full chapter content
 * - Image files are preserved unchanged
 *
 * @param files - Array of OutputFile objects (markdown and images)
 * @param options - Configuration for filename generation
 * @returns New array with chapter-based markdown files and original image files
 */
export function reworkPages(files: OutputFile[], options: ReworkPagesOptions): OutputFile[] {
	const { maxPages, injectString } = options
	// Separate markdown and non-markdown files
	const markdownFiles = files.filter((f): f is Extract<OutputFile, { type: 'markdown' }> => f.type === 'markdown')
	const nonMarkdownFiles = files.filter((f) => f.type !== 'markdown')

	// Combine all markdown content
	const combinedMarkdown = markdownFiles.map((f) => f.content).join('\n\n')

	// Parse into chapters
	const chapters = parseMarkdownChapters(combinedMarkdown)

	// Calculate padding based on maxPages
	const padding = maxPages > 999 ? 4 : maxPages > 99 ? 3 : maxPages > 9 ? 2 : 1

	// Track current page number across chapters
	let currentPageNum = 1

	// Handle duplicate filenames by adding numeric suffixes
	const filenameSet = new Set<string>()
	function getUniqueFilename(heading: string, pageNumber: number, iter = 0): string {
		const baseName = sanitizeFilename(heading)
		// Pad page number based on maxPages
		const paddedPageNum = String(pageNumber).padStart(padding, '0')
		// Inject custom string if provided
		const injected = injectString ? injectString(pageNumber) : ''
		const filename = iter === 0 ? `${paddedPageNum}_${injected}${baseName}.md` : `${paddedPageNum}_${injected}${baseName}_${iter}.md`

		if (!filenameSet.has(filename)) {
			filenameSet.add(filename)
			return filename
		}
		return getUniqueFilename(heading, pageNumber, iter + 1)
	}

	// Create new markdown files from chapters
	const newMarkdownFiles: OutputFile[] = chapters.map((chapter, idx) => {
		const pageNum = currentPageNum
		currentPageNum++ // Increment for next chapter

		// Get the original file for this chapter to preserve header/footer
		const originalFile = markdownFiles[idx] || markdownFiles[0]

		return {
			type: 'markdown' as const,
			file_name: getUniqueFilename(chapter.heading, pageNum),
			content: chapter.content,
			page: pageNum - 1, // 0-based page number
			orginal_page_contrib: originalFile?.orginal_page_contrib,
			header: originalFile?.header,
			footer: originalFile?.footer
		}
	})

	// Return new markdown files + preserved non-markdown files
	return [...newMarkdownFiles, ...nonMarkdownFiles]
}
