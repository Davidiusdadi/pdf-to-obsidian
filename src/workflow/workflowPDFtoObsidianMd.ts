import { writeOut } from '../write-out.js'
import fs from 'node:fs'
import path from 'node:path'
import { reworkPages } from '../reworkPages.js'
import { patchImageReferencesClassic } from '../patchImageReferences.js'
import { getPdfPageCount } from '../getPdfPageCount.js'
import { mergeBatches } from '../mergeBatches.js'
import { extractIndexMd } from '../extractIndexMd.js'
import { detectToc } from '../detectToc.js'
import { extractPageOffset } from '../extractPageOffset.js'
import { createModel } from '../model/langchain.js'
import type { OutputFile } from '../types.js'
import { stringify as stringifyYaml } from 'yaml'
import { addFrontMatter } from '../addFrontMatter.js'
import { calcPageChapterProgress, type ChapterBreadcrumb } from '../calcPageChapterProgress.js'
import { reconstructTocFromHeadings } from '../reconstructTOC.js'
import { cleanOutputFiles } from '../cleanOutputFiles.js'

export async function workflowPDFtoObsidianMd(opts: {
	pdf: string
	max_pages?: number
	maxSegmentMb?: number
	output_dir?: string
	on_no_toc?: 'generate_from_h1' | 'abort' | 'ignore'
	hook_preprocess_page?: (file: OutputFile) => Promise<OutputFile> | OutputFile
}): Promise<{ success: true; output_dir: string } | { success: false; reason: string; output_dir: null }> {
	const { pdf, max_pages, maxSegmentMb = 25, output_dir: providedOutputDir, on_no_toc = 'generate_from_h1' } = opts

	const file_name_wo_ext = path.basename(pdf, path.extname(pdf))

	// Determine output directory - use provided one with filename appended, or default to PDF directory with filename
	const output_dir = providedOutputDir ? path.join(providedOutputDir, file_name_wo_ext) : path.join(path.dirname(pdf), file_name_wo_ext)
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

	// Process PDF using mergeBatches (automatic segmentation)
	let prepared = await mergeBatches({
		pdfPath: pdf,
		cacheDir: cache_dir,
		maxSizeMb: maxSegmentMb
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

	// Detect TOC location
	console.log('Detecting table of contents location...')
	const tocDetection = await detectToc({
		files: prepared,
		cacheDir: cache_dir
	})
	console.log(`TOC detection: found=${tocDetection.found}, startPage=${tocDetection.startPage}, endPage=${tocDetection.endPage}`)

	// Extract metadata and TOC using LLM
	console.log('Extracting metadata and table of contents...')
	const indexResult = await extractIndexMd(prepared, {
		cacheDir: cache_dir,
		maxPages: 15
	})
	console.log(`Index extraction: found=${indexResult.found}, tocEntries=${indexResult.toc?.length ?? 0}, title="${indexResult.metadata.title ?? ''}"`)

	// Rename files with book title if available
	if (indexResult.metadata.title) {
		console.log(`Renaming files with book title: ${indexResult.metadata.title}`)
		const sanitizedTitle = indexResult.metadata.title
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

	// Extract page offset if TOC was found
	let pageOffsetResult = undefined
	let tocEntries = indexResult.toc

	if (tocDetection.found && indexResult.found && indexResult.toc && indexResult.toc.length > 0) {
		console.log('Extracting page offset...')
		const model = createModel()
		pageOffsetResult = await extractPageOffset(tocDetection, indexResult.toc, prepared, model, {
			cacheDir: cache_dir,
			pagesToAnalyze: 7
		})

		console.log('\n=== Page Offset Result ===')
		console.log(`Offset: ${pageOffsetResult.offset}`)
		console.log(`Confidence: ${pageOffsetResult.confidence}`)
		console.log(`Reasoning: ${pageOffsetResult.reasoning}`)
		console.log('========================\n')
	} else {
		// Handle case when no TOC is detected
		console.log('No TOC detected in document')

		if (on_no_toc === 'abort') {
			console.log('Aborting operation as requested (on_no_toc: "abort")')
			return {
				success: false,
				reason: 'no_toc_detected',
				output_dir: null
			}
		} else if (on_no_toc === 'generate_from_h1') {
			console.log('Generating TOC from markdown headings (on_no_toc: "generate_from_h1")')
			// Reconstruct TOC from markdown headings
			tocEntries = reconstructTocFromHeadings({
				files: prepared,
				pageOffset: 0 // No offset when reconstructing from headings
			})

			// Set pageOffsetResult to 0 for reconstructed TOC
			pageOffsetResult = { offset: 0, confidence: 1.0, reasoning: 'Reconstructed from headings' }

			console.log(`Reconstructed ${tocEntries.length} TOC entries from markdown headings`)
		}
		// If on_no_toc is 'ignore', tocEntries remains undefined and we continue without TOC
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
	const pdfFileName = path.basename(pdf)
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
	const hasMetadata = Object.keys(indexResult.metadata).some((key) => indexResult.metadata[key as keyof typeof indexResult.metadata])
	if (hasMetadata) {
		// Determine toc_mode based on how TOC was obtained
		let tocMode: 'extracted' | 'generated_from_h1' | 'none' = 'none'
		if (tocDetection.found && indexResult.found) {
			tocMode = 'extracted'
		} else if (on_no_toc === 'generate_from_h1' && tocEntries && tocEntries.length > 0) {
			tocMode = 'generated_from_h1'
		}

		const metadataMd = generateMetadataMd(indexResult.metadata, {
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
		const tocMd = generateTocMd(tocEntries, indexResult.metadata, prepared, pageOffsetResult)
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
