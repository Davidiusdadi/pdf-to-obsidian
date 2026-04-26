import sharp from 'sharp'
import type { OCRResponse, Page, Image } from './types.js'
import type { DotsOcrBlock } from './model/dotsOcrPrompt.js'

export interface AdaptDotsOcrInput {
	pageIndex: number
	blocks: DotsOcrBlock[]
	pageImageJpegBuffer: Buffer
	pageWidthPx: number
	pageHeightPx: number
	dpi: number
	includeImageBase64: boolean
	modelId: string
}

const BODY_CATEGORIES = new Set(['Title', 'Section-header', 'Text', 'List-item', 'Caption', 'Footnote', 'Formula', 'Table', 'Picture'])

function stripLeadingHashes(text: string): string {
	return text.replace(/^#+\s*/, '')
}

export async function adaptDotsOcrToOcrResponse(input: AdaptDotsOcrInput): Promise<OCRResponse> {
	const { blocks, pageImageJpegBuffer, pageWidthPx, pageHeightPx, dpi, pageIndex, includeImageBase64, modelId } = input

	const mdParts: string[] = []
	const images: Image[] = []
	let pictureCounter = 0
	let header: string | undefined
	let footer: string | undefined

	for (const b of blocks) {
		if (b.category === 'Page-header') {
			header = [header, b.text].filter(Boolean).join('\n')
			continue
		}
		if (b.category === 'Page-footer') {
			footer = [footer, b.text].filter(Boolean).join('\n')
			continue
		}
		if (!BODY_CATEGORIES.has(b.category)) continue

		switch (b.category) {
			case 'Title':
				if (b.text) mdParts.push(`# ${stripLeadingHashes(b.text.trim())}`)
				break
			case 'Section-header':
				if (b.text) mdParts.push(`## ${stripLeadingHashes(b.text.trim())}`)
				break
			case 'List-item':
				if (b.text) mdParts.push(b.text.trim().startsWith('-') || b.text.trim().startsWith('*') ? b.text.trim() : `- ${b.text.trim()}`)
				break
			case 'Formula':
				if (b.text) mdParts.push(`$$\n${b.text.trim()}\n$$`)
				break
			case 'Table':
				if (b.text) mdParts.push(b.text.trim())
				break
			case 'Caption':
			case 'Footnote':
			case 'Text':
				if (b.text) mdParts.push(b.text.trim())
				break
			case 'Picture': {
				const id = `img-p${pageIndex}-${pictureCounter++}.jpeg`
				const [x1, y1, x2, y2] = b.bbox
				const left = Math.max(0, Math.floor(x1))
				const top = Math.max(0, Math.floor(y1))
				const right = Math.min(pageWidthPx, Math.ceil(x2))
				const bottom = Math.min(pageHeightPx, Math.ceil(y2))
				const width = right - left
				const height = bottom - top
				if (width <= 0 || height <= 0) {
					console.warn(`[dotsOcrAdapter] Skipping degenerate Picture bbox on page ${pageIndex}: ${JSON.stringify(b.bbox)}`)
					break
				}
				let cropped: Buffer
				try {
					cropped = await sharp(pageImageJpegBuffer).extract({ left, top, width, height }).jpeg({ quality: 90 }).toBuffer()
				} catch (err) {
					console.warn(`[dotsOcrAdapter] Crop failed on page ${pageIndex} (${JSON.stringify(b.bbox)}): ${(err as Error).message}`)
					break
				}
				mdParts.push(`![${id}](${id})`)
				images.push({
					id,
					topLeftX: x1,
					topLeftY: y1,
					bottomRightX: x2,
					bottomRightY: y2,
					imageBase64: includeImageBase64 ? `data:image/jpeg;base64,${cropped.toString('base64')}` : '',
					imageAnnotation: null
				})
				break
			}
		}
	}

	const page: Page = {
		index: pageIndex,
		markdown: mdParts.join('\n\n'),
		images,
		dimensions: { dpi, width: pageWidthPx, height: pageHeightPx },
		header: header ?? null,
		footer: footer ?? null
	}

	return {
		pages: [page],
		model: modelId,
		documentAnnotation: null,
		usageInfo: { pagesProcessed: 1, docSizeBytes: pageImageJpegBuffer.byteLength }
	}
}
