import { processOCRResponse } from './processOCRResponse.js'
import { parseFileOcrPatch, type OcrResponse, type OcrProvider } from './parseFileOcr.js'
import { resolveInputSource, type ImageLoadOptions } from './loadFile.js'
import type { OutputFile } from './types.js'

export interface OcrSingleImageOptions {
	provider?: OcrProvider
	cacheDir?: string
	imageOptions?: ImageLoadOptions
}

/**
 * Fetch the raw OCR response for a single image file — the cached parsing stage.
 * Convenience wrapper around parseFileOcrPatch for single-image inputs.
 */
export async function fetchImageOcrResponse(imagePath: string, opts?: OcrSingleImageOptions): Promise<OcrResponse> {
	const responses = await parseFileOcrPatch({
		source: resolveInputSource(imagePath),
		provider: opts?.provider,
		cacheDir: opts?.cacheDir,
		imageOptions: opts?.imageOptions,
		includeImageBase64: true
	})
	return responses[0]
}

/**
 * OCR a single image file and return OutputFile[] (markdown + image crops).
 * Combines fetchImageOcrResponse + processOCRResponse.
 */
export async function ocrSingleImage(imagePath: string, opts?: OcrSingleImageOptions): Promise<OutputFile[]> {
	const response = await fetchImageOcrResponse(imagePath, opts)
	return processOCRResponse(response)
}
