import fs from 'fs'
import * as path from 'node:path'
import { OutputFile } from './types.js'

export function writeOut({ outdir, files }: { outdir: string; files: OutputFile[] }) {
	for (const file of files) {
		const file_location = path.join(outdir, file.file_name)
		if (file.type === 'markdown') {
			fs.writeFileSync(file_location, file.content, 'utf-8')
		} else if (file.type === 'image') {
			fs.writeFileSync(file_location, file.content)
		}
	}
}
