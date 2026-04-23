/**
 * LaTeX to Unicode Converter
 *
 * Converts LaTeX math notation to plain Unicode text by leveraging KaTeX's HTML
 * rendering and parsing its semantic structure.
 *
 * ## General Logic
 *
 * 1. KaTeX renders LaTeX to HTML with semantic CSS classes (mfrac, msupsub, sqrt, etc.)
 * 2. We parse this HTML into a HAST (HTML Abstract Syntax Tree) using unified/rehype
 * 3. A custom tree walker extracts text while understanding KaTeX's structure:
 *    - CSS `top` positioning determines superscript (negative) vs subscript (positive)
 *    - Specific classes trigger special handling (fractions, roots, text content)
 * 4. The markdown wrapper uses regex to find $...$ and $$...$$ delimiters
 *
 * ## Special Handling Cases
 *
 * | Case | Input | Output | How |
 * |------|-------|--------|-----|
 * | Superscript | `$x^2$` | `x²` | Detects `msupsub` class, maps digits to Unicode superscripts |
 * | Subscript | `$H_2O$` | `H₂O` | Uses CSS `top` value to distinguish from superscript |
 * | Fractions | `$3\frac{1}{2}$` | `3 1/2` | Detects `mfrac` class, extracts num/denom by position |
 * | Square roots | `$\sqrt{2}$` | `√2` | Detects `sqrt` class, prepends √ symbol |
 * | Text in scripts | `$2^{\text{nd}}$` | `2nd` | Detects `text`/`mathnormal` class, skips Unicode conversion |
 * | Symbols | `$\alpha$` | `α` | KaTeX renders as Unicode, we just extract the text |
 * | Operators | `$x + y$` | `x + y` | Converts `mspace` class to actual spaces |
 * | Literal dollars | `costs $5` | `costs $5` | Regex requires non-space after opening $ |
 *
 * ## Preserved Formatting
 *
 * - Newlines are never removed (regex uses ` *` not `\s*`)
 * - Document structure (headers, paragraphs) stays intact
 * - Non-LaTeX content passes through unchanged
 *
 * @module latex-to-unicode
 */

import { unified } from 'unified'
import rehypeParse from 'rehype-parse'
import { visit } from 'unist-util-visit'
import type { Element, Text, Node } from 'hast'
import katex from 'katex'

// Unicode superscript/subscript maps
const SUPERSCRIPT_MAP: Record<string, string> = {
	'0': '⁰',
	'1': '¹',
	'2': '²',
	'3': '³',
	'4': '⁴',
	'5': '⁵',
	'6': '⁶',
	'7': '⁷',
	'8': '⁸',
	'9': '⁹',
	'+': '⁺',
	'-': '⁻',
	'=': '⁼',
	'(': '⁽',
	')': '⁾',
	n: 'ⁿ',
	i: 'ⁱ'
}

const SUBSCRIPT_MAP: Record<string, string> = {
	'0': '₀',
	'1': '₁',
	'2': '₂',
	'3': '₃',
	'4': '₄',
	'5': '₅',
	'6': '₆',
	'7': '₇',
	'8': '₈',
	'9': '₉',
	'+': '₊',
	'-': '₋',
	'=': '₌',
	'(': '₍',
	')': '₎'
}

function hasClass(className: unknown, target: string): boolean {
	return Array.isArray(className) && className.includes(target)
}

function toSuperscript(text: string): string {
	return [...text].map((c) => SUPERSCRIPT_MAP[c] ?? c).join('')
}

function toSubscript(text: string): string {
	return [...text].map((c) => SUBSCRIPT_MAP[c] ?? c).join('')
}

function getTopValue(style: unknown): number | null {
	if (typeof style !== 'string') return null
	const match = style.match(/top:\s*(-?[\d.]+)em/)
	return match ? parseFloat(match[1]) : null
}

type Context = { sup?: boolean; sub?: boolean; inFraction?: boolean; inText?: boolean }

/**
 * Custom walker that understands KaTeX's HTML structure.
 * Handles superscripts, subscripts, fractions, and square roots.
 */
function extractKatexText(node: Node, context: Context = {}): string {
	if (node.type === 'text') {
		const text = (node as Text).value
		// Skip zero-width spaces used for vlist spacing
		if (text === '\u200B' || text === '​') return ''
		// Don't apply sup/sub conversion to \text{} content
		if (context.inText) return text
		if (context.sup) return toSuperscript(text)
		if (context.sub) return toSubscript(text)
		return text
	}

	if (node.type !== 'element') return ''

	const el = node as Element
	const className = el.properties?.className

	// Skip MathML annotation (we only want katex-html visual content)
	if (hasClass(className, 'katex-mathml')) return ''

	// Skip struts and other non-content elements
	if (hasClass(className, 'strut') || hasClass(className, 'pstrut')) return ''
	if (hasClass(className, 'frac-line')) return ''
	if (hasClass(className, 'vlist-s')) return ''

	// Convert mspace to actual space
	if (hasClass(className, 'mspace')) return ' '

	// Detect \text{} content - mathnormal or text class indicates text rendering
	// When inside \text{}, don't apply superscript/subscript unicode conversion
	if (hasClass(className, 'mathnormal') || hasClass(className, 'text')) {
		return el.children.map((c) => extractKatexText(c, { ...context, inText: true })).join('')
	}

	// Skip SVG elements (used for sqrt symbol, etc.)
	if (el.tagName === 'svg') return ''
	if (hasClass(className, 'hide-tail')) return ''
	if (hasClass(className, 'svg-align')) {
		// Extract just the content, skipping position transformation
		return el.children.map((c) => extractKatexText(c, { inFraction: true })).join('')
	}

	// Handle square roots
	if (hasClass(className, 'sqrt')) {
		// Extract content without applying sup/sub transformation
		const content = el.children.map((c) => extractKatexText(c, { inFraction: true })).join('')
		return '√' + content.trim()
	}

	// Handle fractions - always use slash format (e.g., 1/2 instead of ½)
	// Add leading space for mixed numbers like 3½
	if (hasClass(className, 'mfrac')) {
		// Find all content spans with top positions in the vlist
		const contentSpans: { top: number; text: string }[] = []

		visit(el, 'element', (child: Element) => {
			const style = child.properties?.style
			const top = getTopValue(style)
			if (top !== null && !hasClass(child.properties?.className, 'pstrut')) {
				const text = extractKatexText(child, { inFraction: true })
				if (text.trim()) {
					contentSpans.push({ top, text: text.trim() })
				}
			}
		})

		// Sort by top: more negative = higher = numerator
		contentSpans.sort((a, b) => a.top - b.top)

		if (contentSpans.length >= 2) {
			const numerator = contentSpans[0].text
			const denominator = contentSpans[contentSpans.length - 1].text
			// Leading space helps with mixed numbers (3 1/2), trimmed later if at start
			return ` ${numerator}/${denominator}`
		}

		return contentSpans.map((s) => s.text).join('/')
	}

	// Handle superscript/subscript (msupsub)
	if (hasClass(className, 'msupsub')) {
		// Check if it's sup-only (vlist-t without vlist-t2) or has both/sub (vlist-t2)
		let hasVlistT2 = false
		visit(el, 'element', (child: Element) => {
			if (hasClass(child.properties?.className, 'vlist-t2')) {
				hasVlistT2 = true
			}
		})

		if (!hasVlistT2) {
			// Superscript only
			return el.children.map((c) => extractKatexText(c, { sup: true })).join('')
		}

		// Has subscript (and possibly superscript)
		// Baseline is around -2.7em (from pstrut height)
		const BASELINE = -2.7
		let result = ''

		visit(el, 'element', (child: Element) => {
			const top = getTopValue(child.properties?.style)

			if (top !== null) {
				// Determine if this is sup or sub based on position relative to baseline
				if (top < BASELINE - 0.1) {
					// Above baseline = superscript
					result += extractKatexText(child, { sup: true })
				} else if (top > BASELINE + 0.1) {
					// Below baseline = subscript
					result += extractKatexText(child, { sub: true })
				}
			}
		})

		return result
	}

	// For positioned spans (inside vlist), determine context from top value
	// But only if we're not already in a fraction context
	if (!context.inFraction) {
		const style = el.properties?.style
		const top = getTopValue(style)
		if (top !== null) {
			const BASELINE = -2.7
			if (top < BASELINE - 0.1) {
				return el.children.map((c) => extractKatexText(c, { sup: true })).join('')
			} else if (top > BASELINE + 0.1) {
				return el.children.map((c) => extractKatexText(c, { sub: true })).join('')
			}
		}
	}

	// Default: recurse into children preserving context
	return el.children.map((c) => extractKatexText(c, context)).join('')
}

/**
 * Convert LaTeX to Unicode using KaTeX's rendering.
 * Uses unified/rehype to parse the HTML output.
 *
 * @param tex - LaTeX string (without $ delimiters)
 * @returns Unicode representation
 */
export function latexToUnicode(tex: string): string {
	try {
		const html = katex.renderToString(tex, { throwOnError: false })
		const hast = unified().use(rehypeParse, { fragment: true }).parse(html)

		let katexHtmlNode: Element | null = null
		visit(hast, 'element', (node: Element) => {
			if (hasClass(node.properties?.className, 'katex-html')) {
				katexHtmlNode = node
			}
		})

		if (!katexHtmlNode) return tex

		const result = extractKatexText(katexHtmlNode)
		// Clean up any extra whitespace
		return result.replace(/\s+/g, ' ').trim()
	} catch {
		return tex
	}
}

/**
 * Convert inline LaTeX in markdown to plain Unicode text.
 * Only modifies content within $...$ or $$...$$, preserving all other formatting exactly.
 * Normalizes spaces around LaTeX (collapses multiple spaces to one).
 *
 * @param markdown - Markdown string with LaTeX annotations
 * @returns Markdown with LaTeX converted to Unicode, all other formatting preserved
 *
 * @example
 * markdownStripInlineLatex('The $48^{\\text{th}}$ item costs $5')
 * // Returns: 'The 48th item costs $5'
 *
 * @example
 * markdownStripInlineLatex('$\\bigcirc$ 56 $\\oplus$ 60')
 * // Returns: '◯ 56 ⊕ 60'
 */
export function markdownStripInlineLatex(markdown: string): string {
	// Early return if no $ present
	if (!markdown.includes('$')) {
		return markdown
	}

	// Match block math first: $$...$$ (non-greedy), with optional surrounding spaces (not newlines)
	let result = markdown.replace(/( *)\$\$(.+?)\$\$( *)/gs, (_, before, tex, after) => {
		const converted = latexToUnicode(tex.trim())
		// Normalize: at most one space on each side
		const spaceBefore = before.length > 0 ? ' ' : ''
		const spaceAfter = after.length > 0 ? ' ' : ''
		return spaceBefore + converted + spaceAfter
	})

	// Match inline math: $...$ with optional surrounding spaces (not newlines)
	// - Not preceded by backslash (escaped dollar)
	// - Not preceded by another $ (part of $$)
	// - Content must not start or end with space (CommonMark rule)
	// - Content must not be empty
	result = result.replace(/( *)(?<![\\\$])\$([^\$\s](?:[^\$]*[^\$\s])?)\$(?!\$)( *)/g, (_, before, tex, after) => {
		const converted = latexToUnicode(tex)
		// Normalize: at most one space on each side
		const spaceBefore = before.length > 0 ? ' ' : ''
		const spaceAfter = after.length > 0 ? ' ' : ''
		return spaceBefore + converted + spaceAfter
	})

	// Also handle single character: $x$ with optional surrounding spaces (not newlines)
	result = result.replace(/( *)(?<![\\\$])\$([^\$\s])\$(?!\$)( *)/g, (_, before, tex, after) => {
		const converted = latexToUnicode(tex)
		const spaceBefore = before.length > 0 ? ' ' : ''
		const spaceAfter = after.length > 0 ? ' ' : ''
		return spaceBefore + converted + spaceAfter
	})

	return result
}

// Default export for convenience
export default markdownStripInlineLatex
