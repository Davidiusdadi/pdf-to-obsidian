import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { mergeBatches, markdownStripInlineLatex, patchImageReferencePathPrefix, extractIndexMd, writeOut } from '../src/index.js'
import type { OutputFile } from '../src/types.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

const pdf = path.join(__dirname, 'fixtures', 'art-of-war.pdf')
const book = path.basename(pdf, path.extname(pdf))
const output_dir = path.join(__dirname, 'output', `${book}-single-md-extracted-toc`)
const cache_dir = path.join(output_dir, '.cache')
const image_dir = path.join(output_dir, 'img')

fs.mkdirSync(cache_dir, { recursive: true })
fs.mkdirSync(image_dir, { recursive: true })

const ocr_files = await mergeBatches({ pdfPath: pdf, cacheDir: cache_dir })

const with_images_under_img = patchImageReferencePathPrefix({ files: ocr_files, prefix: 'img' })

const pages = with_images_under_img
	.filter((f): f is Extract<OutputFile, { type: 'markdown' }> => f.type === 'markdown')
	.sort((a, b) => a.page - b.page)

const stripped_pages = await Promise.all(
	pages.map(async (p) => ({ ...p, content: await markdownStripInlineLatex(p.content) }))
)

const index = await extractIndexMd(stripped_pages, { cacheDir: cache_dir, maxPages: 15 })

const toc_md: string[] = ['# Table of Contents', '']
if (index.metadata.title) {
	toc_md.push(`## ${index.metadata.title}`)
	if (index.metadata.author) toc_md.push(`*by ${index.metadata.author}*`)
	toc_md.push('', '---', '')
}

if (index.found && index.toc?.length) {
	for (const entry of index.toc) {
		const indent = '  '.repeat(entry.indent_level)
		const page_suffix = entry.page_num ? ` (p. ${entry.page_num})` : ''
		toc_md.push(`${indent}- ${entry.heading}${page_suffix}`)
	}
} else {
	toc_md.push('_No table of contents could be extracted from this book._')
}
toc_md.push('', '---', '')

const combined = [...toc_md, ...stripped_pages.map((p) => p.content)].join('\n\n')

const images = with_images_under_img.filter((f): f is Extract<OutputFile, { type: 'image' }> => f.type === 'image')
writeOut({ outdir: output_dir, files: images })

fs.writeFileSync(path.join(output_dir, `${book}.md`), combined, 'utf-8')

console.log(
	`\n✓ Wrote ${path.join(output_dir, `${book}.md`)} (${pages.length} pages, ${images.length} images, ${index.toc?.length ?? 0} TOC entries, title: ${JSON.stringify(index.metadata.title ?? null)})`
)
