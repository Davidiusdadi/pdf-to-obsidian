# pdf-to-obsidian

Converts PDFs (or images, or image sequences) into Obsidian-flavored Markdown. Pluggable OCR backends — **dots.ocr 1.0**, **dots.mocr** (the 2026 successor), **Qwen3-VL 8B**, or **Mistral OCR** — with Claude for TOC and metadata.

## Usage

The library exposes one function for the full pipeline:

```ts
import { ocrProcess } from 'pdf-to-obsidian'

await ocrProcess({
  input: 'path/to/book.pdf',         // also accepts: a single .jpg/.png, a directory of pages, or a glob
  output_dir: 'path/to/output',
  ocr_provider: 'dots-mocr',         // see PROVIDERS below
  toc: ['detect', 'generate_from_h1'],
  hook_preprocess_page: async (file) => file
})
```

…and a higher-level `runOCRJob` wrapper that defaults the post-processor and is also a CLI:

```ts
import { runOCRJob } from 'pdf-to-obsidian'

await runOCRJob({
  input: 'path/to/book.pdf',
  outputDir: 'path/to/out',
  provider: 'dots-mocr'
})
```

```bash
# CLI form
tsx --env-file=.env src/runOCRJob.ts \
  --input ./book.pdf --provider dots-mocr --output ./out
```

## Providers

| ID | Backend | Where it runs | Strengths | Weaknesses |
|---|---|---|---|---|
| `dots-1.0` | rednote-hilab/dots.ocr 1.0 | self-hosted vLLM | strong layout detection, faithful transcription, page header/footer classified | tight per-element bbox crops can miss adjacent picture regions |
| `dots-mocr` | rednote-hilab/dots.mocr (2026) | self-hosted vLLM | same shape as dots-1.0; lower edit distance and better reading order in Rednote's published numbers | same image-region cropping limitation as dots-1.0 |
| `qwen3-vl-8b` | Qwen3-VL 8B Instruct | ollama (local or tunneled) | wider picture-region crops; HTML-mode native; smaller VRAM footprint (~6 GB) | paraphrases occasionally; no native page-header/footer classification at this size |
| `mistral` | mistral-ocr-latest | hosted (paid API) | best illustration cropping; PDF batch mode | hallucinates uncommon non-English words; no header/footer classification |

Each is a **profile** in `src/providers/profiles.ts` — an `(id → { kind, baseUrl, model, prompt, imageOptions })` lookup. Cache files are keyed by id (`.ocr_response_<id>-<from>-<to>.yaml`), so multiple providers can share the same cache directory without collision.

### `ocrProcess` options

| Param | Type | Default | Purpose |
|---|---|---|---|
| `input` | `string` | — | Input path: a `.pdf`, single image, directory of images, or glob |
| `output_dir` | `string?` | alongside input | Where to write output |
| `ocr_provider` | `ProviderId` | `'dots-1.0'` | One of the keys in `PROVIDERS` |
| `prompt_name` | `string?` | profile default | Override the prompt sent to the model (e.g. `layout_all_en`, `qwenvl_html`) |
| `toc` | `('detect' \| 'generate_from_h1' \| 'ignore')[]` | `['detect', 'generate_from_h1']` | TOC strategy chain. First match (or `'ignore'`) wins. Exhausting the chain aborts. |
| `image_options` | `{ dpi?: number; maxDimensionPx?: number }` | per-provider | PDF render DPI and longest-edge clamp; merged on top of provider profile defaults |
| `max_pages` | `number?` | — | Debug truncation |
| `maxSegmentMb` | `number` | `25` | Mistral PDF-batch chunk size (ignored for per-page providers) |
| `hook_preprocess_page` | `(file) => file` | — | Transform each page before write |

### Input sources

The `input` argument is resolved via `resolveInputSource`:

- **`*.pdf`** → rasterized via `pdftoppm` at `image_options.dpi`
- **`*.jpg`/`*.png`** → single-page input
- **Directory of `.jpg`/`.png` files** → image sequence (sorted alphabetically)
- **Glob pattern** (e.g. `pages/n*_w1200.jpg`) → image sequence

Image sequences run through the full vault workflow (TOC reconstruction, frontmatter, breadcrumbs) — useful for archive.org page scans or pre-rendered exports.

For lower-level access, the primitives behind `ocrProcess` are exported: `mergeBatches`, `parseFileOcrPatch`, `resolveInputSource`, `loadPage`, `reconstructTocFromHeadings`, `extractIndexMd`, `markdownStripInlineLatex`, `markdownPromoteHeaderFooterToFrontmatter`. See `examples/`.

## What you get

```
<book>/
├── metadata.md      # title, author, publisher, page_count
├── toc.md           # nested TOC with wikilinks
├── contents.md      # consolidated body
├── pages/           # one .md per page with prev/next + breadcrumb frontmatter
├── img/             # extracted figures
└── .cache/          # YAML OCR cache, prefix-keyed by provider id
```

Same output shape regardless of input type or provider — a single file, a glob of pages, and a 1000-page PDF all yield the same structure.

## Setup

System binaries: `pdfinfo`, `qpdf`, `pdftoppm` (poppler-utils) and `convert` (ImageMagick) on the `PATH`.

```bash
# Debian/Ubuntu
sudo apt install poppler-utils qpdf imagemagick
# macOS
brew install poppler qpdf imagemagick

pnpm install
cp .env.example .env   # fill in keys (see below)
```

`.env` keys:

```
# dots-1.0 / dots-mocr (vLLM)
DOTS_OCR_BASE_URL=http://127.0.0.1:8000/v1
DOTS_OCR_API_KEY=dummy

# qwen3-vl-8b (ollama)
OLLAMA_BASE_URL=http://127.0.0.1:11434/v1

# mistral (hosted)
MISTRAL_API_KEY=...

# Claude — only needed when toc includes 'detect'
ANTHROPIC_API_KEY=...
```

## Examples

### Single-fixture variants (legacy demos)

`examples/` has four scripts that run the Art of War PDF (~130 pages, Project Gutenberg):

- `pnpm run example:single` — OCR only, one concatenated `.md`
- `pnpm run example:single-toc` — same, plus a TOC reconstructed from h1 markers (no LLM)
- `pnpm run example:single-toc-extracted` — same, but TOC and metadata extracted by Claude
- `pnpm run example:full` — per-page vault with chapter breadcrumbs, wikilinks, images

### Multi-fixture, multi-provider runs

Two flavours, side by side:

- **`examples/compare.ts`** (legacy, positional args) — runs all fixtures with one provider:
  ```bash
  tsx --env-file=.env examples/compare.ts dots-mocr             # all fixtures
  tsx --env-file=.env examples/compare.ts mistral art-of-war.pdf
  tsx --env-file=.env examples/compare.ts dots-mocr --max-pages 10 --dpi 150 --max-dim 1600
  ```

- **`examples/runOCRForExamples.ts`** (refactored, yargs) — uses `runOCRJob`, accepts comma-separated provider lists:
  ```bash
  tsx --env-file=.env examples/runOCRForExamples.ts --providers dots-mocr,qwen3-vl-8b
  tsx --env-file=.env examples/runOCRForExamples.ts --providers mistral --fixture magazine-article-ueber-ki-with-illustration.jpg
  ```

Output lands at `examples/output/<fixture>/<provider-id>/`. Cache lives next to it. Cache files survive deletion of the rendered output, so iterating on post-processing or frontmatter shape doesn't trigger fresh OCR.

A cold full run costs a few cents (Mistral) or only GPU time (dots.* / qwen3-vl). Warm re-runs are free.

### Multi-provider GPU orchestration

The two `dots-*` profiles and `qwen3-vl-8b` all sit on a 20 GB GPU and **cannot be loaded simultaneously**. To run them on the same machine:

1. Start vLLM with `dots.ocr` → `runOCRForExamples --providers dots-1.0`
2. Stop vLLM, start with `dots.mocr` → `runOCRForExamples --providers dots-mocr`
3. Stop vLLM (frees GPU). Ollama auto-loads → `runOCRForExamples --providers qwen3-vl-8b`
4. `runOCRForExamples --providers mistral` — no GPU needed, can run any time

Cache files for each provider are independent, so the swap dance only happens on cold runs.

### Golden samples

`examples/golden_samples/<fixture>/pages/000_page.md` is a hand-curated reference transcription for select fixtures, used as ground truth when evaluating providers. `notes.md` next to it captures visual observations OCR can't infer (page layout, hard cases, illustration content).

## Post-processing hooks

`hook_preprocess_page` runs per page after frontmatter is added, before disk write. Bundled postprocessors:

- **`markdownStripInlineLatex(content: string): string`** — Mistral OCR emits inline LaTeX for superscripts, subscripts, fractions, Greek letters, and symbols (e.g. footnote markers as `$^{12}$`), which Obsidian doesn't render. This converts them to Unicode (`¹²`, `H₂O`, `α`). `examples/full.ts` wires it in.
- **`markdownPromoteHeaderFooterToFrontmatter({ headerKey?, footerKey? })`** — factory: returns a hook that lifts the page's detected header/footer (only dots.* classify these separately) into YAML frontmatter under configurable keys. **Default behavior strips them entirely** — they're never appended to the body unless you opt in. `examples/runOCRForExamples.ts` and `runOCRJob` wire it in.

You can compose: chain hooks by wrapping them in a single function that calls each in turn.

## Walk-through

```mermaid
flowchart TD
    Input([Input: PDF / image / sequence]) --> Resolve["resolveInputSource<br/><i>pdfinfo, fs.globSync</i>"]
    Resolve --> Load["loadPage per page<br/><i>pdftoppm@DPI for PDFs</i><br/><i>sharp downscale if maxDim set</i>"]
    Load --> Profile{provider profile.kind}
    Profile -->|dots-vllm| OCRdots["dots.ocr / dots.mocr<br/><i>vLLM /v1/chat/completions</i>"]
    Profile -->|qwen-ollama| OCRqwen["Qwen3-VL HTML mode<br/><i>ollama /v1/chat/completions</i>"]
    Profile -->|mistral| OCRmistral["mistral-ocr-latest<br/><i>hosted SDK</i>"]
    OCRdots --> FaultTol{per-page<br/>success?}
    OCRqwen --> FaultTol
    OCRmistral --> FaultTol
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

Italicised entries are shell-outs to system binaries; everything else is local TS. OCR responses cache as YAML under `<output>/.cache/`, prefixed by provider id (e.g. `.ocr_response_dots-mocr-N-N.yaml`). Claude TOC/metadata results are also cached. A single failed page no longer aborts the run — it's logged, skipped, and a warning is emitted with the failed page numbers.

## dots.ocr / dots.mocr backend (vLLM)

[dots.ocr](https://huggingface.co/rednote-hilab/dots.ocr) is a 3B vision-language model (1.7B LLM backbone) that does layout detection + text recognition in a single forward pass. The 2026 successor [dots.mocr](https://huggingface.co/rednote-hilab/dots.mocr) is a drop-in replacement (same prompt, same output JSON schema) with reduced edit distance and better reading order in Rednote's published numbers. Both are self-hosted via vLLM.

| | dots-1.0 | dots-mocr | qwen3-vl-8b | mistral |
|---|---|---|---|---|
| Cost | Free (self-hosted) | Free (self-hosted) | Free (self-hosted) | Per-page API cost |
| Per-element bbox JSON | ✓ | ✓ | HTML with `data-bbox` | ✗ |
| Page header/footer classified | ✓ | ✓ | ✗ at 8B | ✗ |
| Image extraction | ✓ (per-Picture bbox) | ✓ | ✓ (wider crops) | ✓ (best framing) |
| Tables | HTML | HTML | HTML | plain text |
| Formulas | LaTeX | LaTeX | LaTeX | plain text |
| Requires GPU | ~17 GB | ~17 GB | ~6 GB | None |

### Tested hardware

NVIDIA RTX 4000 SFF Ada (20 GB VRAM), Ubuntu 24.04. dots.* occupy ~19 GB at `gpu-memory-utilization 0.90` (FP16). qwen3-vl:8b-instruct uses ~7 GB. First page on dots takes ~15 s while CUDA graphs warm up; steady-state at 200 DPI is ~16 s/page. The previous default of 300 DPI was ~3× slower for negligible quality gain.

Minimum: ~8 GB VRAM with a smaller `--max-model-len`. Not tested on AMD/Metal.

### vLLM setup (one-time)

```bash
# install uv + create venv
curl -LsSf https://astral.sh/uv/install.sh | sh
uv venv --python 3.12 /opt/dotsocr/.venv
source /opt/dotsocr/.venv/bin/activate

# install vLLM (requires python3.12-dev + build-essential for Triton JIT)
apt-get install -y python3.12-dev build-essential
uv pip install vllm "huggingface_hub[cli]" hf_transfer

# pull weights (dots.ocr 1.0)
HF_HUB_ENABLE_HF_TRANSFER=1 hf download rednote-hilab/dots.ocr  --local-dir /opt/dotsocr/model
# pull dots.mocr (the 2026 successor; ~6 GB)
HF_HUB_ENABLE_HF_TRANSFER=1 hf download rednote-hilab/dots.mocr --local-dir /opt/dotsmocr/model
```

Start vLLM with one of the models (only one fits at a time):

```bash
# dots.ocr 1.0
python -m vllm.entrypoints.openai.api_server \
  --model /opt/dotsocr/model --served-model-name dots.ocr \
  --host 127.0.0.1 --port 8000 --trust-remote-code \
  --max-model-len 16384 --limit-mm-per-prompt '{"image": 1}' \
  --gpu-memory-utilization 0.90

# dots.mocr (same flags, different model path + name)
python -m vllm.entrypoints.openai.api_server \
  --model /opt/dotsmocr/model --served-model-name dots.mocr \
  --host 127.0.0.1 --port 8000 --trust-remote-code \
  --max-model-len 16384 --limit-mm-per-prompt '{"image": 1}' \
  --gpu-memory-utilization 0.90
```

Smoke test: `curl http://127.0.0.1:8000/v1/models` should return `{"data":[{"id":"dots.ocr",...}]}` (or `dots.mocr`).

Each page is rasterized to a 200 DPI JPEG (the dots.ocr authors' recommended resolution; total pixels under ~11.3 MP / longest edge ≤ ~3360 px) and sent as a single image. vLLM's `--limit-mm-per-prompt` enforces single-image input; the model was trained on individual pages and doesn't handle multi-page input.

## qwen3-vl-8b backend (ollama)

```bash
ollama pull qwen3-vl:8b-instruct
```

The profile uses `qwenvl html` mode — Qwen3-VL emits HTML with `data-bbox="x1 y1 x2 y2"` attributes (coords normalized 0-1000). Our adapter parses those, crops `<img>` regions from the page raster, converts the HTML body to Markdown, and returns the same `OcrResponse` shape as dots.*.

Footnote: the default `qwen3-vl:8b` tag is the **thinking** variant and will return empty `content` (everything goes to `reasoning` and runs out of `max_tokens`). Use the **`:8b-instruct`** tag — the profile already does.

## Mistral OCR backend (hosted)

No setup beyond `MISTRAL_API_KEY`. PDF batch mode is supported automatically — files larger than `maxSegmentMb` (default 25 MB) are split and the responses recombined. Caps around 1000 pages per document.

## Caveats

- Output tuned for Obsidian; valid CommonMark but some links only render there.
- Caching is hand-rolled YAML with no TTL or invalidation. Delete `.cache/` to force a fresh run.
- The LaTeX stripper uses KaTeX as an oracle (render to HTML, walk the HAST). Fine for footnotes, scripts, and symbols; a math-heavy textbook would likely expose gaps.
- LLM-based TOC detection is best-effort; Zod-validated but no retry on malformed responses.
- No automated tests; verification has been running it on real books and eyeballing the output. The `golden_samples/` directory is a manual ground-truth reference for spot checks.
- Mistral OCR caps around 1000 pages per document; provider tends to invent uncommon foreign-language words, so prefer dots.* for non-English content.
- dots.* image cropping boxes per detected `Picture`, which can split adjacent illustrations into separate (or partial) crops; mistral and qwen3-vl produce wider, more inclusive image bounds.

MIT.
