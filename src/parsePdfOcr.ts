/**
 * @deprecated This module has been superseded by `parseFileOcr.ts`, which accepts a generic
 * `InputSource` (PDF, single image, or image sequence) instead of a hardcoded `pdfPath`.
 * Re-exports remain for backwards compatibility.
 */
import type { OcrPatchOptions as FileOcrOptions, OcrProvider, OcrResponse } from './parseFileOcr.js'
import { parseFileOcrPatch } from './parseFileOcr.js'

export type { OcrProvider, OcrResponse }

export interface OcrPatchOptions extends Omit<FileOcrOptions, 'source'> {
	pdfPath: string
}

/** @deprecated Use parseFileOcrPatch with an InputSource. */
export async function parsePdfOcrPatch(options: OcrPatchOptions): Promise<OcrResponse[]> {
	const { pdfPath, ...rest } = options
	return parseFileOcrPatch({ ...rest, source: { type: 'pdf', path: pdfPath } })
}

/** @deprecated Use parseFileOcrPatch instead */
export const parsePdfOcr = parsePdfOcrPatch
