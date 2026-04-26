import z from 'zod/v3'

export const DOTS_OCR_PROMPT = `Please output the layout information from this PDF image, including each layout's bbox, its category, and the corresponding text content within the bbox.

1. Bbox format: [x1, y1, x2, y2]

2. Layout Categories: The possible categories are: ['Caption', 'Footnote', 'Formula', 'List-item', 'Page-footer', 'Page-header', 'Picture', 'Section-header', 'Table', 'Text', 'Title'].

3. Text Extraction & Formatting Rules:
  - Picture: For the 'Picture' category, the text field should be omitted.
  - Formula: Format its text as LaTeX.
  - Table: Format its text as HTML.
  - All Others (Text, Title, etc.): Format their text as Markdown.

4. Constraints:
  - The output text must be the original text from the image, with no translation.
  - All layout elements must be sorted according to human reading order.

5. Final Output: The entire output must be a single JSON object.`

export const DotsOcrCategory = z.enum(['Caption', 'Footnote', 'Formula', 'List-item', 'Page-footer', 'Page-header', 'Picture', 'Section-header', 'Table', 'Text', 'Title'])

export const DotsOcrBlockSchema = z.object({
	bbox: z.tuple([z.number(), z.number(), z.number(), z.number()]),
	category: DotsOcrCategory,
	text: z.string().optional()
})

export const DotsOcrOutputSchema = z.array(DotsOcrBlockSchema)

export type DotsOcrBlock = z.infer<typeof DotsOcrBlockSchema>
export type DotsOcrCategoryT = z.infer<typeof DotsOcrCategory>

export function parseDotsOcrOutput(raw: string): DotsOcrBlock[] {
	let s = raw.trim()
	const fenceMatch = s.match(/^```(?:json)?\s*([\s\S]*?)\s*```\s*$/)
	if (fenceMatch) s = fenceMatch[1].trim()
	let parsed: any
	try {
		parsed = JSON.parse(s)
	} catch (err) {
		throw new Error(`dots.ocr returned non-JSON output (first 400 chars): ${s.slice(0, 400)}`)
	}
	const arr = Array.isArray(parsed) ? parsed : (parsed.layout ?? parsed.blocks ?? parsed.elements)
	if (!Array.isArray(arr)) {
		throw new Error(`dots.ocr output has unknown shape; expected array or {layout|blocks|elements}. Keys: ${Object.keys(parsed).join(',')}`)
	}
	return DotsOcrOutputSchema.parse(arr)
}
