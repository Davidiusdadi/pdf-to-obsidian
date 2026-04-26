import OpenAI from 'openai'

const baseURL = process.env.DOTS_OCR_BASE_URL ?? 'http://127.0.0.1:8000/v1'
const apiKey = process.env.DOTS_OCR_API_KEY ?? 'dummy'

export const dotsOcrModel = process.env.DOTS_OCR_MODEL ?? 'dots.ocr'

export const dotsOcr = new OpenAI({
	baseURL,
	apiKey,
	timeout: 5 * 60 * 1000,
	maxRetries: 0
})
