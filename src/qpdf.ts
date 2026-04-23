import { execSync } from 'node:child_process'
import fs from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'

/**
 * Converts a PDF using pdftoppm + ImageMagick with JPEG compression.
 * Uses JPEG/DCT compression instead of RunLength to avoid compatibility issues with modern PDF parsers.
 * RunLength is an obsolete encoding that many PDF libraries don't support properly.
 *
 * Process:
 * 1. Convert PDF to PNG images using pdftoppm
 * 2. Reassemble PNGs into PDF with JPEG compression using ImageMagick
 *
 * @param inputPath - Path to the input PDF
 * @returns Path to the converted temporary PDF
 */
export function imConvert(inputPath: string): string {
	const workDir = join(tmpdir(), `pdftoppm-${randomUUID()}`)
	const outputPath = join(tmpdir(), `im-converted-${randomUUID()}.pdf`)

	try {
		// Create temp directory for PNG pages
		fs.mkdirSync(workDir, { recursive: true })

		// Step 1: Convert PDF to PNG images
		execSync(`pdftoppm -png -r 150 "${inputPath}" "${join(workDir, 'page')}"`, { stdio: 'pipe' })

		// Step 2: Reassemble with JPEG compression
		execSync(`convert "${join(workDir, 'page-*.png')}" -compress jpeg -quality 95 "${outputPath}"`, { stdio: 'pipe' })

		return outputPath
	} finally {
		// Clean up temp directory
		if (fs.existsSync(workDir)) {
			fs.rmSync(workDir, { recursive: true, force: true })
		}
	}
}

/**
 * Compresses a PDF using Ghostscript with FlateEncode.
 * @param inputPath - Path to the input PDF
 * @returns Path to the compressed temporary PDF
 */
export function gsCompress(inputPath: string): string {
	const outputPath = join(tmpdir(), `gs-compressed-${randomUUID()}.pdf`)

	try {
		execSync(
			`gs -dNOPAUSE -dBATCH -sDEVICE=pdfwrite ` +
				`-dColorConversionStrategy=/LeaveColorUnchanged ` +
				`-dDownsampleColorImages=false ` +
				`-dAutoFilterColorImages=false ` +
				`-dColorImageFilter=/FlateEncode ` +
				`-sOutputFile="${outputPath}" "${inputPath}"`,
			{ stdio: 'pipe' }
		)
	} catch (err) {
		console.error(`[gs] Command failed:`, (err as Error).message)
		// If the output file was still created, use it anyway
		if (fs.existsSync(outputPath)) {
			console.warn(`[gs] Output file exists despite error, continuing...`)
			return outputPath
		}
		throw new Error(`gs failed and output file was not created: ${(err as Error).message}`)
	}

	return outputPath
}

/**
 * Slices a PDF to a temporary file for the given page range.
 * @param pdfPath - Path to the source PDF
 * @param fromPage - Start page (0-based)
 * @param toPage - End page inclusive (0-based)
 * @param prefix - Optional prefix for the temp file name
 * @param compress - Whether to apply ImageMagick compression (default: true)
 * @returns Path to the sliced (and optionally compressed) temporary PDF
 */
export function slicePdfToTemp(pdfPath: string, fromPage: number, toPage: number, prefix = 'pdf-slice', compress = true): string {
	const tempPath = join(tmpdir(), `${prefix}-${randomUUID()}.pdf`)
	// qpdf uses 1-based page numbers
	try {
		execSync(`qpdf --object-streams=disable "${pdfPath}" --pages . ${fromPage + 1}-${toPage + 1} -- "${tempPath}"`)
	} catch (err) {
		console.error(`[qpdf] Command failed:`, (err as Error).message)
		// If the output file was still created, use it anyway
		if (fs.existsSync(tempPath)) {
			console.warn(`[qpdf] Output file exists despite error, continuing...`)
		} else {
			throw new Error(`qpdf failed and output file was not created: ${(err as Error).message}`)
		}
	}

	// Apply ImageMagick compression if requested
	if (compress) {
		const compressedPath = imConvert(tempPath)
		console.log(`[slicePdfToTemp] Output: ${compressedPath}`)
		return compressedPath
	}

	console.log(`[slicePdfToTemp] Output: ${tempPath}`)
	return tempPath
}
