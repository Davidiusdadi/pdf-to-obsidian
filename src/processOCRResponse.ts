import * as fs from 'fs'
import * as path from 'path'
import { OCRResponseSchema, OutputFile, zImageAnnotation } from './types.js'
import z from 'zod/v4'

/**
 * Processes an OCR response and saves the content to the specified output directory
 * @param ocrResponseData The OCR response JSON data
 * @returns A summary of the processed files
 */
export function processOCRResponse(ocrResponseData: any): OutputFile[] {
	// Parse the OCR response with the Zod schema
	const ocrResponse = OCRResponseSchema.parse(ocrResponseData)

	const outputs: OutputFile[] = []

	// Process each page
	ocrResponse.pages.forEach((page, index) => {
		// Create the markdown file (page.index is 0-based from OCR response)
		const markdownFileName = `page_${page.index}.md`

		outputs.push({
			type: 'markdown',
			content: page.markdown ?? '',
			file_name: markdownFileName,
			page: page.index, // 0-based
			orginal_page_contrib: [],
			header: page.header ?? undefined,
			footer: page.footer ?? undefined
		})

		// Process the images for the page, if any
		if (page.images && page.images.length > 0) {
			page.images.forEach((image) => {
				const imageFileName = image.id

				// Extract base64 content from data URL
				const base64Data = image.imageBase64.split(',')[1]

				const imageBuffer = Buffer.from(base64Data, 'base64')

				let image_anno: z.output<typeof zImageAnnotation> | undefined = undefined

				try {
					image_anno = zImageAnnotation.parse(JSON.parse(image.imageAnnotation))
				} catch (e) {
					// do nothing
				}

				outputs.push({
					type: 'image',
					content: imageBuffer,
					file_name: imageFileName,
					annotation: image_anno
				})
			})
		}
	})

	return outputs
}
