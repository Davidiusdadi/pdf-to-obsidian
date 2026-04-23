import { OutputFile } from './types.js'

/**
 * Represents a markdown fragment - either content with a heading or content without a heading
 */
interface Fragment {
	/** The heading text (without the # symbols), or null if this is headingless content */
	heading: string | null
	/** The full markdown content of this fragment */
	content: string
	/** Heading level (1-6), or null if no heading */
	level: number | null
	/** The page number where this fragment starts */
	page: number
	/** Pages that contributed to this fragment (for headingless content spanning multiple pages) */
	pages: number[]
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
 * Parses markdown content to extract headings and split into fragments.
 * Preserves all content, including text without headings.
 */
function parseMarkdownFragments(markdownFiles: Array<Extract<OutputFile, { type: 'markdown' }>>): Fragment[] {
	const fragments: Fragment[] = []
	let currentFragment: { heading: string | null; level: number | null; lines: string[]; page: number; pages: number[] } | null = null

	for (const file of markdownFiles) {
		const lines = file.content.split('\n')

		for (const line of lines) {
			// Match markdown headings (# ## ### etc.)
			const headingMatch = line.match(/^(#{1,6})\s+(.+)$/)

			if (headingMatch) {
				// Save previous fragment if exists and has content
				if (currentFragment && currentFragment.lines.length > 0) {
					fragments.push({
						heading: currentFragment.heading,
						level: currentFragment.level,
						content: currentFragment.lines.join('\n'),
						page: currentFragment.page,
						pages: currentFragment.pages
					})
				}

				// Start new fragment with heading
				const level = headingMatch[1].length
				const heading = headingMatch[2].trim()
				currentFragment = {
					heading,
					level,
					lines: [line], // Include the heading line
					page: file.page,
					pages: [file.page]
				}
			} else if (currentFragment) {
				// Add line to current fragment
				currentFragment.lines.push(line)
				// Track page contributions
				if (!currentFragment.pages.includes(file.page)) {
					currentFragment.pages.push(file.page)
				}
			} else {
				// Content before first heading - create a headingless fragment
				if (!currentFragment) {
					currentFragment = {
						heading: null,
						level: null,
						lines: [],
						page: file.page,
						pages: [file.page]
					}
				}
				currentFragment.lines.push(line)
			}
		}
	}

	// Save last fragment if exists and has content
	if (currentFragment && currentFragment.lines.length > 0) {
		fragments.push({
			heading: currentFragment.heading,
			level: currentFragment.level,
			content: currentFragment.lines.join('\n'),
			page: currentFragment.page,
			pages: currentFragment.pages
		})
	}

	return fragments
}

export interface ReworkPagesIncrementalOptions {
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
	/**
	 * Callback function to determine if a heading should be merged with the previous content
	 * or if it should start a new file.
	 * @param page - The page number where the heading appears
	 * @param title - The heading text
	 * @returns true to merge with previous content, false to create a new file
	 */
	shouldMergeHeading: (page: number, title: string) => Promise<boolean>
}

/**
 * Incrementally reworks markdown pages by splitting at headings based on a merge callback.
 *
 * - Parses all markdown pages looking for `#`-style markdown headings
 * - Preserves ALL content, including text without headings
 * - For each heading, calls `shouldMergeHeading` to decide whether to merge or split
 * - If merge: appends the fragment to the current OutputFile
 * - If split: creates a new OutputFile starting with that fragment
 * - Headingless content is always merged with the previous or next fragment
 * - Tracks `orginal_page_contrib` to record which original pages contributed to each output file
 * - Image files are preserved unchanged
 *
 * @param files - Array of OutputFile objects (markdown and images)
 * @param options - Configuration including the shouldMergeHeading callback
 * @returns Promise resolving to new array with chapter-based markdown files and original image files
 */
export async function reworkPagesIncremental(files: OutputFile[], options: ReworkPagesIncrementalOptions): Promise<OutputFile[]> {
	const { maxPages, injectString, shouldMergeHeading } = options

	// Separate markdown and non-markdown files
	const markdownFiles = files.filter((f): f is Extract<OutputFile, { type: 'markdown' }> => f.type === 'markdown')
	const nonMarkdownFiles = files.filter((f) => f.type !== 'markdown')

	// Parse into fragments
	const fragments = parseMarkdownFragments(markdownFiles)

	if (fragments.length === 0) {
		return [...nonMarkdownFiles]
	}

	// Calculate padding based on maxPages
	const padding = maxPages > 999 ? 4 : maxPages > 99 ? 3 : maxPages > 9 ? 2 : 1

	// Track current output file being assembled
	const outputFiles: Array<Extract<OutputFile, { type: 'markdown' }>> = []
	let currentOutputFile: Extract<OutputFile, { type: 'markdown' }> | null = null
	let outputFileCounter = 1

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

	/**
	 * Appends a fragment to the current output file or creates a new one
	 */
	async function appendFragment(fragment: Fragment, shouldMerge: boolean): Promise<void> {
		if (!shouldMerge || currentOutputFile === null) {
			// Create a new output file
			if (currentOutputFile !== null) {
				outputFiles.push(currentOutputFile)
			}

			// Use fragment heading or generate a default name for headingless content
			const displayHeading = fragment.heading || `content_page_${fragment.page}`

			currentOutputFile = {
				type: 'markdown',
				file_name: getUniqueFilename(displayHeading, outputFileCounter),
				content: fragment.content,
				page: outputFileCounter,
				orginal_page_contrib: [...fragment.pages]
			}
			outputFileCounter++
		} else {
			// Merge with current output file
			currentOutputFile.content += '\n\n' + fragment.content

			// Add all contributing pages to orginal_page_contrib
			for (const page of fragment.pages) {
				if (!currentOutputFile.orginal_page_contrib.includes(page)) {
					currentOutputFile.orginal_page_contrib.push(page)
				}
			}
		}
	}

	// Process fragments incrementally
	for (let i = 0; i < fragments.length; i++) {
		const fragment = fragments[i]

		// Headingless content is always merged (unless it's the very first fragment)
		if (fragment.heading === null) {
			const shouldMerge = i > 0 // Merge with previous if possible
			await appendFragment(fragment, shouldMerge)
		} else {
			// For content with headings, ask the callback
			const shouldMerge = i === 0 ? false : await shouldMergeHeading(fragment.page, fragment.heading)
			await appendFragment(fragment, shouldMerge)
		}
	}

	// Add the last output file
	if (currentOutputFile !== null) {
		outputFiles.push(currentOutputFile)
	}

	// Return new markdown files + preserved non-markdown files
	return [...outputFiles, ...nonMarkdownFiles]
}
