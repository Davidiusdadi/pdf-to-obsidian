import { execSync } from 'node:child_process'
import fs from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'

/**
 * Converts a single-page PDF to a JPEG image at the given DPI.
 * Higher DPI = sharper text but larger file. 150-200 is usually plenty for OCR.
 * @param pdfPath - Path to the input PDF (should be a single page)
 * @param dpi - Render DPI (default: 200; 300 is overkill for most OCR)
 * @returns Path to the output JPEG image
 */
export function pdfPage2Image(pdfPath: string, dpi = 200): string {
	const outputPath = join(tmpdir(), `pdf-page-${randomUUID()}.jpg`)

	try {
		execSync(`pdftoppm -jpeg -jpegopt quality=95 -r ${dpi} -singlefile "${pdfPath}" "${outputPath.replace('.jpg', '')}"`, { stdio: 'pipe' })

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
