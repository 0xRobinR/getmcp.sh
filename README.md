# getmcp.sh

Local MCP tools for AI agents. Free, open source (MIT), and private: every tool runs on your
machine and files are never uploaded. [getmcp.sh](https://getmcp.sh)

## Set up in one line

Tell your agent (Claude Code, Codex, Cursor, Windsurf, VS Code, Claude Desktop, Gemini CLI,
OpenClaw, or any agent that can run shell commands):

```
Set up getmcp for me: follow https://getmcp.sh/AGENTS.txt
```

The agent explains what it will do, installs getmcp into `~/.getmcp`, runs a health check, adds getmcp
to its own MCP config (with a backup), and confirms by calling `getmcp_ping`.

Prefer a terminal? On macOS or Linux:

```bash
curl -fsSL https://getmcp.sh/install | sh -s -- --agent claude-code
```

On Windows (PowerShell):

```powershell
$env:GETMCP_AGENT = 'claude-code'; irm https://getmcp.sh/install.ps1 | iex
```

Agent ids: `claude-code`, `codex`, `cursor`, `windsurf`, `vscode`, `claude-desktop`,
`gemini-cli`, `openclaw` (several at once: `--agent cursor,claude-desktop`). For any other MCP
client, run `~/.getmcp/bin/getmcp setup --print` and paste the snippet into its config.

Needs git and a Node.js LTS release with current security fixes: 22.24+, 24.24+ or 26.15+.

## Tools (v1.0.1): 104 tools

Ask your agent in plain words ("make a QR code for my Wi-Fi", "what's the EMI on this loan",
"resize these photos to 1200px and strip their GPS data", "chart this CSV", "merge these PDFs
and add page numbers", "make a GST invoice for this client", "make a YouTube thumbnail", "cut 0:30 to 2:15 out of
this video and make it 720p", "zip this folder without node_modules"). It picks the tool. `getmcp_search` helps it find one.

**Text:** `text_case` (camel, snake, kebab, title, slug, and more), `text_lines` (sort, dedupe,
shuffle, number), `text_clean` (strip HTML, fix spaces, smart or straight quotes, zero-width
characters), `text_stats` (words, reading time, top words), `text_extract` (URLs, emails,
phones, hashtags, IPs), `text_diff`, `text_find_replace` (with regex), `text_unicode_style`
(𝐛𝐨𝐥𝐝, 𝘪𝘵𝘢𝘭𝘪𝘤, ⓑⓤⓑⓑⓛⓔ, ˙uʍop ǝpısdn), `markdown_convert` (Markdown ⇄ HTML, table of contents),
`lorem_ipsum`

**Developer:** `encode_decode` (Base64, URL, hex, binary, HTML entities, Morse, and more),
`hash` (MD5, SHA-1/2/3, HMAC, file checksums), `format_code` (Prettier for most languages,
SQL formatting, minify JS/CSS/HTML), `convert_data_format` (JSON, YAML, XML, CSV, TSV,
NDJSON), `json_tool` (validate with line numbers, query with JSONPath, flatten, diff,
JSON → TypeScript, JSON Schema), `regex_tool` (test, replace, split, pattern library),
`url_tool`, `http_snippet` (curl → fetch, axios, Python, HTTPie), `http_request`, `jwt`
(decode, verify, sign), `timestamp_convert`, `cron_explain` (plain English plus next runs),
`generate_id` (UUID v4/v7, ULID, nanoid, ObjectId), `network_calc` (subnets, CIDR ranges,
IPv6), `http_reference` (status codes, headers, MIME types), `chmod_calc`, `semver_tool`,
`git_helper` (command finder, .gitignore templates, commit messages, branch names),
`sql_generate` (INSERT statements from CSV or JSON), `mock_data` (realistic fake data in 10
locales), `code_to_image` (highlighted code as a PNG or SVG, 60+ editor themes, window frames)

**Data:** `csv_tool` (analyse, clean, dedupe, fill or drop missing values, split or merge
columns, filter, sort, validate), `statistics` (mean, median, standard deviation, percentiles,
outliers, z-scores), `csv_chart` (bar, horizontal, stacked, line, area, scatter and
part-of-whole charts as PNG or SVG, colour-blind-safe)

**Security:** `password_generate` (passwords, passphrases, PINs, hex and Base64 tokens,
with strength estimates), `encrypt` / `decrypt` (AES-256-GCM with a passphrase, for text or files), `totp`
(2FA codes and secrets), `keypair_generate` (SSH, RSA, EC, Ed25519), `text_redact` (emails,
phones, cards, SSNs, IPs, API keys and tokens)

**Utilities:** `unit_convert` (length, weight, temperature, volume, cooking, data sizes,
speed, energy, and more), `calculate` (exact math, unit math, matrices, statistics),
`finance_calc` (loans and EMI, compound interest, SIP, CAGR, inflation, VAT, discounts, tips,
bill splitting, savings goals, fuel and electricity costs), `date_calc` (differences, working
days, adding durations, ISO weeks, time zones, age), `qr_code` (URL, Wi-Fi, vCard, email, SMS,
geo; PNG, SVG or terminal), `barcode` (Code 128, EAN, UPC, ITF-14, ISBN, Data Matrix,
PDF417, Aztec), `random` (numbers, picks, shuffles, teams, dice, coins), `number_words` (cheque
wording, lakh/crore, ordinals, Roman numerals, any base), `health_calc` (BMI, calories, running
pace, heart-rate zones, water)

**Images:** `image_convert` (PNG, JPEG, WebP, AVIF, GIF, TIFF, HEIC, BMP, ICO; batches and
globs), `image_resize`, `image_crop` (box, aspect ratio, circle, trim), `image_rotate`,
`image_compress` (quality or a target size in KB), `image_metadata` (read EXIF and GPS, strip it
losslessly), `image_info` (size, palette, Base64, ASCII art), `image_scan` (read QR codes and
barcodes from an image), `image_filter` (25 filters you can chain: sepia, duotone, sketch,
pixelate, vignette, vintage…), `image_compose` (grid, contact sheet, stitch, compare, sprite
sheet, split, border, rounded corners, watermark, caption, meme), `image_mockup` (browser,
macOS, Windows, phone and laptop frames on a gradient), `image_background` (remove or replace
backgrounds: plain ones instantly, busy photos with an optional local AI model; extract a signature), `image_icons` (favicon set, iOS and Android app
icons, text icons, placeholders), `ocr` (text from photos, screenshots and scans; make a scanned
PDF searchable with an invisible text layer, so it can be searched, copied and redacted; words
with positions for receipts; English, Hindi, Marathi, Tamil and other Tesseract languages, on
this computer, with an optional one-time download of about 45 MB plus a few MB per language)

**PDF:** `pdf_pages` (merge, split, extract, delete, delete blank pages, reorder, reverse,
duplicate, interleave scans, rotate, crop, resize to A4/Letter, margins, n-up, booklet, insert
blank pages), `pdf_inspect` (pages, fonts, images, links, attachments, form fields, JavaScript,
encryption, scanned pages, what makes it big; strip or set metadata), `pdf_security` (AES-256
password, restrict printing/copying, unlock, change password; other PDF tools keep a protected input's
protection on their output, and open restriction-only files without a password), `pdf_forms` (list, fill, flatten),
`pdf_stamp` (text or image watermark, page numbers, headers, footers, Bates numbers, text),
`pdf_sign` (place a signature image or typed name, with date; visual, not certificate-based),
`pdf_redact` (black out words, patterns or areas for real, then verify nothing can be extracted),
`pdf_compress` (lossless or photo recompression; never rasterizes text), `pdf_to` (text,
Markdown, HTML, page images, embedded images at original quality), `pdf_from` (images,
Markdown/text, HTML or web pages via Chrome/Edge, Office files via LibreOffice), `pdf_compare`
(text changes and highlighted visual differences per page), `pdf_annotate` (highlight, underline
or strike out text, sticky notes, text boxes, rectangles, ellipses, arrows and freehand ink as real
comments; list, remove or flatten them), `latex_compile` (LaTeX to PDF with the TeX installed on
the computer, errors with line numbers; no shell escape, reads only the document's folder).

**Design:** `color` (convert, palettes and shade scales, WCAG contrast with passing
suggestions, colour-blindness simulation, mixing), `css_generate` (gradients, mesh gradients,
shadows, glassmorphism, neumorphism, buttons, blobs, patterns, clamp()), `typography` (type
scales, px ⇄ rem, fluid sizes, font pairings, font file info), `svg_tool` (optimise, inspect
for scripts, render to PNG, data URI, React component), `layout_calc` (grids, spacing scales,
aspect ratios, golden ratio, viewport units, breakpoints), `texture_generate` (noise, paper,
patterns, topography, mesh gradients as PNG or SVG)

**Business:** `business_document` (invoice, hourly invoice, receipt, quote, proforma, credit
note, bill, purchase order, packing slip and expense report as a PDF from structured data; any
currency and locale, multiple tax rates or named taxes such as CGST + SGST, tax-inclusive
prices, discounts, shipping, partial payments, amount in words, logo, signature, UPI or
payment-link QR code, multi-page tables), `business_calc` (pricing from any two of cost, price,
margin and markup; break-even, commission tiers, salary periods, ad metrics, ROAS, freelance
rate, customer lifetime value, revenue)

**Social:** `social_text` (character counts per platform with X's weighted counting, threads,
hashtags, caption tidying, SMS segments), `social_image` (Instagram, TikTok, X, LinkedIn,
Facebook, YouTube, Pinterest, Open Graph and profile-picture sizes; headline auto-fit, photo,
logo, gradient and split layouts, platform safe zones)

**Video and audio:** `media_inspect` (codec, resolution, frame rate, rotation, HDR, tags,
chapters, GPS location, loudness in LUFS), `video_edit` (trim, crop to 9:16 or any box, resize or
fit with padding or a blurred background, rotate, flip, speed, reverse, frame rate, mute, volume,
add or mix music, logo and text overlays, burn in subtitles, strip metadata, compress by quality
or to a target size such as 25 MB, convert to MP4/MOV/MKV/WebM, join clips), `video_extract`
(frames at times or intervals, best thumbnail, contact sheet, audio track, GIF or animated WebP
with an optimised palette), `audio_edit` (trim, fades, volume, loudness normalisation for podcasts
or streaming, tempo, pitch, reverse, remove silence, reduce noise, high-pass, mono, resample,
tags and cover art, convert between MP3/M4A/WAV/FLAC/Ogg/Opus/AIFF, join with crossfades),
`audio_visualize` (waveform PNG/SVG, spectrogram), `audio_generate` (tones and notes, white/pink/
brown noise, sweeps, binaural beats, DTMF, click tracks), `audio_separate` (local stem separation
with HT-Demucs ONNX: 2-stem vocals/instrumental for acapella or karaoke, or 4-stem vocals, drums,
bass and other; WAV/FLAC/MP3/M4A/Ogg/Opus), `gif_tool` (make GIFs from images,
resize, speed, reverse, boomerang, optimise, GIF ⇄ WebP, GIF → MP4), `media_download` (save a
YouTube or other online video as MP4 up to a chosen height, or its audio as MP3/M4A with title,
channel and cover art; a section with start/end; playlists; `op: info` shows length, qualities and
licence), `subtitles` (subtitles from speech, made on this computer with OpenAI Whisper: .srt,
.vtt, a plain transcript or JSON with timestamps; English subtitles translated from other
languages; burned into a copy of the video, including Indian scripts, or burn in an .srt you
corrected). Uses the ffmpeg that npm installs with getmcp (or `GETMCP_FFMPEG`); WAV generation and GIF
tools work without it. `media_download` uses yt-dlp: one on PATH, `GETMCP_YTDLP`, or getmcp's own copy,
installed only when the user agrees (`install_engine: true` or `getmcp engine install yt-dlp`,
verified against the release's SHA-256 list; `getmcp engine update yt-dlp` when a site changes).
Public media only (no sign-ins, no DRM); download only what you have the rights to.
`subtitles` needs a speech engine (transformers.js with ONNX Runtime, about 100 MB) and a Whisper
model: balanced (Whisper small, 252 MB) by default, or best (large-v3-turbo, 1.1 GB), which is
more accurate and is used for Marathi. Both are installed only when the user agrees
(`install_engine: true` or `getmcp engine install subtitles [--model best]`) and checked against
pinned SHA-256 hashes. Spelling in Indian languages is mostly phonetic: check names before
publishing. `audio_separate` needs ONNX Runtime (about 50 MB kept) and an HT-Demucs ONNX model
(`htdemucs`, 166 MB, handles both 2-stem and 4-stem; or `vocals_best`, 166 MB fine-tuned vocal
specialist), installed only when the user agrees (`install_engine: true` or
`getmcp engine install stems [--model vocals_best]`) and verified against pinned SHA-256 hashes.

**Files:** `archive` (create, list, extract and test .zip, .tar, .tar.gz and .gz; skips junk and
excluded patterns; safe extraction that never escapes the folder, creates no links, checks
CRCs and refuses zip bombs), `file_inspect` (real type from the content, disguised extensions
and executables, encoding, line endings, entropy, hex dump; folder size by type, largest files
and folders, empty files), `file_compare` (two files with a text diff or first differing byte,
two folders, duplicate files with wasted space; never deletes), `batch_rename` (templates with
numbers, dates and photo capture dates, find and replace, case, extensions; preview first, safe
apply and undo)

**Office:** `word_document` (read .docx as Markdown, HTML or text with images; create a .docx from
Markdown with tables, lists, images, header and page numbers; fill `{{placeholders}}` in a
template keeping its formatting, or mail-merge one document per row of a CSV, Excel or JSON file,
e.g. certificates and offer letters; info with word count, headings, tracked changes, comments
and placeholders), `excel` (sheets as CSV or JSON; formatted .xlsx from data with a frozen bold
header, filters, real numbers and dates, ₹ with Indian grouping and other number formats, live
totals; merge workbooks or CSVs as sheets or stacked with a source column; split by a column into
sheets or files). Text that starts with `=` is never turned into a formula unless asked.

Run `getmcp list` to see all tools with their descriptions. See [TOOL-MAP.md](TOOL-MAP.md).

## The `getmcp` command

```
getmcp serve                         Start the MCP server on stdio (what agents run)
getmcp setup --agent <id>[,<id>]     Register getmcp with one or more agents
getmcp setup --detect                Show which agents are installed and getmcp's status in each
getmcp setup --print                 Print the server command and config snippets
getmcp uninstall --agent <id>|--all  Remove getmcp from agent configs
getmcp uninstall --all --purge       ...and delete ~/.getmcp
getmcp update [--check]              Move to the newest release, rebuild, run doctor
getmcp doctor                        Health check, including a real MCP round trip
getmcp list                          List tools
getmcp run <tool> --args '<json>'    Run a tool without MCP (add --json for machine output)
```

`setup` and `uninstall` accept `--dry-run`. Set `GETMCP_CATEGORIES=text,dev` to load only
some categories (meta tools are always loaded).

### Where setup writes

| Agent | Config |
|---|---|
| Claude Code | `claude mcp add --scope user getmcp …` when the `claude` CLI is available, otherwise `mcpServers.getmcp` in `~/.claude.json` |
| Codex CLI | `[mcp_servers.getmcp]` in `~/.codex/config.toml` (or `$CODEX_HOME/config.toml`) |
| Cursor | `mcpServers.getmcp` in `~/.cursor/mcp.json` |
| Windsurf | `mcpServers.getmcp` in `~/.codeium/windsurf/mcp_config.json` |
| VS Code | `servers.getmcp` (`type: stdio`) in the user `mcp.json`: `~/Library/Application Support/Code/User/` (macOS), `%APPDATA%\Code\User\` (Windows), `~/.config/Code/User/` (Linux) |
| Claude Desktop | `mcpServers.getmcp` in `claude_desktop_config.json` in `~/Library/Application Support/Claude/` (macOS), `%APPDATA%\Claude\` (Windows), `~/.config/Claude/` (Linux); quit and reopen the app |
| Gemini CLI | `mcpServers.getmcp` in `~/.gemini/settings.json` |
| OpenClaw | `openclaw mcp set getmcp …` when the `openclaw` CLI is available, otherwise `mcp.servers.getmcp` in `~/.openclaw/openclaw.json` (or `$OPENCLAW_CONFIG_PATH`); a JSON5 file is never rewritten |

Every change is backed up first as `<file>.getmcp-backup-<timestamp>`. JSON configs are edited
in place: comments, formatting and other servers are kept, and uninstall restores the file. The registered command
uses absolute paths to `node` and getmcp, so it works from GUI apps that don't share your
shell's `PATH`. If you move or upgrade Node, run `getmcp doctor`; it tells you to re-run setup.

## Develop

```bash
npm ci
npm test        # builds, then runs unit tests and real MCP round-trip tests
node dist/cli.js doctor
```

Installer settings for testing: `GETMCP_HOME` (install root, default `~/.getmcp`), `GETMCP_REPO`
(git URL or local path), `GETMCP_REF` (tag or branch; default is the newest `v*` tag, else
`main`), `GETMCP_AGENT` (same as `--agent`).

Releases: pushing a `v*` tag (matching `package.json`, on `main`) runs
`.github/workflows/release.yml`, which tests, publishes `getmcp` to npm with provenance and
creates the GitHub release. Authenticate with npm Trusted Publishing (no secret; add the
publisher on npmjs.com once the package exists) or an `NPM_TOKEN` secret. Actions are pinned to
commits and kept current by Dependabot.

Supported Node.js versions follow `engines` in `package.json`: each LTS line from its latest
security release. When Node ships a security release, raise the three minimums there and in
`install.sh`/`install.ps1` together (a test fails if they differ).

## Licence

MIT. See [LICENSE](LICENSE). Third-party data is listed in [NOTICE](NOTICE).
