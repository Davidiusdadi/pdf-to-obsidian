export const EXTRACT_TOC_PROMPT = `You are analyzing OCR output from the first pages of a scanned book.

Look for a table of contents, index, or contents page. These may be formatted in various ways.

If you find one:
- Extract each entry with its heading and indentation level
- indent_level: 0 for main chapters, 1 for sub-chapters, 2 for sub-sub-chapters, etc.
- page_num: Only include if a page number is explicitly present. Omit this field entirely if no page number is found.
- Set tool_choice to "extract_toc" and populate the entries array

If NO table of contents is found, set tool_choice to "no_toc_found".`
