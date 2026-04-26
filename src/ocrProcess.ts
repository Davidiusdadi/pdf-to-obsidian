import { writeOut } from './write-out.js'
import fs from 'node:fs'
import path from 'node:path'
import { reworkPages } from './reworkPages.js'
import { patchImageReferencesClassic } from './patchImageReferences.js'
import { getPdfPageCount } from './getPdfPageCount.js'
import { mergeBatches } from './mergeBatches.js'
import { extractIndexMd, type BookMetadata } from './extractIndexMd.js'
import { detectToc } from './detectToc.js'
import { extractPageOffset } from './extractPageOffset.js'
import { createModel } from './model/langchain.js'
import type { OutputFile } from './types.js'
import type { OcrProvider } from './parseFileOcr.js'
import { resolveInputSource, type ImageLoadOptions } from './loadFile.js'
import { stringify as stringifyYaml } from 'yaml'
import { addFrontMatter } from './addFrontMatter.js'
import { calcPageChapterProgress, type ChapterBreadcrumb } from './calcPageChapterProgress.js'
import { reconstructTocFromHeadings } from './reconstructTOC.js'
import { cleanOutputFiles } from './cleanOutputFiles.js'

export type TocStrategy = 'detect' | 'generate_from_h1' | 'ignore'

/**
 * The single OCR processing entry point.
 *
 * Accepts any input — a PDF, a single image, a directory of images, or a glob —
 * and produces a vault-style output: per-page markdown with frontmatter, optional
 * TOC + chapter breadcrumbs, contents.md, and extracted images.
 */
export async function ocrProcess(opts: {
	/** Input path: a `.pdf`, single image, directory of images, or glob pattern */
	input: string
	max_pages?: number
	maxSegmentMb?: number
	output_dir?: string
	/**
	 * TOC strategy chain. Evaluated in order; first one to produce (or terminate) wins.
	 * - `'detect'` — use Claude to parse the book's TOC page. Also extracts metadata.
	 * - `'generate_from_h1'` — reconstruct from markdown heading markers, no LLM.
	 * - `'ignore'` — proceed without a TOC (acts as a chain terminator; never "fails").
	 *
	 * Examples:
	 * - `['detect']` — LLM-detect or abort.
	 * - `['detect', 'generate_from_h1']` — detect, fall back to heading reconstruction; abort if both fail.
	 * - `['detect', 'generate_from_h1', 'ignore']` — same, but continue without a TOC instead of aborting.
	 * - `['ignore']` — skip TOC work entirely.
	 * - Exhausting the list with no match aborts the run.
	 *
	 * Default: `['detect', 'generate_from_h1']`.
	 */
	toc?: TocStrategy[]
	/** OCR provider id (default: 'dots-1.0'). One of the keys in `PROVIDERS`. */
	ocr_provider?: OcrProvider
	/** Override the prompt for this run (defaults to the provider profile's prompt). */
	prompt_name?: string
	/** Use output_dir exactly as given, without appending the input filename */
	output_dir_as_is?: boolean
	hook_preprocess_page?: (file: OutputFile) => Promise<OutputFile> | OutputFile
	/** Image scaling overrides. Merged on top of the provider profile's defaults. */
	image_options?: ImageLoadOptions
}): Promise<{ success: true; output_dir: string } | { success: false; reason: string; output_dir: null }> {
	const { input, max_pages, maxSegmentMb = 25, output_dir: providedOutputDir, ocr_provider, prompt_name, output_dir_as_is, image_options } = opts
	const tocStrategies: TocStrategy[] = opts.toc ?? ['detect', 'generate_from_h1']

	const file_name_wo_ext = path.basename(input, path.extname(input))

	// Determine output directory - use provided one with filename appended, or default to input directory with filename
	const output_dir = output_dir_as_is && providedOutputDir ? providedOutputDir : providedOutputDir ? path.join(providedOutputDir, file_name_wo_ext) : path.join(path.dirname(input), file_name_wo_ext)
	const cache_dir = path.join(output_dir, '.cache')
	const page_output_dir = path.join(output_dir, 'pages')
	const image_dir = path.join(output_dir, 'img')

	// Ensure output directory exists for caching
	if (!fs.existsSync(output_dir)) {
		fs.mkdirSync(output_dir, { recursive: true })
	}

	if (!fs.existsSync(page_output_dir)) {
		fs.mkdirSync(page_output_dir, { recursive: false })
	}

	// Clean previous output files (preserves cache)
	console.log('Cleaning previous output files...')
	cleanOutputFiles(output_dir, ['pages', 'img'])

	// Process input via mergeBatches (automatic segmentation)
	let prepared = await mergeBatches({
		source: resolveInputSource(input),
		cacheDir: cache_dir,
		maxSizeMb: maxSegmentMb,
		provider: ocr_provider,
		promptName: prompt_name,
		toPage: max_pages !== undefined ? max_pages - 1 : undefined,
		imageOptions: image_options
	})

	// mv markdown files to ./pages (use relative path)
	prepared = prepared.map((file) => {
		if (file.type === 'markdown') {
			return {
				...file,
				file_name: path.join('pages', file.file_name)
			}
		}
		return file
	})

	// Update image paths and references
	prepared = patchImageReferencesClassic({
		files: prepared,
		image_dir: image_dir,
		markdown_dir: page_output_dir
	})

	// split files on each section
	// prepared = reworkPages(prepared, {
	// 	maxPages: prepared.filter((p) => p.type === 'markdown').length
	// })

	if (!fs.existsSync(image_dir)) {
		fs.mkdirSync(image_dir, { recursive: false })
	}

	let tocEntries: Array<{ heading: string; page_num?: string; indent_level: number }> | undefined
	let pageOffsetResult: { offset: number; confidence: number; reasoning: string } | undefined
	let indexMetadata: BookMetadata = {}
	let resolvedVia: TocStrategy | 'none' = 'none'

	for (const strategy of tocStrategies) {
		if (strategy === 'detect') {
			console.log('Detecting table of contents location...')
			const tocDetection = await detectToc({ files: prepared, cacheDir: cache_dir })
			console.log(`TOC detection: found=${tocDetection.found}, startPage=${tocDetection.startPage}, endPage=${tocDetection.endPage}`)

			console.log('Extracting metadata and table of contents...')
			const indexResult = await extractIndexMd(prepared, { cacheDir: cache_dir, maxPages: 15 })
			console.log(`Index extraction: found=${indexResult.found}, tocEntries=${indexResult.toc?.length ?? 0}, title="${indexResult.metadata.title ?? ''}"`)
			indexMetadata = indexResult.metadata

			if (tocDetection.found && indexResult.found && indexResult.toc?.length) {
				console.log('Extracting page offset...')
				const model = createModel()
				pageOffsetResult = await extractPageOffset(tocDetection, indexResult.toc, prepared, model, {
					cacheDir: cache_dir,
					pagesToAnalyze: 7
				})
				console.log(`Offset: ${pageOffsetResult.offset} (confidence ${pageOffsetResult.confidence})`)
				tocEntries = indexResult.toc
				resolvedVia = 'detect'
				break
			}
		} else if (strategy === 'generate_from_h1') {
			console.log('Reconstructing TOC from markdown headings...')
			const entries = reconstructTocFromHeadings({ files: prepared, pageOffset: 0 })
			if (entries.length > 0) {
				tocEntries = entries
				pageOffsetResult = { offset: 0, confidence: 1.0, reasoning: 'Reconstructed from headings' }
				resolvedVia = 'generate_from_h1'
				console.log(`Reconstructed ${entries.length} TOC entries from headings`)
				break
			}
			console.log('No markdown headings found; moving to next strategy')
		} else if (strategy === 'ignore') {
			console.log('Proceeding without a TOC (strategy: ignore)')
			resolvedVia = 'ignore'
			break
		}
	}

	if (!tocEntries && resolvedVia !== 'ignore') {
		console.log('All TOC strategies exhausted; aborting')
		return { success: false, reason: 'no_toc_found', output_dir: null }
	}

	// Rename files with book title if available
	if (indexMetadata.title) {
		console.log(`Renaming files with book title: ${indexMetadata.title}`)
		const sanitizedTitle = indexMetadata.title
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, '_')
			.replace(/^_+|_+$/g, '')
			.substring(0, 50)

		prepared = prepared.map((file) => {
			if (file.type === 'markdown') {
				const currentName = path.basename(file.file_name)
				const match = currentName.match(/^(\d+)_page\.md$/)
				if (match) {
					const pageNum = match[1]
					const newName = `${pageNum}_page_${sanitizedTitle}.md`
					return {
						...file,
						file_name: file.file_name.replace(currentName, newName)
					}
				}
			}
			return file
		})
	}

	// Generate additional files
	const additionalFiles: OutputFile[] = []

	// Combine all files
	let allFiles = [...prepared, ...additionalFiles]

	// Calculate chapter progress if TOC is available
	let chapterProgressMap: Map<number, ChapterBreadcrumb[]> | undefined
	if (tocEntries && tocEntries.length > 0 && pageOffsetResult) {
		chapterProgressMap = calcPageChapterProgress(prepared, {
			tocEntries: tocEntries,
			pageOffset: pageOffsetResult
		})
	}

	// Add frontmatter to all markdown pages
	const pdfFileName = path.basename(input)
	allFiles = addFrontMatter(allFiles, {
		pdfFileName,
		markdownDir: page_output_dir,
		chapterProgress: chapterProgressMap
	})

	for (let i = 0; i < allFiles.length; i++) {
		const file = allFiles[i]
		if (opts.hook_preprocess_page) {
			allFiles[i] = await opts.hook_preprocess_page(file)
		}
	}

	// Generate metadata.md, contents.md, and toc.md AFTER addFrontMatter (so they don't get navigation added)
	const markdownFiles = allFiles.filter((f): f is Extract<OutputFile, { type: 'markdown' }> => f.type === 'markdown' && f.page >= 0)
	const hasMetadata = Object.keys(indexMetadata).some((key) => indexMetadata[key as keyof typeof indexMetadata])
	if (hasMetadata) {
		const tocMode: 'extracted' | 'generated_from_h1' | 'none' =
			resolvedVia === 'detect' ? 'extracted' : resolvedVia === 'generate_from_h1' ? 'generated_from_h1' : 'none'

		const metadataMd = generateMetadataMd(indexMetadata, {
			page_offset: pageOffsetResult?.offset,
			page_count: markdownFiles.length,
			toc_mode: tocMode
		})
		allFiles.push({
			type: 'markdown',
			file_name: 'metadata.md',
			content: metadataMd,
			page: -1 // Special marker for generated files
		})
	}

	// Generate contents.md with links to all pages
	const contentsMd = generateContentsMd(markdownFiles)
	allFiles.push({
		type: 'markdown',
		file_name: 'contents.md',
		content: contentsMd,
		page: -1 // Special marker for generated files
	})

	// Generate toc.md if we have TOC entries
	if (tocEntries && tocEntries.length > 0) {
		const tocMd = generateTocMd(tocEntries, indexMetadata, prepared, pageOffsetResult)
		allFiles.push({
			type: 'markdown',
			file_name: 'toc.md',
			content: tocMd,
			page: -1 // Special marker for generated files
		})
	}

	writeOut({
		outdir: output_dir,
		files: allFiles
	})

	return {
		success: true,
		output_dir: output_dir
	}
}

/**
 * Generates metadata.md with document information as YAML frontmatter
 */
function generateMetadataMd(
	metadata: { title?: string; sub_title?: string; author?: string; copyright?: string; ISBN?: string; publisher?: string; website?: string },
	extra?: { page_offset?: number; page_count?: number; toc_mode?: 'extracted' | 'generated_from_h1' | 'none' }
): string {
	// Filter out undefined values
	const cleanMetadata: { [k: string]: string | number | string[] } = Object.fromEntries(Object.entries(metadata).filter(([_, v]) => v !== undefined))

	// Add extra fields if provided
	if (extra?.page_offset !== undefined) {
		cleanMetadata.page_offset = extra.page_offset
	}
	if (extra?.page_count !== undefined) {
		cleanMetadata.page_count = extra.page_count
	}
	if (extra?.toc_mode) {
		cleanMetadata.toc_mode = extra.toc_mode
	}

	cleanMetadata.tags = ['ocr', 'document']

	const frontmatter = stringifyYaml(cleanMetadata, {
		indent: 2,
		lineWidth: 0
	})

	let content = '---\n'
	content += frontmatter
	content += '---\n\n'
	content += '## TOC\n![](./toc.md)\n\n'
	content += '## Contents\n![contents](./contents.md)\n'

	return content
}

/**
 * Generates contents.md with links to all pages
 */
function generateContentsMd(markdownFiles: Extract<OutputFile, { type: 'markdown' }>[]): string {
	let content = '# Contents\n\n'

	// Sort by page number
	const sortedFiles = [...markdownFiles].sort((a, b) => a.page - b.page)

	for (const file of sortedFiles) {
		const relativePath = `./${file.file_name}`
		const pageNum = file.page + 1 // Convert to 1-based for display
		content += `![Page ${pageNum}](${relativePath})\n\n`
	}

	return content
}

/**
 * Generates toc.md with extracted table of contents
 */
function generateTocMd(
	toc: Array<{ heading: string; page_num?: string; indent_level: number }>,
	metadata: { title?: string; sub_title?: string; author?: string },
	files: OutputFile[],
	pageOffsetResult?: { offset: number; confidence?: number; reasoning?: string }
): string {
	let content = '# Table of Contents\n\n'

	// Add document title if available
	if (metadata.title) {
		content += `## ${metadata.title}\n`
		if (metadata.sub_title) content += `### ${metadata.sub_title}\n`
		if (metadata.author) content += `*by ${metadata.author}*\n`
		content += '\n---\n\n'
	}

	// Determine if we should add links based on offset confidence
	const shouldAddLinks = pageOffsetResult && pageOffsetResult.confidence && pageOffsetResult.confidence > 0.8

	// Add TOC entries
	for (const entry of toc) {
		const indent = '  '.repeat(entry.indent_level)

		if (shouldAddLinks && entry.page_num && pageOffsetResult) {
			// Parse page number and calculate actual PDF page (0-based)
			const tocPageNum = parseInt(entry.page_num)
			if (!isNaN(tocPageNum)) {
				// TOC page numbers are 1-based, convert to 0-based then add offset
				const actualPage = tocPageNum - 1 + pageOffsetResult.offset

				// Find the file with matching page number
				const matchingFile = files.find((f): f is Extract<OutputFile, { type: 'markdown' }> => f.type === 'markdown' && f.page === actualPage)

				if (matchingFile) {
					content += `${indent}- [${entry.heading}](./${matchingFile.file_name})\n`
				} else {
					// File not found for this page, show without link
					content += `${indent}- ${entry.heading}\n`
				}
			} else {
				// Fallback if page number can't be parsed
				content += `${indent}- ${entry.heading}\n`
			}
		} else {
			// No links if offset not available or confidence too low
			content += `${indent}- ${entry.heading}\n`
		}
	}

	return content
}
