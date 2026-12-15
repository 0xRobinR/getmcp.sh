# getmcp tool map

All **104 MCP tools** in getmcp (`v1.0.1`), grouped by category. Run `getmcp list` or call `getmcp_search` to inspect schemas and examples.

## Meta (2)
- `getmcp_ping` — check that the MCP server is running, version, and enabled tool count
- `getmcp_search` — search all tools by keyword or category (including categories not loaded via `GETMCP_CATEGORIES`)

## Text (10)
| Tool | Capabilities |
|---|---|
| `text_case` | lower, upper, title, sentence, camel, pascal, snake, kebab, constant, dot, path, slug |
| `text_lines` | sort, reverse, shuffle, dedupe, remove_empty, number, trim |
| `text_clean` | strip_html, extra_spaces, smart_quotes, trim, whitespace_visualize |
| `text_stats` | word/character/sentence/paragraph/line counts, reading time, top words, repeated phrases |
| `text_extract` | URLs, emails, phones, hashtags, mentions, numbers, IPs, Markdown links |
| `text_diff` | line/word text and Markdown diff |
| `text_find_replace` | plain or regex find and replace |
| `text_unicode_style` | bold, italic, cursive, bubble, small_caps, upside_down, strike, to_plain |
| `markdown_convert` | Markdown ⇄ HTML, table of contents, format |
| `lorem_ipsum` | placeholder paragraphs, sentences, and words |

## Developer (21)
| Tool | Capabilities |
|---|---|
| `encode_decode` | Base64, Base32, URL, HTML entities, hex, binary, octal, ASCII, Unicode, ROT13, Morse, JSON escape |
| `hash` | MD5, SHA-1/256/512, SHA-3, HMAC; text or file checksums |
| `format_code` | Prettier (JSON, YAML, XML, HTML, CSS, JS/TS, etc.), SQL formatting, JS/CSS/HTML minification |
| `convert_data_format` | JSON, YAML, XML, CSV, TSV, NDJSON |
| `json_tool` | validate with line numbers, sort keys, flatten/unflatten, JSONPath query, JSON → TypeScript, JSON Schema, diff |
| `regex_tool` | test, extract, split, escape, replace (timeout-protected), common pattern library |
| `url_tool` | parse, clean, strip UTM, build query, build UTM, GitHub URL parse |
| `http_snippet` | convert curl → fetch, axios, Python, HTTPie |
| `http_request` | send an HTTP request |
| `jwt` | decode, verify, sign |
| `timestamp_convert` | Unix timestamps, ISO-8601, human-readable dates |
| `cron_explain` | plain-English explanation and next scheduled runs |
| `generate_id` | UUID v4/v7, ULID, nanoid, ObjectId, random strings |
| `network_calc` | subnets, CIDR split, range → CIDR, IPv6, IP conversion |
| `http_reference` | HTTP status codes, headers, MIME types |
| `chmod_calc` | symbolic ⇄ octal file permissions |
| `semver_tool` | parse, compare, bump, and test semver ranges |
| `git_helper` | command finder, `.gitignore` templates, commit messages, branch names |
| `sql_generate` | `CREATE TABLE`, `INSERT` statements, and `IN` clauses from CSV or JSON |
| `mock_data` | realistic fake data (JSON, CSV, SQL) in 10 locales |
| `code_to_image` | syntax-highlighted code as PNG or SVG (200+ languages, 60+ themes, window frames, line numbers, highlighted lines) |

## Data (3)
- `csv_tool` — analyze, clean, dedupe, fill/drop missing values, split/merge columns, sort, filter, validate, change delimiter
- `statistics` — mean, median, standard deviation, percentiles, quartiles, outliers, z-scores
- `csv_chart` — bar, horizontal, stacked, line, area, scatter, and part-of-whole charts as PNG or SVG (colour-blind-safe palette)

## Security (6)
- `password_generate` — passwords, passphrases (EFF wordlist), PINs, hex/Base64 tokens, strength estimates
- `encrypt` / `decrypt` — AES-256-GCM with scrypt passphrase derivation (`GetMCP1` format), text or files
- `totp` — 2FA code generation and secrets
- `keypair_generate` — SSH, RSA, EC, Ed25519 key pairs (private keys written mode `600`)
- `text_redact` — emails, phones, cards, SSNs, IPs, API keys, and tokens

## Utilities (9)
- `unit_convert` — length, weight, temperature, volume, cooking, area, speed, energy, data sizes
- `calculate` — exact math, unit math, fractions, primes, GCD/LCM, matrices, statistics
- `finance_calc` — compound/simple interest, loans/EMI, mortgages, SIP, CAGR, inflation, rule of 72, VAT, discounts, tips, split bills, savings goals, ROI, fuel and electricity costs
- `date_calc` — differences, add durations, working days, ISO weeks, time zones, relative time, age
- `qr_code` — URL, Wi-Fi, vCard, email, SMS, geo (PNG, SVG, or terminal)
- `barcode` — Code 128, EAN, UPC, ITF-14, ISBN, Data Matrix, PDF417, Aztec
- `random` — numbers, picks, shuffles, teams, dice, coins, colours
- `number_words` — words, cheque wording, Indian lakh/crore grouping, ordinals, Roman numerals, base conversion
- `health_calc` — BMI, calories, running pace, heart-rate zones, water intake

## Design (6)
- `color` — convert, palettes and 50–950 shade scales, WCAG contrast with passing suggestions, colour-blindness simulation, OKLCH mixing
- `css_generate` — gradients, mesh gradients, box/text shadows, glassmorphism, neumorphism, brutalism, buttons, blobs, noise, patterns, `clamp()`
- `typography` — type scales (including fluid), px ⇄ rem/pt, readability, font pairings, TTF/OTF/WOFF font file inspection
- `svg_tool` — optimize, inspect for scripts, render to PNG, data URI, React/JSX component
- `layout_calc` — grids, spacing scales, aspect ratios, golden ratio, viewport units, breakpoints
- `texture_generate` — noise, paper, patterns (including topography), mesh gradients as PNG or SVG

## Image (14)
| Tool | Capabilities |
|---|---|
| `image_convert` | PNG, JPEG, WebP, AVIF, GIF, TIFF, HEIF, BMP, ICO (reads SVG); single or batch/glob |
| `image_resize` | resize by pixels or percentage, fit modes; single or batch |
| `image_crop` | box, aspect ratio, circle crop, trim; single or batch |
| `image_rotate` | rotate, flip, flop; single or batch |
| `image_compress` | quality or target size in KB; single or batch |
| `image_metadata` | read EXIF/GPS, strip losslessly |
| `image_info` | dimensions, palette, Base64 data URI, ASCII art |
| `image_scan` | decode QR codes and barcodes |
| `image_filter` | 25 chainable effects (grayscale, sepia, invert, duotone, posterize, threshold, emboss, edges, sketch, pixelate, blur, sharpen, gamma, hue, tint, solarize, vignette, grain, warm, cool, vintage…) |
| `image_compose` | grid, split, stitch, contact sheet, border, rounded corners, watermark, caption, meme, sprite sheet, compare |
| `image_mockup` | browser, macOS, Windows, phone, and laptop frames |
| `image_background` | remove/replace solid, white, green-screen, or busy backgrounds (optional local AI model); extract signature |
| `image_icons` | favicon set, iOS/Android app icons, text icons, placeholders |
| `ocr` | extract text, words with bounding boxes, and searchable PDFs (optional local Tesseract engine) |

## PDF (13)
- `pdf_pages` — merge, split, extract, delete, delete blank pages, reorder, reverse, duplicate, interleave scans, odd/even, rotate, crop, resize (A4/Letter/etc.), margins, n-up, booklet, insert blank pages
- `pdf_inspect` — pages, dimensions, metadata, fonts, images, links, attachments, form fields, JavaScript, encryption, scanned pages, size breakdown, word count; strip or set metadata
- `pdf_security` — AES-256 protect, restrict printing/copying, unlock, change password, check (other PDF tools preserve protection automatically)
- `pdf_forms` — list, fill (with Unicode support and near-miss field suggestions), flatten
- `pdf_stamp` — text or image watermarks, page numbers, headers/footers, dates, Bates numbers, free text
- `pdf_sign` — place a signature image or typed name with date (visual, not certificate-based)
- `pdf_redact` — permanently redact terms, regex, built-in types, or regions and verify zero extractable matches
- `pdf_compress` — lossless or photo recompression without rasterizing text/vectors
- `pdf_to` — text, Markdown, HTML, page images (PNG/JPG/WebP), embedded images at original quality
- `pdf_from` — images, text, Markdown, HTML/URLs (via installed Chrome/Edge), Office files (via installed LibreOffice)
- `pdf_compare` — text diff and highlighted visual diff per page
- `pdf_annotate` — highlight, underline, strikeout, squiggly, sticky notes, text boxes, shapes, lines/arrows, ink; list, remove, flatten
- `latex_compile` — compile LaTeX to PDF using installed TeX (no shell escape, line-numbered error parsing)

## Media (10)
- `media_inspect` — codec, resolution, frame rate, rotation, HDR, tags, chapters, GPS, LUFS loudness
- `video_edit` — trim, crop, resize/fit (padding or blur), rotate, flip, speed, reverse, fps, mute, volume, mix music, logo/text overlays, burn in subtitles, strip metadata, compress (quality or target MB), convert (MP4/MOV/MKV/WebM), join clips
- `video_extract` — frames at times/intervals, best thumbnail, contact sheet, audio track, GIF/animated WebP
- `audio_edit` — trim, fades, volume, loudness normalization, tempo, pitch, reverse, silence removal, noise reduction, high-pass, mono, resample, tags/cover art, convert (MP3/M4A/WAV/FLAC/Ogg/Opus/AIFF), join with crossfades
- `audio_visualize` — waveform PNG/SVG, spectrogram
- `audio_generate` — tones/notes, white/pink/brown noise, sweeps, binaural beats, DTMF, click tracks
- `audio_separate` — local HT-Demucs ONNX stem separation: 2-stem (vocals + instrumental) and 4-stem (vocals, drums, bass, other) to WAV/FLAC/MP3/M4A/Ogg/Opus (optional local stems engine)
- `gif_tool` — create from images, resize, speed, reverse, boomerang, optimize, GIF ⇄ WebP, GIF → MP4
- `media_download` — download public online video/audio as MP4/MP3/M4A (optional local yt-dlp engine)
- `subtitles` — local Whisper speech-to-text (`.srt`, `.vtt`, transcript, JSON), translate to English, burn in (optional local speech engine)

## Files (4)
- `archive` — create, list, extract, and test `.zip`, `.tar`, `.tar.gz`, and `.gz` with path-safety, CRC, and zip-bomb guards
- `file_inspect` — content-based type detection, disguised extensions/executables, encoding, line endings, entropy, hex dump, folder summary
- `file_compare` — file diff (text or first differing byte), folder comparison, duplicate file finder
- `batch_rename` — templates (numbers, dates, EXIF dates), find/replace, case, extensions; preview, two-phase safe apply, undo

## Office (2)
- `word_document` — read `.docx` as Markdown/HTML/text, create `.docx` from Markdown, fill `{{placeholders}}` preserving formatting, mail merge from CSV/Excel/JSON, document info
- `excel` — inspect sheets, export CSV/JSON, create formatted `.xlsx` workbooks with live `SUBTOTAL` totals and formula guards, merge workbooks/CSVs, split by column into sheets or files

## Business (2)
- `business_document` — invoice, hourly invoice, receipt, quote, proforma, credit note, bill, purchase order, packing slip, expense report as PDF (multi-currency, GST/named taxes, UPI/payment QR codes, logos, signatures)
- `business_calc` — pricing (cost/price/margin/markup), break-even, revenue, tiered commission, salary periods, ad metrics (ROAS/CTR/CPM/CPC/conversion rate), freelance rate, LTV

## Social (2)
- `social_text` — weighted platform character counts (X, Bluesky, LinkedIn, Instagram, etc.), thread splitter, hashtags, caption formatting, SMS segments
- `social_image` — sized graphics for Instagram, TikTok, X, LinkedIn, Facebook, YouTube, Pinterest, Open Graph, and profile pictures with headline auto-fit and safe zones
