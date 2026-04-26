# pdf-to-obsidian

Converts PDFs (or images, or image sequences) into Obsidian-flavored Markdown. Pluggable OCR backend (dots.ocr or Mistral), Claude for TOC and metadata.

## Usage

```ts
import { workflowPDFtoObsidianMd } from 'pdf-to-obsidian'

await workflowPDFtoObsidianMd({
  pdf: 'path/to/book.pdf',           // also accepts: a single .jpg/.png, a directory of pages, or a glob
  output_dir: 'path/to/output',
  ocr_provider: 'dots',              // or 'mistral'
  toc: ['detect', 'generate_from_h1'],
  hook_preprocess_page: async (file) => file
})
```

| Param | Type | Default | Purpose |
|---|---|---|---|
| `pdf` | `string` | — | Input path: a `.pdf`, a single image, a directory of images, or a glob |
| `output_dir` | `string?` | alongside PDF | Where to write output |
| `ocr_provider` | `'dots' \| 'mistral'` | `'dots'` | Which OCR backend to use |
| `toc` | `('detect' \| 'generate_from_h1' \| 'ignore')[]` | `['detect', 'generate_from_h1']` | TOC strategy chain. First match (or `'ignore'`) wins. Exhausting the chain without a match aborts. |
| `maxSegmentMb` | `number` | `25` | Mistral PDF-batch chunk size (ignored for dots.ocr) |
| `max_pages` | `number?` | — | Debug truncation |
| `image_options` | `{ dpi?: number; maxDimensionPx?: number }` | `{ dpi: 200 }` | PDF render DPI and longest-edge clamp |
| `hook_preprocess_page` | `(file) => file` | — | Transform each page before write |

### Input sources

The `pdf` argument is resolved via `resolveInputSource`:
- **`*.pdf`** → rasterized via `pdftoppm` at `image_options.dpi`
- **`*.jpg`/`*.png`** → single-page input
- **Directory of `.jpg`/`.png` files** → image sequence (sorted alphabetically, one page each)
- **Glob pattern** (e.g. `pages/n*_w1200.jpg`) → image sequence

Image sequences run through the full workflow (TOC reconstruction, frontmatter, breadcrumbs) — useful for archive.org page scans or pre-rendered exports.

The `toc` option lets you trade cost for quality: `'detect'` uses Claude to parse the book's own TOC page (best, also extracts metadata); `'generate_from_h1'` reconstructs from markdown heading markers (free, coarser); `'ignore'` proceeds without any TOC. Chain them as fallbacks, e.g. `['detect', 'generate_from_h1', 'ignore']` — try LLM, then headings, otherwise just output the pages.

For simpler single-file variants, use the lower-level primitives directly (`mergeBatches`, `parseFileOcrPatch`, `ocrSingleImage`, `reconstructTocFromHeadings`, `extractIndexMd`, `markdownStripInlineLatex`, `markdownPromoteHeaderFooterToFrontmatter`). See `examples/`.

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

`examples/` has four single-fixture variants on the Art of War PDF (~130 pages, Project Gutenberg):

- `pnpm run example:single` — OCR only, one concatenated `.md`
- `pnpm run example:single-toc` — same, plus a TOC reconstructed from h1 markers (no LLM)
- `pnpm run example:single-toc-extracted` — same, but TOC and metadata extracted by Claude
- `pnpm run example:full` — per-page vault with chapter breadcrumbs, wikilinks, images

…and `examples/compare.ts`, which runs every fixture (PDFs, standalone images, image-sequence directories) through both providers into side-by-side output:

```bash
# all fixtures, dots provider
pnpm exec tsx --env-file=.env examples/compare.ts dots

# one fixture only
pnpm exec tsx --env-file=.env examples/compare.ts mistral art-of-war.pdf

# tighter render: 150 DPI, longest-edge clamp 1600 px
pnpm exec tsx --env-file=.env examples/compare.ts dots art-of-war.pdf --dpi 150 --max-dim 1600

# bound the page count
pnpm exec tsx --env-file=.env examples/compare.ts dots TheLittlePrince.pdf --max-pages 10
```

Output lands at `examples/output/<fixture>/<provider>/`; the OCR cache lives at `examples/output/<fixture>/.cache/` for solo images (shared, prefix-keyed by provider) or `<fixture>/<provider>/.cache/` for PDFs/sequences. Cache files survive deletion of the rendered output, so iterating on post-processing or frontmatter shape doesn't trigger fresh OCR.

A cold full run costs a few cents (Mistral) or only GPU time (dots.ocr). Results cache to `<output>/.cache/`; warm re-runs are free.

## The preprocess hook

`hook_preprocess_page` runs per page after frontmatter is added, before disk write. Bundled postprocessors:

- **`markdownStripInlineLatex(content: string): string`** — Mistral OCR emits inline LaTeX for superscripts, subscripts, fractions, Greek letters, and symbols (e.g. footnote markers as `$^{12}$`), which Obsidian doesn't render. This converts them to Unicode (`¹²`, `H₂O`, `α`). `examples/full.ts` wires it in.
- **`markdownPromoteHeaderFooterToFrontmatter({ headerKey?, footerKey? })`** — factory: returns a hook that lifts the page's detected header/footer (only dots.ocr classifies these separately) into YAML frontmatter under configurable keys. **Default behavior strips them entirely** — they're never appended to the body unless you opt in. `examples/compare.ts` wires it in.

You can compose: chain hooks by wrapping them in a single function that calls each in turn.

## Walk-through

```mermaid
flowchart TD
    Input([Input: PDF / image / sequence]) --> Resolve["resolveInputSource<br/><i>pdfinfo, fs.globSync</i>"]
    Resolve --> Load["loadPage per page<br/><i>pdftoppm@DPI for PDFs</i><br/><i>sharp downscale if maxDim set</i>"]
    Load --> OCR["<b>dots.ocr</b> (vLLM)<br/>or <b>Mistral</b> OCR"]
    OCR --> FaultTol{"per-page<br/>success?"}
    FaultTol -->|fail| Skip[log + skip page]
    FaultTol -->|ok| PatchImg[Patch image refs → img/]
    Skip --> PatchImg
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

Network calls are labelled by provider; italicised entries are shell-outs to system binaries. Everything else is local JS. OCR responses cache as YAML under `<output>/.cache/`, prefixed by provider (`.ocr_response_dots-N-N.yaml` / `.ocr_response_mistral-*.yaml`) so the two providers can share a directory. Claude TOC/metadata results are also cached. A single failed page no longer aborts the run — it's logged, skipped, and a warning is emitted with the failed page numbers.

## dots.ocr backend

The default OCR backend is **[dots.ocr](https://huggingface.co/rednote-hilab/dots.ocr)** — a 3B vision-language model (1.7B LLM backbone) that does layout detection + text recognition in a single forward pass. It's self-hosted via vLLM. Mistral OCR remains available as a hosted alternative — pick via `ocr_provider`.

### When to use dots.ocr over Mistral

| | dots.ocr | Mistral OCR |
|---|---|---|
| Cost | Free (self-hosted) | Per-page API cost |
| Layout categories | Title, Section-header, Text, List-item, Caption, Footnote, Formula, Table, Picture, Page-header, Page-footer | Text + images only |
| Image extraction | Crops bboxes from page raster (sharp) | Embedded images only |
| Page numbers | Detected as `Page-footer`, stripped from body | Included in text |
| Tables | Returns HTML | Plain text |
| Formulas | Returns LaTeX | Plain text |
| Requires GPU | Yes (~8 GB VRAM minimum) | No |
| Accuracy (OmniDocBench EN) | 0.125 edit distance | 0.268 edit distance |

Pick dots.ocr if you have a GPU available and want layout-aware output (headers, footers, tables, formulas) at no per-page cost. Stick with Mistral if you need a zero-setup hosted option.

### Tested hardware

NVIDIA RTX 4000 SFF Ada (20 GB VRAM), Ubuntu 24.04. The model occupies ~19 GB at `gpu-memory-utilization 0.90` (FP16). First page takes ~15 s while CUDA graphs warm up; steady-state at 200 DPI is ~16 s/page across a 130-page text-heavy PDF (Art of War). The previous default of 300 DPI was ~3× slower for negligible quality gain.

Minimum: ~8 GB VRAM with a smaller `--max-model-len`. Not tested on AMD/Metal.

### vLLM setup

```bash
# one-time: install uv + create venv
curl -LsSf https://astral.sh/uv/install.sh | sh
uv venv --python 3.12 /opt/dotsocr/.venv
source /opt/dotsocr/.venv/bin/activate

# install vLLM (requires python3.12-dev + build-essential for Triton JIT)
apt-get install -y python3.12-dev build-essential
uv pip install vllm "huggingface_hub[cli]" hf_transfer

# pull weights (~4 GB)
HF_HUB_ENABLE_HF_TRANSFER=1 hf download rednote-hilab/dots.ocr \
  --local-dir /opt/dotsocr/model

# start server (bind loopback; tunnel or keep local)
python -m vllm.entrypoints.openai.api_server \
  --model /opt/dotsocr/model \
  --served-model-name dots.ocr \
  --host 127.0.0.1 --port 8000 \
  --trust-remote-code \
  --max-model-len 16384 \
  --limit-mm-per-prompt '{"image": 1}' \
  --gpu-memory-utilization 0.90
```

Smoke test: `curl http://127.0.0.1:8000/v1/models` should return `{"data":[{"id":"dots.ocr",...}]}`.

Each page is rasterized to a 200 DPI JPEG (the dots.ocr authors' recommended resolution; total pixels should stay under ~11.3 MP / longest edge ≤ ~3360 px) and sent as a single image — one request per page. vLLM's `--limit-mm-per-prompt` enforces this; the model was trained on individual pages and doesn't handle multi-page input. Override via `image_options: { dpi, maxDimensionPx }` if needed.

### Environment

```
DOTS_OCR_BASE_URL=http://127.0.0.1:8000/v1
DOTS_OCR_MODEL=dots.ocr
DOTS_OCR_API_KEY=dummy          # vLLM ignores auth but the SDK requires a non-empty value
ANTHROPIC_API_KEY=...           # only needed for TOC / metadata extraction
```

The pipeline talks to vLLM over the standard OpenAI Chat Completions API (`/v1/chat/completions`) using the `openai` npm SDK. No custom server or protocol.

## Caveats

- Output tuned for Obsidian; valid CommonMark but some links only render there.
- Caching is hand-rolled YAML with no TTL or invalidation. Delete `.cache/` to force a fresh run.
- The LaTeX stripper uses KaTeX as an oracle (render to HTML, walk the HAST). Fine for footnotes, scripts, and symbols; a math-heavy textbook would likely expose gaps.
- LLM-based TOC detection is best-effort; Zod-validated but no retry on malformed responses.
- No automated tests; verification has been running it on real books and eyeballing the output.
- Mistral OCR caps around 1000 pages per document.

MIT.
