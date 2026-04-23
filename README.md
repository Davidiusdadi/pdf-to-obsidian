# pdf-to-obsidian

Converts PDF books into Obsidian-flavored Markdown. Mistral OCR for text, Claude for TOC and metadata.

## Usage

```ts
import { workflowPDFtoObsidianMd } from 'pdf-to-obsidian'

await workflowPDFtoObsidianMd({
  pdf: 'path/to/book.pdf',
  output_dir: 'path/to/output',
  toc: ['detect', 'generate_from_h1'],
  hook_preprocess_page: async (file) => file
})
```

| Param | Type | Default | Purpose |
|---|---|---|---|
| `pdf` | `string` | — | Input PDF path |
| `output_dir` | `string?` | alongside PDF | Where to write output |
| `toc` | `('detect' \| 'generate_from_h1' \| 'ignore')[]` | `['detect', 'generate_from_h1']` | TOC strategy chain. First match (or `'ignore'`) wins. Exhausting the chain without a match aborts. |
| `maxSegmentMb` | `number` | `25` | OCR upload chunk size |
| `max_pages` | `number?` | — | Debug truncation |
| `hook_preprocess_page` | `(file) => file` | — | Transform each page before write |

The `toc` option lets you trade cost for quality: `'detect'` uses Claude to parse the book's own TOC page (best, also extracts metadata); `'generate_from_h1'` reconstructs from markdown heading markers (free, coarser); `'ignore'` proceeds without any TOC. Chain them as fallbacks, e.g. `['detect', 'generate_from_h1', 'ignore']` — try LLM, then headings, otherwise just output the pages.

For simpler single-file variants, use the lower-level primitives directly (`mergeBatches`, `reconstructTocFromHeadings`, `extractIndexMd`, `markdownStripInlineLatex`). See `examples/`.

## What you get

Vault mode (full pipeline):

```
<book>/
├── metadata.md      # title, author, publisher, page_count
├── toc.md           # nested TOC with wikilinks
├── contents.md      # consolidated body
├── pages/           # one .md per page with prev/next + breadcrumb frontmatter
└── img/             # extracted figures
```

Single-file mode (the `example:single*` variants) writes one `<book>.md` plus `img/`.

## Setup

Needs `pdfinfo`, `qpdf`, `pdftoppm` (poppler-utils) and `convert` (ImageMagick) on the `PATH`.

```bash
# Debian/Ubuntu
sudo apt install poppler-utils qpdf imagemagick
# macOS
brew install poppler qpdf imagemagick

pnpm install
cp .env.example .env   # fill in MISTRAL_API_KEY and ANTHROPIC_API_KEY
```

## Examples

`examples/` has four variants on the Art of War PDF (~130 pages, Project Gutenberg):

- `pnpm run example:single` — OCR only, one concatenated `.md`
- `pnpm run example:single-toc` — same, plus a TOC reconstructed from h1 markers (no LLM)
- `pnpm run example:single-toc-extracted` — same, but TOC and metadata extracted by Claude
- `pnpm run example:full` — per-page vault with chapter breadcrumbs, wikilinks, images

A cold full run costs a few cents. Results cache to `<output>/.cache/`; re-runs are free.

## The preprocess hook

`hook_preprocess_page` runs per page before disk write. Useful because Mistral OCR emits inline LaTeX for superscripts, subscripts, fractions, Greek letters, and symbols (e.g. footnote markers as `$^{12}$`), which Obsidian doesn't render. The bundled `markdownStripInlineLatex` converts these to Unicode (`¹²`, `H₂O`, `α`). `examples/full.ts` wires it in.

## Walk-through

```mermaid
flowchart TD
    PDF([PDF]) --> PageCount["Get page count<br/><i>pdfinfo</i>"]
    PageCount --> Slice["Slice into segments<br/><i>qpdf → pdftoppm → convert</i>"]
    Slice --> OCR["<b>Mistral</b>: OCR per segment"]
    OCR --> PatchImg[Patch image refs → img/]
    PatchImg --> TocLoop{"for each strategy in toc"}
    TocLoop -->|detect| Detect["<b>Claude</b>: detectToc + extractIndexMd<br/>TOC + metadata"]
    Detect -->|found| Offset["<b>Claude</b>: extractPageOffset"]
    Detect -->|not found| TocLoop
    TocLoop -->|generate_from_h1| Local[reconstructTocFromHeadings]
    Local -->|found| Breadcrumbs
    Local -->|no headings| TocLoop
    TocLoop -->|ignore| SkipTOC[no TOC]
    TocLoop -->|exhausted| Fail([failure])
    Offset --> Breadcrumbs[calcPageChapterProgress]
    SkipTOC --> FrontMatter
    Breadcrumbs --> FrontMatter[addFrontMatter]
    FrontMatter --> Hook[hook_preprocess_page]
    Hook --> Synth[metadata.md, contents.md, toc.md]
    Synth --> Write([writeOut])
```

Network calls are labelled by provider; italicised entries are shell-outs to system binaries. Everything else is local JS. Mistral and Claude results are cached as YAML under `<output>/.cache/`; warm re-runs hit disk only.

## Caveats

- Output tuned for Obsidian; valid CommonMark but some links only render there.
- Caching is hand-rolled YAML with no TTL or invalidation. Delete `.cache/` to force a fresh run.
- The LaTeX stripper uses KaTeX as an oracle (render to HTML, walk the HAST). Fine for footnotes, scripts, and symbols; a math-heavy textbook would likely expose gaps.
- LLM-based TOC detection is best-effort; Zod-validated but no retry on malformed responses.
- No automated tests; verification has been running it on real books and eyeballing the output.
- Mistral OCR caps around 1000 pages per document.

MIT.
