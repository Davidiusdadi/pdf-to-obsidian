import type { OutputFile } from './types.js'
import type { ChapterBreadcrumb } from './calcPageChapterProgress.js'
import * as path from 'path'
import { stringify as stringifyYaml } from 'yaml'

export interface AddFrontMatterOptions {
	/** The original PDF filename (without path) */
	pdfFileName: string
	/** Directory where markdown files will be written */
	markdownDir: string
	/** Optional map of page number to chapter breadcrumbs */
	chapterProgress?: Map<number, ChapterBreadcrumb[]>
}

/**
 * Adds YAML frontmatter to all markdown files with navigation and PDF links
 *
 * @param files - Array of OutputFile objects
 * @param options - Options including PDF filename and markdown directory
 * @returns Updated array of OutputFile objects with frontmatter
 */
export function addFrontMatter(files: OutputFile[], options: AddFrontMatterOptions): OutputFile[] {
	const { pdfFileName, markdownDir, chapterProgress } = options

	// Separate markdown and non-markdown files
	const markdownFiles = files.filter((f): f is Extract<OutputFile, { type: 'markdown' }> => f.type === 'markdown')
	const otherFiles = files.filter((f) => f.type !== 'markdown')

	// Sort markdown files by page to ensure correct ordering
	const sortedMarkdown = [...markdownFiles].sort((a, b) => a.page - b.page)

	// Add frontmatter to each markdown file
	const updatedMarkdown = sortedMarkdown.map((file, idx) => {
		const pdfPage = file.page + 1 // Convert 0-based to 1-based for PDF viewer

		// Calculate next and previous page file names
		const previousFile = idx > 0 ? sortedMarkdown[idx - 1] : null
		const nextFile = idx < sortedMarkdown.length - 1 ? sortedMarkdown[idx + 1] : null

		// Build frontmatter object
		const frontmatterObj: Record<string, any> = {
			pdf_page: `[[${pdfFileName}#page=${pdfPage}]]`
		}

		// Navigation
		if (previousFile) {
			const fileName = path.basename(previousFile.file_name)
			frontmatterObj.previous_page = `[${fileName}](./${fileName})`
		} else {
			frontmatterObj.previous_page = ''
		}

		if (nextFile) {
			const fileName = path.basename(nextFile.file_name)
			frontmatterObj.next_page = `[${fileName}](./${fileName})`
		} else {
			frontmatterObj.next_page = ''
		}

		// Chapter breadcrumbs with links
		if (chapterProgress && chapterProgress.has(file.page)) {
			const breadcrumbs = chapterProgress.get(file.page)!

			// For each breadcrumb, we need to find the file that corresponds to its start page
			// The start page is: current page - (currentPage - 1)
			const breadcrumbParts: string[] = []

			breadcrumbs.forEach((b) => {
				const chapterStartPage = file.page - (b.currentPage - 1)
				// Find the file with this page number
				const chapterFile = sortedMarkdown.find((f) => f.page === chapterStartPage)

				if (chapterFile) {
					const fileName = path.basename(chapterFile.file_name)
					breadcrumbParts.push(`[${b.heading}](./${fileName})`)
					breadcrumbParts.push(`(${b.currentPage}/${b.totalPages})`)
				} else {
					// Fallback if file not found
					breadcrumbParts.push(`${b.heading}`)
					breadcrumbParts.push(`(${b.currentPage}/${b.totalPages})`)
				}
			})

			frontmatterObj.breadcrumb = breadcrumbParts
		}

		// Serialize to YAML
		const yamlContent = stringifyYaml(frontmatterObj, {
			indent: 2,
			lineWidth: 0
		})

		const frontmatter = '---\n' + yamlContent + '---'

		// Combine frontmatter with existing content
		const newContent = `${frontmatter}\n\n${file.content}`

		return {
			...file,
			content: newContent
		}
	})

	return [...updatedMarkdown, ...otherFiles]
}
