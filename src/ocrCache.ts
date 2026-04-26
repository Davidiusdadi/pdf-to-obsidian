import fs from 'node:fs'
import path from 'node:path'
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'
import { createHash } from 'node:crypto'

/** Base cache options */
export interface BaseCacheOptions {
	/** Directory to store cache files */
	cacheDir: string
}

/** OCR cache options (uses from-to naming) */
export interface OcrCacheOptions extends BaseCacheOptions {
	/** Start page (0-based) */
	fromPage: number
	/** End page inclusive (0-based) */
	toPage: number
}

/** Prompt/LLM cache options (uses hash-based naming) */
export interface PromptCacheOptions extends BaseCacheOptions {
	/** Input parameters to hash */
	params: Record<string, any>
}

/** Union type for all cache options */
export type CacheOptions = OcrCacheOptions | PromptCacheOptions

/**
 * Type guard to check if options are OcrCacheOptions
 */
function isOcrCacheOptions(opts: CacheOptions): opts is OcrCacheOptions {
	return 'fromPage' in opts && 'toPage' in opts
}

/**
 * Type guard to check if options are PromptCacheOptions
 */
function isPromptCacheOptions(opts: CacheOptions): opts is PromptCacheOptions {
	return 'params' in opts
}

/**
 * Creates a hash from input parameters (sorted for consistency)
 */
function hashParams(params: Record<string, any>): string {
	const sortedKeys = Object.keys(params).sort()
	const normalized = sortedKeys.reduce(
		(acc, key) => {
			acc[key] = params[key]
			return acc
		},
		{} as Record<string, any>
	)

	const str = JSON.stringify(normalized)
	return createHash('sha256').update(str).digest('hex').substring(0, 16)
}

/**
 * Gets the cache file path based on the cache type
 */
export function getCachePath(opts: CacheOptions): string {
	if (isOcrCacheOptions(opts)) {
		return path.join(opts.cacheDir, `.ocr_response_dots-${opts.fromPage}-${opts.toPage}.yaml`)
	} else if (isPromptCacheOptions(opts)) {
		const hash = hashParams(opts.params)
		return path.join(opts.cacheDir, `.prompt_${hash}.yaml`)
	}

	throw new Error('Invalid cache options provided')
}

/**
 * Reads response from cache if it exists
 * @returns The cached response or null if not found
 */
export function readCache<T>(opts: CacheOptions): T | null {
	const cachePath = getCachePath(opts)

	if (fs.existsSync(cachePath)) {
		console.debug(`[cache] HIT: ${path.basename(cachePath)}`)
		const content = fs.readFileSync(cachePath, 'utf-8')
		return parseYaml(content) as T
	}

	console.debug(`[cache] MISS: ${path.basename(cachePath)}`)
	return null
}

/**
 * Writes response to cache
 */
export function writeCache<T>(opts: CacheOptions & { data: T }): void {
	const { cacheDir, data } = opts
	const cachePath = getCachePath(opts)

	// Ensure cache directory exists
	if (!fs.existsSync(cacheDir)) {
		fs.mkdirSync(cacheDir, { recursive: true })
	}

	const yamlContent = stringifyYaml(data, {
		indent: 2,
		lineWidth: 0, // Disable line wrapping
		defaultStringType: 'QUOTE_DOUBLE',
		defaultKeyType: 'PLAIN'
	})

	fs.writeFileSync(cachePath, yamlContent, 'utf-8')
	console.debug(`[cache] WRITE: ${path.basename(cachePath)}`)
}

// Backwards compatibility exports (now using YAML)
export const getOcrCachePath = getCachePath
export const readOcrCache = readCache
export const writeOcrCache = writeCache
