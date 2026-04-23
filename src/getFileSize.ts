import fs from 'node:fs'

export interface FileSize {
	/** Size in bytes */
	bytes: number
	/** Size in megabytes (rounded to 2 decimal places) */
	mb: number
}

/**
 * Get the size of a file in bytes and megabytes
 * @param filePath - Path to the file
 * @returns Object containing size in bytes and MB
 */
export function getFileSize(filePath: string): FileSize {
	const stats = fs.statSync(filePath)
	const bytes = stats.size
	const mb = Math.round((bytes / (1024 * 1024)) * 100) / 100

	return {
		bytes,
		mb
	}
}
