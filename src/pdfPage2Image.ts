import { execSync } from 'node:child_process'
import fs from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'

/**
 * Converts a single-page PDF to a JPEG image with 95% compression
 * @param pdfPath - Path to the input PDF (should be a single page)
 * @returns Path to the output JPEG image
 */
export function pdfPage2Image(pdfPath: string): string {
	const outputPath = join(tmpdir(), `pdf-page-${randomUUID()}.jpg`)

	try {
		// Convert single-page PDF to JPEG at 300 DPI with 95% quality
		execSync(`pdftoppm -jpeg -jpegopt quality=95 -r 300 -singlefile "${pdfPath}" "${outputPath.replace('.jpg', '')}"`, { stdio: 'pipe' })

		return outputPath
	} finally {
		// pdftoppm doesn't create the file if it fails, so no cleanup needed
	}
}

/**
 * Encodes an image file to base64
 * @param imagePath - Path to the image file
 * @returns Base64-encoded image data
 */
export function encodeImage(imagePath: string): string {
	const imageBuffer = fs.readFileSync(imagePath)
	return imageBuffer.toString('base64')
}
