/**
 * Compare OCR providers across all fixtures.
 *
 * Usage:
 *   tsx --env-file=.env examples/compare.ts <dots|mistral> [fixture-filename] [--max-pages N] [--dpi N] [--max-dim N]
 *
 * --dpi N        : PDF render DPI (default: 200)
 * --max-dim N    : downscale longest image edge to N pixels (default: no clamp)
 *
 * Output goes to examples/output/<fixture>/<provider>/
 * Run with both providers then diff:
 *   diff -r examples/output/<fixture>/dots examples/output/<fixture>/mistral --brief
 */
import path from 'node:path'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { workflowPDFtoObsidianMd, markdownPromoteHeaderFooterToFrontmatter } from '../src/index.js'
import { ocrSingleImage } from '../src/ocrSingleImage.js'
import type { OcrProvider } from '../src/parsePdfOcr.js'

const promoteHeaderFooter = markdownPromoteHeaderFooterToFrontmatter()

const __dirname = path.dirname(fileURLToPath(import.meta.url))

// --- parse args ---
const args = process.argv.slice(2)
const provider = (args[0] ?? 'dots') as OcrProvider
if (provider !== 'dots' && provider !== 'mistral') {
	console.error('Usage: compare.ts <dots|mistral> [fixture-filename] [--max-pages N]')
	process.exit(1)
}

const fixtureFilter = args.find((a, i) => {
	if (a.startsWith('--')) return false
	if (a === provider) return false
	const prev = i > 0 ? args[i - 1] : ''
	return !['--max-pages', '--dpi', '--max-dim'].includes(prev)
})
const maxPagesIdx = args.indexOf('--max-pages')
const max_pages = maxPagesIdx !== -1 ? Number(args[maxPagesIdx + 1]) : undefined
const dpiIdx = args.indexOf('--dpi')
const dpi = dpiIdx !== -1 ? Number(args[dpiIdx + 1]) : undefined
const maxDimIdx = args.indexOf('--max-dim')
const maxDimensionPx = maxDimIdx !== -1 ? Number(args[maxDimIdx + 1]) : undefined
const imageOptions = (dpi !== undefined || maxDimensionPx !== undefined) ? { dpi, maxDimensionPx } : undefined

const fixturesDir = path.join(__dirname, 'fixtures')
const baseOutputDir = path.join(__dirname, 'output')
fs.mkdirSync(baseOutputDir, { recursive: true })

// --- enumerate fixtures ---
// Files: PDFs and standalone images. Directories: image sequences (must contain *.jpg/png).
const fixtureEntries = fs.readdirSync(fixturesDir, { withFileTypes: true })
const allFixtures: string[] = []
for (const e of fixtureEntries) {
	if (e.isFile() && /\.(pdf|jpg|jpeg|png)$/i.test(e.name)) allFixtures.push(e.name)
	else if (e.isDirectory()) {
		const hasImages = fs.readdirSync(path.join(fixturesDir, e.name)).some((f) => /\.(jpg|jpeg|png)$/i.test(f))
		if (hasImages) allFixtures.push(e.name + '/')
	}
}
const fixtures = fixtureFilter ? allFixtures.filter((f) => f === fixtureFilter || f.replace(/\/$/, '') === fixtureFilter) : allFixtures

if (fixtures.length === 0) {
	console.error(`No fixtures found${fixtureFilter ? ` matching "${fixtureFilter}"` : ''}`)
	process.exit(1)
}

console.log(`\nProvider: ${provider}`)
console.log(`Fixtures: ${fixtures.join(', ')}`)
if (max_pages) console.log(`Max pages: ${max_pages}`)
console.log(`Output:   ${baseOutputDir}/<fixture>/${provider}/\n`)

// --- process each fixture ---
for (const fixture of fixtures) {
	const isSequence = fixture.endsWith('/')
	const isPdf = !isSequence && /\.pdf$/i.test(fixture)
	const baseName = isSequence ? fixture.replace(/\/$/, '') : path.basename(fixture, path.extname(fixture))
	const fixturePath = path.join(fixturesDir, isSequence ? baseName : fixture)

	console.log(`\n${'─'.repeat(60)}`)
	console.log(`Processing: ${fixture}`)

	const fixtureOutputDir = path.join(baseOutputDir, baseName, provider)
		const fixtureCacheDir = path.join(baseOutputDir, baseName, '.cache')
		fs.mkdirSync(fixtureOutputDir, { recursive: true })

		const t0 = Date.now()
		try {
			if (isPdf || isSequence) {
				const result = await workflowPDFtoObsidianMd({
					pdf: fixturePath,
					output_dir: fixtureOutputDir,
				output_dir_as_is: true,
				ocr_provider: provider,
				max_pages,
				toc: ['generate_from_h1', 'ignore'],
				hook_preprocess_page: promoteHeaderFooter,
				image_options: imageOptions
			})
			if (result.success) {
				console.log(`✓ ${fixture} → ${result.output_dir} (${((Date.now() - t0) / 1000).toFixed(1)}s)`)
			} else {
				console.error(`✗ ${fixture}: ${result.reason}`)
			}
		} else {
			const files = (await ocrSingleImage(fixturePath, { provider, cacheDir: fixtureCacheDir, imageOptions })).map(promoteHeaderFooter)
			let mdChars = 0
			let imgCount = 0
			for (const file of files) {
				if (file.type === 'markdown') {
					const outPath = path.join(fixtureOutputDir, `${baseName}.md`)
					fs.writeFileSync(outPath, file.content)
					mdChars = file.content.length
				} else {
					fs.writeFileSync(path.join(fixtureOutputDir, file.file_name), file.content)
					imgCount++
				}
			}
			console.log(`✓ ${fixture} → ${fixtureOutputDir}/${baseName}.md (${((Date.now() - t0) / 1000).toFixed(1)}s, ${mdChars} chars, ${imgCount} images)`)
		}
	} catch (err: any) {
		console.error(`✗ ${fixture}: ${err.message}`)
	}
}

console.log(`\n${'─'.repeat(60)}`)
console.log(`Done. All output at: ${baseOutputDir}`)
