import { execFileSync } from 'node:child_process'

/**
 * Get the total number of pages in a PDF file
 * @param pdfPath - Path to the PDF file
 * @returns The number of pages in the PDF
 */
export function getPdfPageCount(pdfPath: string): number {
	// Use execFileSync to avoid shell injection - pdfinfo is called directly
	const output = execFileSync('pdfinfo', [pdfPath], {
		encoding: 'utf-8'
	})

	// Parse the output to find the Pages line
	const match = output.match(/^Pages:\s+(\d+)/m)
	if (!match) {
		throw new Error('Could not find page count in pdfinfo output')
	}

	return parseInt(match[1], 10)
}
