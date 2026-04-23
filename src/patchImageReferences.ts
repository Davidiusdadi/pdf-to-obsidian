import { OutputFile } from './types.js'
import path from 'node:path'
import he from 'he'
import { createHash } from 'node:crypto'

export interface ImageFile {
	file_name: string
	annotation?: {
		image_file_name?: string
		summary?: string
	}
}

export interface PatchResult {
	new_file_name: string
	new_reference: string
}

export type PatchCallback = (file: ImageFile, original_file_name: string) => PatchResult

/**
 * Deep clones an OutputFile
 */
function cloneFile(file: OutputFile): OutputFile {
	if (file.type === 'markdown') {
		return {
			...file,
			content: file.content,
			orginal_page_contrib: file.orginal_page_contrib ? [...file.orginal_page_contrib] : undefined
		}
	} else {
		return {
			...file,
			content: Buffer.from(file.content),
			annotation: file.annotation ? { ...file.annotation } : undefined
		}
	}
}

/**
 * Escapes special regex characters in a string
 */
function escapeRegex(str: string): string {
	return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Base function that patches image references using a callback.
 * The callback determines both the new file name and the new reference format.
 * Returns a new array with cloned files - does not modify the original.
 *
 * Matches ![any label](original_file_name) to allow chaining transformations.
 */
export function patchImageReferences(opts: { files: OutputFile[]; patchFn: PatchCallback }): OutputFile[] {
	// Clone all files first
	const result = opts.files.map(cloneFile)

	for (const file of result) {
		if (file.type === 'image') {
			const original_file_name = file.file_name
			// Match ![anything](original_file_name) - the path is what matters
			const image_md_regex = new RegExp(`!\\[[^\\]]*\\]\\(${escapeRegex(original_file_name)}\\)`, 'g')

			const patchResult = opts.patchFn(file, original_file_name)

			file.file_name = patchResult.new_file_name

			// replace the old references with the new one
			for (const f of result) {
				if (f.type === 'markdown') {
					f.content = f.content.replace(image_md_regex, patchResult.new_reference)
				}
			}
		}
	}

	return result
}

/**
 * Renames image using annotation metadata name and content hash.
 * Format: asset-img-${annotation_name ?? original_name}-${hash}.${ext}
 * Keeps the ![name](path) markdown format.
 * Returns a new array - does not modify the original.
 */
export function patchImageReferenceAdoptMetadataName(opts: { files: OutputFile[] }): OutputFile[] {
	return patchImageReferences({
		files: opts.files,
		patchFn: (file, original_file_name) => {
			// Get base name from annotation or original file name (without extension)
			const baseName = (file.annotation?.image_file_name ?? original_file_name).split('.')[0]

			// Hash the image buffer
			const imageFile = opts.files.find((f) => f.type === 'image' && f.file_name === original_file_name)
			const hash = imageFile ? createHash('sha256').update(imageFile.content).digest('hex').slice(0, 8) : 'unknown'

			// Get the original file extension
			const ext = path.extname(original_file_name).slice(1)

			// Build new name: asset-img-{name}-{hash}.{ext}
			const new_name = `asset-img-${baseName}-${hash}.${ext}`

			return {
				new_file_name: new_name,
				new_reference: `![${new_name}](${new_name})`
			}
		}
	})
}

/**
 * Adds a path prefix to image references.
 * Keeps the ![name](path) markdown format.
 * Returns a new array - does not modify the original.
 */
export function patchImageReferencePathPrefix(opts: { files: OutputFile[]; prefix: string }): OutputFile[] {
	return patchImageReferences({
		files: opts.files,
		patchFn: (file, original_file_name) => {
			const new_path = path.join(opts.prefix, original_file_name)

			return {
				new_file_name: new_path,
				new_reference: `![${original_file_name}](${new_path})`
			}
		}
	})
}

/**
 * Converts markdown image embed to HTML img tag.
 * Optionally accepts a callback to add attributes to the img tag.
 * Returns a new array - does not modify the original.
 */
export function patchImageReferenceToImgTag(opts: { files: OutputFile[]; getAttributes?: (file: ImageFile) => string }): OutputFile[] {
	return patchImageReferences({
		files: opts.files,
		patchFn: (file, original_file_name) => {
			const attrs = opts.getAttributes?.(file) ?? ''
			const attrStr = attrs ? ` ${attrs}` : ''

			return {
				new_file_name: original_file_name,
				new_reference: `<img src="${he.escape(original_file_name)}"${attrStr} />`
			}
		}
	})
}

/**
 * Converts markdown image embed to HTML img tag with title attribute from annotation summary.
 * Returns a new array - does not modify the original.
 */
export function patchImageReferenceToTitledImgTag(opts: { files: OutputFile[] }): OutputFile[] {
	return patchImageReferenceToImgTag({
		files: opts.files,
		getAttributes: (file) => `title="${he.escape(file.annotation?.summary ?? '')}"`
	})
}

/**
 * Classic behavior: renames using metadata, adds path prefix, converts to titled img tag.
 * This is the original patchImageReferences behavior.
 * Returns a new array - does not modify the original.
 */
export function patchImageReferencesClassic(opts: { files: OutputFile[]; image_dir: string; markdown_dir: string }): OutputFile[] {
	// Calculate relative path from markdown_dir to image_dir
	const relativeImagePath = path.relative(opts.markdown_dir, opts.image_dir)

	// Step 1: Rename using metadata
	let result = patchImageReferenceAdoptMetadataName({ files: opts.files })

	// Step 2: Set image file paths relative to output (not absolute)
	// image_dir is absolute, so we need to make file_name relative to output root
	const imageDirBasename = path.basename(opts.image_dir)
	result = result.map((file) => {
		if (file.type === 'image') {
			const basename = path.basename(file.file_name)
			return {
				...file,
				file_name: path.join(imageDirBasename, basename)
			}
		}
		return file
	})

	// Step 3: Update markdown references to use relative path
	const originalToNewMap = new Map<string, string>()
	result.forEach((file) => {
		if (file.type === 'image') {
			const basename = path.basename(file.file_name)
			originalToNewMap.set(file.file_name, path.join(relativeImagePath, basename))
		}
	})

	// Update references in markdown
	result = result.map((file) => {
		if (file.type === 'markdown') {
			let content = file.content
			originalToNewMap.forEach((newRef, oldPath) => {
				const basename = path.basename(oldPath)
				const regex = new RegExp(`!\\[[^\\]]*\\]\\(${escapeRegex(oldPath)}\\)`, 'g')
				content = content.replace(regex, `<img src="${newRef}" title="${basename}" />`)
			})
			return { ...file, content }
		}
		return file
	})

	return result
}

/**
 * Rename-only behavior: renames using metadata and adds path prefix.
 * Keeps the markdown ![name](path) format without converting to img tag.
 * Returns a new array - does not modify the original.
 */
export function patchImageReferencesRename(opts: { files: OutputFile[]; mv_relative_image_dir: string }): OutputFile[] {
	// Step 1: Rename using metadata
	let result = patchImageReferenceAdoptMetadataName({ files: opts.files })

	// Step 2: Add path prefix
	result = patchImageReferencePathPrefix({
		files: result,
		prefix: opts.mv_relative_image_dir
	})

	return result
}
