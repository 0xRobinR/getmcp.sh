import { z } from 'zod';
import { type AnyTool, CATEGORIES, defineTool, enabledCategories } from '../registry.js';
import { version } from '../lib/paths.js';
import { encodeDecode, hash } from './dev.js';
import { TEXT_TOOLS } from './text.js';
import { FORMAT_TOOLS } from './dev-format.js';
import { WEB_TOOLS } from './dev-web.js';
import { MISC_TOOLS } from './dev-misc.js';
import { DATA_TOOLS } from './data.js';
import { SECURITY_TOOLS } from './security.js';
import { UTILITY_TOOLS } from './utilities.js';
import { IMAGE_BASIC_TOOLS } from './image-basic.js';
import { IMAGE_EDIT_TOOLS } from './image-edit.js';
import { CHART_TOOLS } from './charts.js';
import { PDF_PAGE_TOOLS } from './pdf-pages.js';
import { PDF_CORE_TOOLS } from './pdf-core.js';
import { PDF_EDIT_TOOLS } from './pdf-edit.js';
import { PDF_COMPRESS_TOOLS } from './pdf-compress.js';
import { PDF_CONVERT_TOOLS } from './pdf-convert.js';
import { PDF_ANNOTATE_TOOLS } from './pdf-annotate.js';
import { PDF_LATEX_TOOLS } from './pdf-latex.js';
import { BUSINESS_TOOLS } from './business.js';
import { SOCIAL_TOOLS } from './social.js';
import { MEDIA_VIDEO_TOOLS } from './media-video.js';
import { MEDIA_AUDIO_TOOLS } from './media-audio.js';
import { MEDIA_GIF_TOOLS } from './media-gif.js';
import { MEDIA_DOWNLOAD_TOOLS } from './media-download.js';
import { MEDIA_STEM_TOOLS } from './media-stems.js';
import { SUBTITLE_TOOLS } from './subtitles.js';
import { OCR_TOOLS } from './ocr.js';
import { WORD_TOOLS } from './office-word.js';
import { EXCEL_TOOLS } from './office-excel.js';
import { FILE_TOOLS } from './files.js';
import { DESIGN_TOOLS } from './design.js';

const DOMAIN_TOOLS: AnyTool[] = [...TEXT_TOOLS, encodeDecode, hash, ...FORMAT_TOOLS, ...WEB_TOOLS, ...MISC_TOOLS, ...DATA_TOOLS, ...SECURITY_TOOLS, ...UTILITY_TOOLS, ...IMAGE_BASIC_TOOLS, ...IMAGE_EDIT_TOOLS, ...OCR_TOOLS, ...DESIGN_TOOLS, ...CHART_TOOLS, ...PDF_PAGE_TOOLS, ...PDF_CORE_TOOLS, ...PDF_EDIT_TOOLS, ...PDF_COMPRESS_TOOLS, ...PDF_CONVERT_TOOLS, ...PDF_ANNOTATE_TOOLS, ...PDF_LATEX_TOOLS, ...BUSINESS_TOOLS, ...SOCIAL_TOOLS, ...MEDIA_VIDEO_TOOLS, ...MEDIA_AUDIO_TOOLS, ...MEDIA_GIF_TOOLS, ...MEDIA_STEM_TOOLS, ...SUBTITLE_TOOLS, ...MEDIA_DOWNLOAD_TOOLS, ...FILE_TOOLS, ...WORD_TOOLS, ...EXCEL_TOOLS] as unknown as AnyTool[];

export const getmcpPing = defineTool({
  name: 'getmcp_ping',
  title: 'Check that getmcp is working',
  category: 'meta',
  description: 'Check that the getmcp MCP server is running. Returns the version and how many tools are available.',
  input: {},
  example: {},
  run() {
    const enabled = enabledCategories();
    const count = allTools().filter((t) => enabled.has(t.category)).length;
    return {
      text: `getmcp ${version()} is running with ${count} tools enabled.`,
      data: { ok: true, version: version(), tools: count, categories: [...enabled] },
    };
  },
});

export const getmcpSearch = defineTool({
  name: 'getmcp_search',
  title: 'Find a getmcp tool',
  category: 'meta',
  description:
    'Search getmcp tools by keyword or category, including tools not loaded in this session. Use it to find the right tool for a task.',
  input: {
    query: z.string().default('').describe('Keywords, e.g. "compress pdf" or "base64". Empty lists everything.'),
    category: z.enum(CATEGORIES).optional().describe('Only tools in this category.'),
  },
  example: { query: 'hash' },
  run({ query, category }) {
    const enabled = enabledCategories();
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
    const hits = allTools()
      .filter((t) => !category || t.category === category)
      .map((t) => {
        const hay = `${t.name} ${t.title} ${t.category} ${t.description}`.toLowerCase();
        const score = terms.reduce((s, term) => s + (hay.includes(term) ? (t.name.includes(term) ? 3 : 1) : 0), 0);
        return { t, score };
      })
      .filter(({ score }) => terms.length === 0 || score > 0)
      .sort((a, b) => b.score - a.score || a.t.name.localeCompare(b.t.name));
    if (hits.length === 0) return { text: `No getmcp tool matches "${query}".`, data: { results: [] } };
    const results = hits.map(({ t }) => ({
      name: t.name,
      category: t.category,
      description: t.description,
      loaded: enabled.has(t.category),
      example: t.example,
    }));
    const lines = results.map(
      (r) =>
        `- ${r.name} [${r.category}]${r.loaded ? '' : ' (not loaded: add its category to GETMCP_CATEGORIES)'}: ${r.description}`,
    );
    return { text: lines.join('\n'), data: { results } };
  },
});

export function allTools(): AnyTool[] {
  return [getmcpPing as unknown as AnyTool, getmcpSearch as unknown as AnyTool, ...DOMAIN_TOOLS];
}

export function enabledTools(env: NodeJS.ProcessEnv = process.env): AnyTool[] {
  const enabled = enabledCategories(env);
  return allTools().filter((t) => enabled.has(t.category));
}

export function findTool(name: string): AnyTool | undefined {
  return allTools().find((t) => t.name === name);
}
