import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { mergeBatches, markdownStripInlineLatex, patchImageReferencePathPrefix, writeOut } from '../src/index.js'
import type { OutputFile } from '../src/types.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

const pdf = path.join(__dirname, 'fixtures', 'art-of-war.pdf')
const book = path.basename(pdf, path.extname(pdf))
const output_dir = path.join(__dirname, 'output', `${book}-single-md`)
const cache_dir = path.join(output_dir, '.cache')
const image_dir = path.join(output_dir, 'img')

fs.mkdirSync(cache_dir, { recursive: true })
fs.mkdirSync(image_dir, { recursive: true })

const ocr_files = await mergeBatches({ pdfPath: pdf, cacheDir: cache_dir })

const with_images_under_img = patchImageReferencePathPrefix({ files: ocr_files, prefix: 'img' })

const pages = with_images_under_img
	.filter((f): f is Extract<OutputFile, { type: 'markdown' }> => f.type === 'markdown')
	.sort((a, b) => a.page - b.page)

const stripped_pages = await Promise.all(pages.map(async (p) => await markdownStripInlineLatex(p.content)))

const combined = stripped_pages.join('\n\n')

const images = with_images_under_img.filter((f): f is Extract<OutputFile, { type: 'image' }> => f.type === 'image')
writeOut({ outdir: output_dir, files: images })

fs.writeFileSync(path.join(output_dir, `${book}.md`), combined, 'utf-8')

console.log(`\n✓ Wrote ${path.join(output_dir, `${book}.md`)} (${pages.length} pages, ${images.length} images)`)
