# pdf-to-obsidian

Converts PDF books into Obsidian-flavored Markdown. Mistral OCR for text, Claude for TOC and metadata.

## Usage

```ts
import { workflowPDFtoObsidianMd } from 'pdf-to-obsidian'

await workflowPDFtoObsidianMd({
  pdf: 'path/to/book.pdf',
  output_dir: 'path/to/output',
  on_no_toc: 'generate_from_h1',
  hook_preprocess_page: async (file) => file
})
```

| Param | Type | Default | Purpose |
|---|---|---|---|
| `pdf` | `string` | — | Input PDF path |
| `output_dir` | `string?` | alongside PDF | Where to write output |
| `on_no_toc` | `'generate_from_h1' \| 'abort' \| 'ignore'` | `'generate_from_h1'` | Fallback when no TOC is found |
| `maxSegmentMb` | `number` | `25` | OCR upload chunk size |
| `max_pages` | `number?` | — | Debug truncation |
| `hook_preprocess_page` | `(file) => file` | — | Transform each page before write |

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
    PDF([PDF]) --> PageCount[Get page count<br/>pdfinfo]
    PageCount --> Slice[Slice into segments<br/>qpdf → pdftoppm → convert]
    Slice --> OCR[Mistral OCR per segment]
    OCR --> PatchImg[Patch image refs → img/]
    PatchImg --> DetectTOC[Claude: detectToc]
    DetectTOC --> Extract[Claude: extractIndexMd<br/>TOC + metadata]
    Extract --> HasTOC{TOC found?}
    HasTOC -->|yes| Offset[Claude: extractPageOffset]
    HasTOC -->|no| OnNoTOC{on_no_toc}
    OnNoTOC -->|abort| Fail([failure])
    OnNoTOC -->|generate_from_h1| Local[reconstructTocFromHeadings]
    OnNoTOC -->|ignore| SkipTOC[no TOC]
    Offset --> Breadcrumbs[calcPageChapterProgress]
    Local --> Breadcrumbs
    SkipTOC --> FrontMatter
    Breadcrumbs --> FrontMatter[addFrontMatter]
    FrontMatter --> Hook[hook_preprocess_page]
    Hook --> Synth[metadata.md, contents.md, toc.md]
    Synth --> Write([writeOut])

    classDef mistral fill:#fff2cc,stroke:#d6b656
    classDef claude fill:#dae8fc,stroke:#6c8ebf
    classDef local fill:#d5e8d4,stroke:#82b366
    classDef shell fill:#f8cecc,stroke:#b85450
    class OCR mistral
    class DetectTOC,Extract,Offset claude
    class PatchImg,Local,Breadcrumbs,FrontMatter,Hook,Synth,Write,SkipTOC local
    class PageCount,Slice shell
```

Yellow = Mistral, blue = Claude, red = shell-out to system binaries (poppler-utils, qpdf, ImageMagick), green = local JS. Every network call is cached to YAML under `<output>/.cache/`; warm re-runs hit disk only.

## Caveats

- Output tuned for Obsidian; valid CommonMark but some links only render there.
- Caching is hand-rolled YAML with no TTL or invalidation. Delete `.cache/` to force a fresh run.
- The LaTeX stripper uses KaTeX as an oracle (render to HTML, walk the HAST). Fine for footnotes, scripts, and symbols; a math-heavy textbook would likely expose gaps.
- LLM-based TOC detection is best-effort; Zod-validated but no retry on malformed responses.
- No automated tests; verification has been running it on real books and eyeballing the output.
- Mistral OCR caps around 1000 pages per document.

MIT.
