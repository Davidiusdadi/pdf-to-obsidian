import { ChatAnthropic } from '@langchain/anthropic'
import type { BaseChatModel } from '@langchain/core/language_models/chat_models'

export interface CreateModelOptions {
	/** Model name (default: 'claude-3-5-sonnet-20241022') */
	model?: string
	/** API key (default: process.env.ANTHROPIC_API_KEY) */
	apiKey?: string
	/** Temperature for sampling (default: 0) */
	temperature?: number
	/** Maximum tokens to generate */
	maxTokens?: number
}

/**
 * Creates a configurable LangChain chat model.
 * Currently supports Anthropic Claude models.
 *
 * @param options - Model configuration options
 * @returns Configured chat model instance
 */
export function createModel(options: CreateModelOptions = {}): BaseChatModel {
	const { model = 'claude-sonnet-4-5', apiKey = process.env.ANTHROPIC_API_KEY, temperature = 0, maxTokens } = options

	if (!apiKey) {
		throw new Error('ANTHROPIC_API_KEY environment variable is not set or apiKey was not provided')
	}

	return new ChatAnthropic({
		model,
		anthropicApiKey: apiKey,
		temperature,
		maxTokens
	})
}
