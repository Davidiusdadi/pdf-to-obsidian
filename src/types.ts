import z from 'zod/v3'

// Define the Zod schema for the OCR response
const ImageSchema = z.object({
	id: z.string(),
	topLeftX: z.number(),
	topLeftY: z.number(),
	bottomRightX: z.number(),
	bottomRightY: z.number(),
	imageBase64: z.string(),
	imageAnnotation: z.string().nullable().optional() // ocr_response.json
})

const DimensionsSchema = z.object({
	dpi: z.number(),
	height: z.number(),
	width: z.number()
})

const PageSchema = z.object({
	index: z.number(),
	markdown: z.string(),
	images: z.array(ImageSchema).optional(),
	dimensions: DimensionsSchema,
	header: z.string().nullable().optional(),
	footer: z.string().nullable().optional()
})

const UsageInfoSchema = z.object({
	pagesProcessed: z.number(),
	docSizeBytes: z.number()
})

export const OCRResponseSchema = z.object({
	pages: z.array(PageSchema),
	model: z.string(),
	documentAnnotation: z.string().nullable().optional(),
	usageInfo: UsageInfoSchema
})

export type OCRResponse = z.infer<typeof OCRResponseSchema>
export type Page = z.infer<typeof PageSchema>
export type Image = z.infer<typeof ImageSchema>

export type OutputFile =
	| {
			content: string
			file_name: string
			type: 'markdown'
			annotation?: never
			/** Page number (0-based) */
			page: number
			/** Original pages that contributed to this file (0-based) */
			orginal_page_contrib?: number[]
			/** Header content from OCR process */
			header?: string
			/** Footer content from OCR process */
			footer?: string
	  }
	| {
			content: Buffer<ArrayBuffer>
			file_name: string
			type: 'image'
			annotation: z.output<typeof zImageAnnotation> | undefined
	  }

export const zImageAnnotation = z.object({
	image_type: z.string().describe('The type of the image.'),
	summary: z.string().describe('Summarize the image.'),
	image_file_name: z.string().describe('Suggest an image file name to help with later retrival. Less is more.')
})
