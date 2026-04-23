import fs from 'node:fs'
import path from 'node:path'

/**
 * Safely cleans output files from a directory (non-recursive, files only).
 * Only removes markdown and image files, never directories or cache files.
 * @param outputDir - The main output directory
 * @param subDirs - Subdirectories to clean (e.g., ['img', 'pages'])
 */
export function cleanOutputFiles(outputDir: string, subDirs: string[] = []): void {
	// Clean markdown files from output_dir (not recursive, only direct children)
	if (fs.existsSync(outputDir)) {
		const entries = fs.readdirSync(outputDir, { withFileTypes: true })
		for (const entry of entries) {
			if (entry.isFile() && entry.name.endsWith('.md') && !entry.name.startsWith('.')) {
				const filePath = path.join(outputDir, entry.name)
				fs.unlinkSync(filePath)
				console.log(`  Removed: ${entry.name}`)
			}
		}
	}

	// Clean files from each subdirectory (not recursive, only direct children)
	for (const subDir of subDirs) {
		const subDirPath = path.join(outputDir, subDir)
		if (fs.existsSync(subDirPath)) {
			const entries = fs.readdirSync(subDirPath, { withFileTypes: true })
			for (const entry of entries) {
				if (entry.isFile() && !entry.name.startsWith('.')) {
					const filePath = path.join(subDirPath, entry.name)
					fs.unlinkSync(filePath)
					console.log(`  Removed: ${subDir}/${entry.name}`)
				}
			}
		}
	}
}
