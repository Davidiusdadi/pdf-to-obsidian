import matter from 'gray-matter'
import { stringify as stringifyYaml } from 'yaml'
import type { OutputFile } from '../types.js'

export interface PromoteHeaderFooterOptions {
	/** YAML key name for the page header. Default: 'header'. */
	headerKey?: string
	/** YAML key name for the page footer. Default: 'footer'. */
	footerKey?: string
}

/**
 * Factory: returns a `hook_preprocess_page`-shaped function that promotes the
 * page's `header`/`footer` fields into YAML frontmatter under configurable keys.
 *
 * Default output shape:
 *   ---
 *   pdf_page: …
 *   header: "Running title"
 *   footer: "42"
 *   ---
 *
 *   <body markdown>
 *
 * Usage:
 *   workflowPDFtoObsidianMd({ ..., hook_preprocess_page: markdownPromoteHeaderFooterToFrontmatter() })
 *   // or with custom keys:
 *   markdownPromoteHeaderFooterToFrontmatter({ headerKey: 'page_header', footerKey: 'page_footer' })
 */
export function markdownPromoteHeaderFooterToFrontmatter(
	opts: PromoteHeaderFooterOptions = {}
): (file: OutputFile) => OutputFile {
	const headerKey = opts.headerKey ?? 'header'
	const footerKey = opts.footerKey ?? 'footer'

	return (file) => {
		if (file.type !== 'markdown') return file
		if (!file.header && !file.footer) return file

		const parsed = matter({ content: file.content })
		const data: Record<string, any> = { ...parsed.data }
		if (file.header) data[headerKey] = file.header
		if (file.footer) data[footerKey] = file.footer

		const yaml = stringifyYaml(data, { indent: 2, lineWidth: 0 })
		const trailingNl = file.content.endsWith('\n') && !parsed.content.endsWith('\n') ? '\n' : ''
		const content = `---\n${yaml}---\n\n${parsed.content}${trailingNl}`
		return { ...file, content }
	}
}
