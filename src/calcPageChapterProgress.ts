import type { OutputFile } from './types.js'
import type { TocEntry } from './extractToc.js'

export interface CalcPageChapterProgressOptions {
	/** TOC entries extracted from the document */
	tocEntries: TocEntry[]
	/** Page offset result from extractPageOffset */
	pageOffset?: { offset: number; confidence?: number }
	/** Minimum confidence threshold to use offset (default: 0.8) */
	minConfidence?: number
}

export interface ChapterBreadcrumb {
	/** Chapter heading */
	heading: string
	/** Current page position within chapter (1-based) */
	currentPage: number
	/** Total pages in chapter */
	totalPages: number
	/** Indent level */
	indentLevel: number
}

interface ChapterWithBounds {
	heading: string
	startPage: number
	endPage: number
	indentLevel: number
	originalIndex: number
}

/**
 * Calculates chapter breadcrumbs for each page based on TOC entries
 *
 * @param files - Array of markdown OutputFile objects
 * @param options - Options including TOC entries and page offset
 * @returns Map of page number to breadcrumb array
 */
export function calcPageChapterProgress(files: OutputFile[], options: CalcPageChapterProgressOptions): Map<number, ChapterBreadcrumb[]> {
	const { tocEntries, pageOffset, minConfidence = 0.8 } = options
	const progressMap = new Map<number, ChapterBreadcrumb[]>()

	// Only proceed if we have TOC entries and sufficient offset confidence
	if (!tocEntries || tocEntries.length === 0) {
		console.debug('[chapter-progress] No TOC entries available')
		return progressMap
	}

	const shouldUseOffset = pageOffset && pageOffset.confidence !== undefined && pageOffset.confidence >= minConfidence

	if (!shouldUseOffset) {
		console.debug('[chapter-progress] Offset confidence too low or not available')
		return progressMap
	}

	console.debug(`[chapter-progress] Using offset: ${pageOffset!.offset} (confidence: ${pageOffset!.confidence})`)

	// Get all markdown files
	const markdownFiles = files.filter((f): f is Extract<OutputFile, { type: 'markdown' }> => f.type === 'markdown')

	if (markdownFiles.length === 0) {
		return progressMap
	}

	const lastPdfPage = markdownFiles[markdownFiles.length - 1].page

	// Convert all TOC entries to chapters with bounds
	const allChapters: ChapterWithBounds[] = []

	for (let i = 0; i < tocEntries.length; i++) {
		const entry = tocEntries[i]
		let pageNum = entry.page_num

		// If no page number, find first child with a page number
		if (!pageNum) {
			for (let j = i + 1; j < tocEntries.length; j++) {
				const nextEntry = tocEntries[j]
				// Stop if we hit an entry at same or lower indent level
				if (nextEntry.indent_level <= entry.indent_level) break
				// Use first child with a page number
				if (nextEntry.page_num) {
					pageNum = nextEntry.page_num
					break
				}
			}
		}

		// Skip if still no page number
		if (!pageNum) continue

		const tocPageNum = parseInt(pageNum)
		// Convert TOC page (1-based) to PDF page (0-based) using offset
		const pdfStartPage = tocPageNum - 1 + pageOffset!.offset

		// Find end page: start of next entry at same or lower indent level, or end of document
		let pdfEndPage = lastPdfPage

		for (let j = i + 1; j < tocEntries.length; j++) {
			const nextEntry = tocEntries[j]
			if (nextEntry.indent_level <= entry.indent_level && nextEntry.page_num) {
				const nextTocPageNum = parseInt(nextEntry.page_num)
				pdfEndPage = nextTocPageNum - 1 + pageOffset!.offset - 1
				break
			}
		}

		allChapters.push({
			heading: entry.heading,
			startPage: pdfStartPage,
			endPage: pdfEndPage,
			indentLevel: entry.indent_level,
			originalIndex: i
		})
	}

	if (allChapters.length === 0) {
		console.debug('[chapter-progress] No chapters with page numbers found')
		return progressMap
	}

	console.debug(`[chapter-progress] Found ${allChapters.length} chapters (all levels):`)
	allChapters.forEach((ch) => {
		console.debug(`  [${ch.indentLevel}] "${ch.heading}" PDF pages ${ch.startPage}-${ch.endPage}`)
	})

	// Calculate breadcrumbs for each page
	for (const file of markdownFiles) {
		const pageNum = file.page
		const breadcrumbs: ChapterBreadcrumb[] = []

		// Find the deepest (most specific) chapter that contains this page
		let deepestChapter: ChapterWithBounds | null = null

		for (const chapter of allChapters) {
			if (pageNum >= chapter.startPage && pageNum <= chapter.endPage) {
				// If we haven't found a chapter yet, or this one is deeper (higher indent)
				if (!deepestChapter || chapter.indentLevel > deepestChapter.indentLevel) {
					deepestChapter = chapter
				}
			}
		}

		if (!deepestChapter) continue

		// Build breadcrumb path from top-level to deepest chapter
		// Walk backwards from the deepest chapter to find all parent chapters
		const chaptersInPath: ChapterWithBounds[] = [deepestChapter]

		// Find parent chapters by looking for chapters with lower indent levels
		// that come before this one and contain its start page
		for (let level = deepestChapter.indentLevel - 1; level >= 0; level--) {
			const parent = allChapters
				.filter(
					(ch) =>
						ch.indentLevel === level &&
						ch.originalIndex < deepestChapter.originalIndex &&
						deepestChapter.startPage >= ch.startPage &&
						deepestChapter.startPage <= ch.endPage
				)
				.sort((a, b) => b.originalIndex - a.originalIndex)[0] // Get the closest one

			if (parent) {
				chaptersInPath.unshift(parent)
			}
		}

		// Build breadcrumb for each chapter in path
		for (const chapter of chaptersInPath) {
			const totalPages = chapter.endPage - chapter.startPage + 1
			const currentPage = pageNum - chapter.startPage + 1 // 1-based

			breadcrumbs.push({
				heading: chapter.heading,
				currentPage,
				totalPages,
				indentLevel: chapter.indentLevel
			})
		}

		if (breadcrumbs.length > 0) {
			progressMap.set(pageNum, breadcrumbs)

			const breadcrumbStr = breadcrumbs.map((b) => `"${b.heading}" (${b.currentPage}/${b.totalPages})`).join(' > ')
			console.debug(`[chapter-progress] Page ${pageNum}: ${breadcrumbStr}`)
		}
	}

	console.debug(`[chapter-progress] Calculated breadcrumbs for ${progressMap.size} pages`)

	return progressMap
}
