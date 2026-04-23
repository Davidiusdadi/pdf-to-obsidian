import path from 'node:path'
import { fileURLToPath } from 'node:url'
import matter from 'gray-matter'
import { workflowPDFtoObsidianMd, markdownStripInlineLatex } from '../src/index.js'
import type { OutputFile } from '../src/types.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

const pdf = path.join(__dirname, 'fixtures', 'art-of-war.pdf')
const output_dir = path.join(__dirname, 'output', 'art-of-war')

const hook_preprocess_page = async (file: OutputFile): Promise<OutputFile> => {
	if (file.type !== 'markdown') return file

	const source = file.content.toString()
	const parsed = matter({ content: source })
	const cleaned = await markdownStripInlineLatex(parsed.content)
	const trailing_nl = source.endsWith('\n') && !cleaned.endsWith('\n') ? '\n' : ''

	file.content = parsed.matter ? `---${parsed.matter}\n---\n${cleaned}${trailing_nl}` : `${cleaned}${trailing_nl}`
	return file
}

const result = await workflowPDFtoObsidianMd({
	pdf,
	output_dir,
	toc: ['detect', 'generate_from_h1'],
	maxSegmentMb: 4,
	hook_preprocess_page
})

if (result.success) {
	console.log(`\n✓ Wrote Obsidian markdown to: ${result.output_dir}`)
} else {
	console.error(`\n✗ Failed: ${result.reason}`)
	process.exit(1)
}
