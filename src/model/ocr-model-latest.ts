import { mistral } from './client.js'

const result = await mistral.models.list({})

export const ocr_model_latest = result.data.find((m) => m.aliases.includes('mistral-ocr-latest'))!

if (!ocr_model_latest) {
	throw new Error('OCR model with alias "mistral-ocr-latest" not found')
}

// List available OCR models for debugging
const availableOcrModels = result.data.filter((m) => m.id.includes('ocr') || m.id.includes('pixtral')).map((m) => m.id)
console.log('[OCR Models] Available models:', availableOcrModels)

// Find the previous OCR model version as fallback
// Get all mistral-ocr models and sort them to find the one before latest
const ocrModels = result.data.filter((m) => m.id.startsWith('mistral-ocr-')).sort((a, b) => b.id.localeCompare(a.id)) // Sort descending

// Find the latest model in the sorted list, then pick the next one
const latestIndex = ocrModels.findIndex((m) => m.id === ocr_model_latest.id)
export const ocr_model_fallback =
	latestIndex >= 0 && latestIndex < ocrModels.length - 1 ? ocrModels[latestIndex + 1] : ocrModels.find((m) => m.id !== ocr_model_latest.id) || ocr_model_latest

console.log(`[OCR Models] Latest: ${ocr_model_latest.id}, Fallback: ${ocr_model_fallback.id}`)
