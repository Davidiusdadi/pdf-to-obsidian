/**
 * runOCRForExamples — runs every fixture in `examples/fixtures/` through one or more
 * providers using `runOCRJob`. Output lands at `examples/output/<fixture>/<provider>/`.
 *
 * Fixtures are sorted big-to-small (page count for PDFs, file count for image
 * sequences, then by file size) so longer jobs start first. Pass `--skip-existing`
 * to skip any fixture that already has a populated output dir for the given provider.
 *
 * Usage:
 *   tsx --env-file=.env examples/runOCRForExamples.ts [--providers id1,id2] [--fixture name] [--max-pages N] [--dpi N] [--max-dim N] [--prompt NAME] [--skip-existing]
 *
 * Examples:
 *   tsx examples/runOCRForExamples.ts --providers dots-mocr,qwen3-vl-8b
 *   tsx examples/runOCRForExamples.ts --providers mistral --skip-existing
 */
import path from 'node:path'
import fs from 'node:fs'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import yargs from 'yargs'
import { hideBin } from 'yargs/helpers'
import type { DateTime } from 'luxon'
import { runOCRJob, PROVIDERS, type ProviderId } from '../src/index.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const fixturesDir = path.join(__dirname, 'fixtures')
const baseOutputDir = path.join(__dirname, 'output')

const argv = await yargs(hideBin(process.argv))
	.scriptName('runOCRForExamples')
	.option('providers', {
		type: 'string',
		default: 'dots-1.0',
		describe: 'Comma-separated provider ids'
	})
	.option('fixture', {
		type: 'string',
		describe: 'Run only one fixture (filename or directory name)'
	})
	.option('skip-existing', {
		type: 'boolean',
		default: false,
		describe: 'Skip fixtures whose <provider> output dir already has a pages/ subdir'
	})
	.option('max-pages', { type: 'number' })
	.option('dpi', { type: 'number' })
	.option('max-dim', { type: 'number' })
	.option('prompt', { type: 'string' })
	.strict()
	.help()
	.parseAsync()

const providerIds = (argv.providers as string).split(',').map((s) => s.trim()) as ProviderId[]
for (const id of providerIds) {
	if (!(id in PROVIDERS)) {
		console.error(`Unknown provider: ${id}. Available: ${Object.keys(PROVIDERS).join(', ')}`)
		process.exit(1)
	}
}

const imageOptions = argv.dpi !== undefined || argv['max-dim'] !== undefined
	? { dpi: argv.dpi as number | undefined, maxDimensionPx: argv['max-dim'] as number | undefined }
	: undefined

fs.mkdirSync(baseOutputDir, { recursive: true })

// --- enumerate + size fixtures ---
function pdfPageCount(pdfPath: string): number {
	try {
		const out = execFileSync('pdfinfo', [pdfPath], { encoding: 'utf-8' })
		const m = out.match(/^Pages:\s+(\d+)/m)
		return m ? Number(m[1]) : 0
	} catch {
		return 0
	}
}

interface FixtureRow {
	name: string         // raw fixture identifier (file or 'dir/')
	path: string         // resolved absolute path
	pages: number        // best-guess page count for sort
	bytes: number        // file size or directory size
	kind: 'pdf' | 'sequence' | 'image'
}

const entries = fs.readdirSync(fixturesDir, { withFileTypes: true })
const allFixtures: FixtureRow[] = []
for (const e of entries) {
	if (e.isFile() && /\.(pdf|jpg|jpeg|png)$/i.test(e.name)) {
		const abs = path.join(fixturesDir, e.name)
		const stat = fs.statSync(abs)
		if (/\.pdf$/i.test(e.name)) {
			allFixtures.push({ name: e.name, path: abs, pages: pdfPageCount(abs), bytes: stat.size, kind: 'pdf' })
		} else {
			allFixtures.push({ name: e.name, path: abs, pages: 1, bytes: stat.size, kind: 'image' })
		}
	} else if (e.isDirectory()) {
		const dirAbs = path.join(fixturesDir, e.name)
		const imgs = fs.readdirSync(dirAbs).filter((f) => /\.(jpg|jpeg|png)$/i.test(f))
		if (imgs.length > 0) {
			const bytes = imgs.reduce((sum, f) => sum + fs.statSync(path.join(dirAbs, f)).size, 0)
			allFixtures.push({ name: e.name + '/', path: dirAbs, pages: imgs.length, bytes, kind: 'sequence' })
		}
	}
}

allFixtures.sort((a, b) => b.pages - a.pages || b.bytes - a.bytes)

const fixtureFilter = argv.fixture as string | undefined
let fixtures = fixtureFilter
	? allFixtures.filter((f) => f.name === fixtureFilter || f.name.replace(/\/$/, '') === fixtureFilter)
	: allFixtures

if (fixtures.length === 0) {
	console.error(`No fixtures found${fixtureFilter ? ` matching "${fixtureFilter}"` : ''}`)
	process.exit(1)
}

console.log(`\nProviders: ${providerIds.join(', ')}`)
console.log(`Fixtures (big→small):`)
for (const f of fixtures) {
	console.log(`  - ${f.name.padEnd(50)} ${String(f.pages).padStart(4)} pages  ${(f.bytes / 1024 / 1024).toFixed(1)} MB`)
}
if (argv['max-pages']) console.log(`Max pages: ${argv['max-pages']}`)
if (argv.prompt) console.log(`Prompt:    ${argv.prompt}`)
if (imageOptions) console.log(`Image:     ${JSON.stringify(imageOptions)}`)
console.log(`Output:    ${baseOutputDir}/<fixture>/<provider>/\n`)

// --- run providers × fixtures ---
const summary: Array<{ provider: string; fixture: string; success: boolean; elapsedMs: number; startedAt: DateTime; endedAt: DateTime }> = []

for (const providerId of providerIds) {
	console.log(`\n${'='.repeat(60)}\nProvider: ${providerId}\n${'='.repeat(60)}`)

	for (const f of fixtures) {
		const baseName = f.kind === 'sequence' ? f.name.replace(/\/$/, '') : path.basename(f.name, path.extname(f.name))
		const outputDir = path.join(baseOutputDir, baseName, providerId)
		const pagesDir = path.join(outputDir, 'pages')

		if (argv['skip-existing'] && fs.existsSync(pagesDir) && fs.readdirSync(pagesDir).length > 0) {
			console.log(`\n${'─'.repeat(60)}\nSkipping (already has pages/): ${f.name} → ${providerId}`)
			continue
		}

		fs.mkdirSync(outputDir, { recursive: true })

		console.log(`\n${'─'.repeat(60)}`)
		const result = await runOCRJob({
			input: f.path,
			outputDir,
			provider: providerId,
			maxPages: argv['max-pages'] as number | undefined,
			promptName: argv.prompt as string | undefined,
			imageOptions
		})
		summary.push({
			provider: providerId,
			fixture: f.name,
			success: result.success,
			elapsedMs: result.elapsedMs,
			startedAt: result.startedAt,
			endedAt: result.endedAt
		})
	}
}

// --- summary table ---
console.log(`\n${'='.repeat(80)}\nRun summary\n${'='.repeat(80)}`)
console.log(`provider           fixture                                            elapsed   started  → ended`)
for (const s of summary) {
	const status = s.success ? '✓' : '✗'
	const sec = (s.elapsedMs / 1000).toFixed(1) + 's'
	const start = s.startedAt.toFormat('HH:mm:ss')
	const end = s.endedAt.toFormat('HH:mm:ss')
	console.log(`${status} ${s.provider.padEnd(15)} ${s.fixture.padEnd(50)} ${sec.padStart(8)}  ${start} → ${end}`)
}
console.log(`\nAll output at: ${baseOutputDir}`)
