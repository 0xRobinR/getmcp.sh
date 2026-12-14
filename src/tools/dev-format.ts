import { type ParseError, parseTree, printParseErrorCode } from 'jsonc-parser';
import { z } from 'zod';
import { defineTool } from '../registry.js';
import { deliver, outputFile, readTextInput, textInput } from '../lib/io.js';

// ---------------------------------------------------------------- shared parsing

/** Parse JSON; on failure, report the first problem with its line and column. */
export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (err) {
    const errors: ParseError[] = [];
    parseTree(text, errors, { allowTrailingComma: false, disallowComments: true });
    const first = errors[0];
    if (!first) throw new Error(`Invalid JSON: ${(err as Error).message}`);
    const before = text.slice(0, first.offset);
    const line = before.split('\n').length;
    const col = first.offset - before.lastIndexOf('\n');
    const near = JSON.stringify(text.slice(Math.max(0, first.offset - 15), first.offset + 15));
    throw new Error(`Invalid JSON at line ${line}, column ${col}: ${printParseErrorCode(first.error).replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase()} near ${near}`);
  }
}

// ---------------------------------------------------------------- format_code

const LANGS = ['json', 'yaml', 'xml', 'sql', 'html', 'css', 'scss', 'less', 'javascript', 'typescript', 'jsx', 'graphql', 'markdown'] as const;
type Lang = (typeof LANGS)[number];

const PRETTIER_PARSER: Partial<Record<Lang, string>> = {
  json: 'json',
  yaml: 'yaml',
  html: 'html',
  css: 'css',
  scss: 'scss',
  less: 'less',
  javascript: 'babel',
  jsx: 'babel',
  typescript: 'typescript',
  graphql: 'graphql',
  markdown: 'markdown',
};

const SQL_DIALECTS = ['sql', 'postgresql', 'mysql', 'mariadb', 'sqlite', 'transactsql', 'bigquery', 'snowflake', 'redshift', 'plsql'] as const;

async function minify(code: string, lang: Lang): Promise<string> {
  switch (lang) {
    case 'json':
      return JSON.stringify(parseJson(code));
    case 'css': {
      const { minify: cssMin } = await import('csso');
      return cssMin(code).css;
    }
    case 'javascript':
    case 'jsx': {
      const { minify: jsMin } = await import('terser');
      const out = await jsMin(code, { compress: true, mangle: true, module: /\b(import|export)\b/.test(code) });
      return out.code ?? '';
    }
    case 'html': {
      const { minify: htmlMin } = await import('html-minifier-terser');
      return htmlMin(code, {
        collapseWhitespace: true,
        removeComments: true,
        minifyCSS: true,
        minifyJS: true,
        removeRedundantAttributes: true,
        useShortDoctype: true,
        collapseBooleanAttributes: true,
      });
    }
    case 'xml':
      return code.replace(/<!--[\s\S]*?-->/g, '').replace(/>\s+</g, '><').trim();
    case 'sql':
      return code
        .replace(/--[^\n]*/g, '')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\s+/g, ' ')
        .replace(/\s*([(),;=<>])\s*/g, '$1')
        .trim();
    case 'yaml': {
      const YAML = await import('yaml');
      return JSON.stringify(YAML.parse(code));
    }
    default:
      throw new Error(`Minify is not supported for ${lang}. Supported: json, css, javascript, html, xml, sql, yaml (as JSON).`);
  }
}

export async function formatCode(code: string, lang: Lang, opts: { indent: number; use_tabs: boolean; sql_dialect: (typeof SQL_DIALECTS)[number]; uppercase_keywords: boolean }): Promise<string> {
  if (lang === 'sql') {
    const { format } = await import('sql-formatter');
    return format(code, { language: opts.sql_dialect, tabWidth: opts.indent, useTabs: opts.use_tabs, keywordCase: opts.uppercase_keywords ? 'upper' : 'preserve' });
  }
  if (lang === 'json') {
    // Keep it strict and dependency-free: valid JSON in, consistently indented JSON out.
    return JSON.stringify(parseJson(code), null, opts.use_tabs ? '\t' : opts.indent) + '\n';
  }
  const prettier = await import('prettier');
  if (lang === 'xml') {
    const xmlPlugin = (await import('@prettier/plugin-xml')).default;
    return prettier.format(code, { parser: 'xml', plugins: [xmlPlugin], tabWidth: opts.indent, useTabs: opts.use_tabs, xmlWhitespaceSensitivity: 'ignore' } as never);
  }
  return prettier.format(code, { parser: PRETTIER_PARSER[lang]!, tabWidth: opts.indent, useTabs: opts.use_tabs });
}

export const formatCodeTool = defineTool({
  name: 'format_code',
  title: 'Format or minify code',
  category: 'dev',
  description:
    'Pretty-print or minify code: json, yaml, xml, sql (many dialects), html, css, scss, less, javascript, typescript, jsx, graphql, markdown. Reports syntax errors with their location.',
  input: {
    ...textInput,
    language: z.enum(LANGS).describe('Language of the code.'),
    minify: z.boolean().default(false).describe('Minify instead of pretty-printing (json, css, javascript, html, xml, sql, yaml).'),
    indent: z.number().int().min(1).max(8).default(2).describe('Spaces per indent level.'),
    use_tabs: z.boolean().default(false),
    sql_dialect: z.enum(SQL_DIALECTS).default('sql'),
    uppercase_keywords: z.boolean().default(true).describe('SQL: write keywords in upper case.'),
    ...outputFile,
  },
  example: { text: '{"b":1,"a":[1,2]}', language: 'json', minify: false, indent: 2, use_tabs: false, sql_dialect: 'sql', uppercase_keywords: true, overwrite: false },
  async run(args) {
    const code = readTextInput(args);
    try {
      const out = args.minify ? await minify(code, args.language) : await formatCode(code, args.language, args);
      const summary = args.minify ? `Minified ${code.length.toLocaleString('en-US')} → ${out.length.toLocaleString('en-US')} characters.` : undefined;
      return deliver(out, args, summary);
    } catch (err) {
      const e = err as Error & { loc?: { start: { line: number; column: number } } };
      const where = e.loc ? ` (line ${e.loc.start.line}, column ${e.loc.start.column})` : '';
      throw new Error(`Could not ${args.minify ? 'minify' : 'format'} ${args.language}${where}: ${e.message.split('\n')[0]}`);
    }
  },
});

// ---------------------------------------------------------------- convert_data_format

const DATA_FORMATS = ['json', 'yaml', 'xml', 'csv', 'tsv', 'ndjson'] as const;
type DataFormat = (typeof DATA_FORMATS)[number];

export async function parseData(text: string, format: DataFormat, opts: { xml_attributes: boolean }): Promise<unknown> {
  switch (format) {
    case 'json':
      return parseJson(text);
    case 'ndjson':
      return text
        .split(/\r?\n/)
        .filter((l) => l.trim())
        .map((l, i) => {
          try {
            return JSON.parse(l);
          } catch {
            throw new Error(`Invalid JSON on line ${i + 1}.`);
          }
        });
    case 'yaml': {
      const YAML = await import('yaml');
      const docs = YAML.parseAllDocuments(text);
      const errors = docs.flatMap((d) => d.errors);
      if (errors.length) throw new Error(`Invalid YAML: ${errors[0]!.message}`);
      return docs.length === 1 ? docs[0]!.toJS() : docs.map((d) => d.toJS());
    }
    case 'xml': {
      const { XMLParser, XMLValidator } = await import('fast-xml-parser');
      const valid = XMLValidator.validate(text);
      if (valid !== true) throw new Error(`Invalid XML (line ${valid.err.line}, column ${valid.err.col}): ${valid.err.msg}`);
      return new XMLParser({ ignoreAttributes: !opts.xml_attributes, attributeNamePrefix: '@_', parseTagValue: true, trimValues: true }).parse(text);
    }
    case 'csv':
    case 'tsv': {
      const Papa = (await import('papaparse')).default;
      const res = Papa.parse<Record<string, unknown>>(text.replace(/^﻿/, ''), {
        header: true,
        skipEmptyLines: 'greedy',
        dynamicTyping: true,
        delimiter: format === 'tsv' ? '\t' : '',
      });
      if (res.errors.length && res.data.length === 0) throw new Error(`Invalid ${format.toUpperCase()}: ${res.errors[0]!.message}`);
      return res.data;
    }
  }
}

function flattenForTable(rows: unknown): Record<string, unknown>[] {
  const list = Array.isArray(rows) ? rows : [rows];
  return list.map((r) => {
    if (r === null || typeof r !== 'object') return { value: r };
    const flat: Record<string, unknown> = {};
    const walk = (v: unknown, prefix: string) => {
      if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
        for (const [k, val] of Object.entries(v)) walk(val, prefix ? `${prefix}.${k}` : k);
      } else flat[prefix] = Array.isArray(v) ? JSON.stringify(v) : v;
    };
    walk(r, '');
    return flat;
  });
}

export async function serializeData(data: unknown, format: DataFormat, opts: { indent: number; xml_root: string }): Promise<string> {
  switch (format) {
    case 'json':
      return JSON.stringify(data, null, opts.indent) + '\n';
    case 'ndjson':
      return (Array.isArray(data) ? data : [data]).map((r) => JSON.stringify(r)).join('\n') + '\n';
    case 'yaml': {
      const YAML = await import('yaml');
      return YAML.stringify(data, { indent: opts.indent });
    }
    case 'xml': {
      const { XMLBuilder } = await import('fast-xml-parser');
      const builder = new XMLBuilder({ ignoreAttributes: false, attributeNamePrefix: '@_', format: true, indentBy: ' '.repeat(opts.indent), suppressEmptyNode: true });
      const isWrapped = data !== null && typeof data === 'object' && !Array.isArray(data) && Object.keys(data).length === 1;
      const body = isWrapped ? data : { [opts.xml_root]: Array.isArray(data) ? { item: data } : data };
      return '<?xml version="1.0" encoding="UTF-8"?>\n' + builder.build(body);
    }
    case 'csv':
    case 'tsv': {
      const Papa = (await import('papaparse')).default;
      const rows = flattenForTable(data);
      const columns = [...new Set(rows.flatMap((r) => Object.keys(r)))];
      return Papa.unparse(rows, { columns, delimiter: format === 'tsv' ? '\t' : ',' }) + '\n';
    }
  }
}

export const convertDataFormat = defineTool({
  name: 'convert_data_format',
  title: 'Convert between JSON, YAML, XML, CSV',
  category: 'dev',
  description:
    'Convert data between json, yaml, xml, csv, tsv and ndjson (JSON lines). Nested objects are flattened to dotted column names when writing CSV/TSV.',
  input: {
    ...textInput,
    from: z.enum(DATA_FORMATS),
    to: z.enum(DATA_FORMATS),
    indent: z.number().int().min(0).max(8).default(2),
    xml_root: z.string().default('root').describe('Root element name when writing XML.'),
    xml_attributes: z.boolean().default(true).describe('Keep XML attributes (as @_name keys) when reading XML.'),
    ...outputFile,
  },
  example: { text: 'name: getmcp\ntools: [a, b]', from: 'yaml', to: 'json', indent: 2, xml_root: 'root', xml_attributes: true, overwrite: false },
  async run(args) {
    const data = await parseData(readTextInput(args), args.from, args);
    const out = await serializeData(data, args.to, args);
    const n = Array.isArray(data) ? `${data.length} record(s). ` : '';
    return deliver(out, args, `${n}Converted ${args.from} → ${args.to}.`);
  },
});

// ---------------------------------------------------------------- json_tool

export function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v !== null && typeof v === 'object') {
    return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys((v as Record<string, unknown>)[k])]));
  }
  return v;
}

export function flatten(v: unknown, sep = '.', prefix = '', out: Record<string, unknown> = {}): Record<string, unknown> {
  if (v !== null && typeof v === 'object' && Object.keys(v).length > 0) {
    for (const [k, val] of Object.entries(v)) flatten(val, sep, prefix ? `${prefix}${sep}${k}` : k, out);
  } else if (prefix) out[prefix] = v;
  return out;
}

export function unflatten(obj: Record<string, unknown>, sep = '.'): unknown {
  const root: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    const parts = key.split(sep);
    let cur: Record<string, unknown> = root;
    parts.forEach((p, i) => {
      if (i === parts.length - 1) cur[p] = value;
      else {
        if (cur[p] === null || typeof cur[p] !== 'object') cur[p] = /^\d+$/.test(parts[i + 1]!) ? [] : {};
        cur = cur[p] as Record<string, unknown>;
      }
    });
  }
  return root;
}

const typeOf = (v: unknown) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);

export function jsonDiff(a: unknown, b: unknown, path = '$', out: string[] = []): string[] {
  const ta = typeOf(a);
  const tb = typeOf(b);
  if (ta !== tb) out.push(`~ ${path}: ${JSON.stringify(a)} → ${JSON.stringify(b)}`);
  else if (ta === 'object') {
    const ao = a as Record<string, unknown>;
    const bo = b as Record<string, unknown>;
    for (const k of new Set([...Object.keys(ao), ...Object.keys(bo)])) {
      const p = /^[A-Za-z_$][\w$]*$/.test(k) ? `${path}.${k}` : `${path}[${JSON.stringify(k)}]`;
      if (!(k in bo)) out.push(`- ${p}: ${JSON.stringify(ao[k])}`);
      else if (!(k in ao)) out.push(`+ ${p}: ${JSON.stringify(bo[k])}`);
      else jsonDiff(ao[k], bo[k], p, out);
    }
  } else if (ta === 'array') {
    const aa = a as unknown[];
    const ba = b as unknown[];
    for (let i = 0; i < Math.max(aa.length, ba.length); i++) {
      if (i >= ba.length) out.push(`- ${path}[${i}]: ${JSON.stringify(aa[i])}`);
      else if (i >= aa.length) out.push(`+ ${path}[${i}]: ${JSON.stringify(ba[i])}`);
      else jsonDiff(aa[i], ba[i], `${path}[${i}]`, out);
    }
  } else if (a !== b) out.push(`~ ${path}: ${JSON.stringify(a)} → ${JSON.stringify(b)}`);
  return out;
}

/** Infer a JSON Schema (draft 2020-12) from an example value. */
export function inferSchema(v: unknown): Record<string, unknown> {
  const t = typeOf(v);
  if (t === 'object') {
    const o = v as Record<string, unknown>;
    return { type: 'object', properties: Object.fromEntries(Object.entries(o).map(([k, val]) => [k, inferSchema(val)])), required: Object.keys(o) };
  }
  if (t === 'array') {
    const arr = v as unknown[];
    if (arr.length === 0) return { type: 'array', items: {} };
    const schemas = arr.map(inferSchema);
    const allObjects = schemas.every((s) => s.type === 'object');
    if (allObjects) {
      // Merge object shapes: a key is required only if every element has it.
      const props: Record<string, Record<string, unknown>> = {};
      const counts: Record<string, number> = {};
      for (const el of arr as Record<string, unknown>[]) {
        for (const [k, val] of Object.entries(el)) {
          counts[k] = (counts[k] ?? 0) + 1;
          if (!props[k]) props[k] = inferSchema(val);
          else if (props[k]!.type !== inferSchema(val).type) {
            const types = new Set([props[k]!.type, inferSchema(val).type].flat());
            props[k] = { type: [...types] };
          }
        }
      }
      return { type: 'array', items: { type: 'object', properties: props, required: Object.keys(counts).filter((k) => counts[k] === arr.length) } };
    }
    const types = [...new Set(schemas.map((s) => s.type as string))];
    return { type: 'array', items: types.length === 1 ? schemas[0] : { type: types } };
  }
  if (t === 'number') return { type: Number.isInteger(v) ? 'integer' : 'number' };
  return { type: t };
}

/** Generate TypeScript interfaces from an example value. */
export function toTypeScript(v: unknown, rootName: string): string {
  const interfaces: string[] = [];
  const used = new Set<string>();
  const pascal = (s: string) => s.replace(/(^|[^A-Za-z0-9]+)([A-Za-z0-9])/g, (_, __, c: string) => c.toUpperCase()).replace(/^\d/, '_$&') || 'Item';
  const unique = (name: string) => {
    let n = name;
    for (let i = 2; used.has(n); i++) n = `${name}${i}`;
    used.add(n);
    return n;
  };
  const singular = (s: string) => (s.endsWith('ies') ? s.slice(0, -3) + 'y' : s.endsWith('s') && s.length > 1 ? s.slice(0, -1) : s + 'Item');
  const typeFor = (val: unknown, name: string): string => {
    const t = typeOf(val);
    if (t === 'object') return emit(val as Record<string, unknown>, name);
    if (t === 'array') {
      const arr = val as unknown[];
      if (arr.length === 0) return 'unknown[]';
      if (arr.every((x) => typeOf(x) === 'object')) return `${emitMerged(arr as Record<string, unknown>[], singular(name))}[]`;
      const types = union(arr, singular(name));
      return types.includes('|') ? `(${types})[]` : `${types}[]`;
    }
    if (t === 'null') return 'null';
    return t;
  };
  /** Union type of several sample values; arrays merge their elements, objects merge their keys. */
  const union = (values: unknown[], name: string): string => {
    const objects = values.filter((x) => typeOf(x) === 'object') as Record<string, unknown>[];
    const arrays = values.filter((x) => typeOf(x) === 'array') as unknown[][];
    const parts = new Set<string>();
    for (const x of values) {
      const t = typeOf(x);
      if (t !== 'object' && t !== 'array') parts.add(t);
    }
    if (objects.length) parts.add(emitMerged(objects, name));
    if (arrays.length) parts.add(typeFor(arrays.flat(), name));
    const list = [...parts];
    return list.length ? list.join(' | ') : 'unknown';
  };
  const emitMerged = (objs: Record<string, unknown>[], name: string): string => {
    const keys = [...new Set(objs.flatMap((o) => Object.keys(o)))];
    const iname = unique(pascal(name));
    const fields = keys.map((k) => {
      const key = /^[A-Za-z_$][\w$]*$/.test(k) ? k : JSON.stringify(k);
      const present = objs.filter((o) => k in o);
      const optional = present.length < objs.length ? '?' : '';
      return `  ${key}${optional}: ${union(present.map((o) => o[k]), k)};`;
    });
    interfaces.push(`export interface ${iname} {\n${fields.join('\n')}\n}`);
    return iname;
  };
  const emit = (obj: Record<string, unknown>, name: string, optional = new Set<string>()): string => {
    const iname = unique(pascal(name));
    const fields = Object.entries(obj).map(([k, val]) => {
      const key = /^[A-Za-z_$][\w$]*$/.test(k) ? k : JSON.stringify(k);
      return `  ${key}${optional.has(k) ? '?' : ''}: ${typeFor(val, k)};`;
    });
    interfaces.push(`export interface ${iname} {\n${fields.join('\n')}\n}`);
    return iname;
  };
  const top = typeFor(v, rootName);
  if (!/^[A-Z]/.test(top) || top.endsWith('[]')) interfaces.push(`export type ${unique(pascal(rootName) + (top.endsWith('[]') ? 'List' : ''))} = ${top};`);
  return interfaces.join('\n\n') + '\n';
}

const JSON_OPS = ['validate', 'format', 'minify', 'sort_keys', 'flatten', 'unflatten', 'query', 'to_typescript', 'infer_schema', 'validate_schema', 'diff', 'stats'] as const;

export const jsonTool = defineTool({
  name: 'json_tool',
  title: 'JSON toolkit',
  category: 'dev',
  description:
    'Work with JSON: validate (with line/column errors), format, minify, sort_keys, flatten (to dotted keys), unflatten, query (JSONPath, e.g. $.users[*].email), to_typescript (interfaces), infer_schema (JSON Schema), validate_schema (against a schema), diff (two documents), stats.',
  input: {
    text: z.unknown().optional().describe('The JSON document, as a string or as a JSON value. Give this or `file`.'),
    file: z.string().optional().describe('Absolute path of a JSON file to read instead of `text`.'),
    op: z.enum(JSON_OPS),
    path: z.string().optional().describe('query: a JSONPath expression.'),
    other: z.unknown().optional().describe('diff: the second JSON document. validate_schema: the JSON Schema. A string or a JSON value.'),
    other_file: z.string().optional().describe('Path of the second document or schema (instead of `other`).'),
    separator: z.string().default('.').describe('flatten/unflatten key separator.'),
    root_name: z.string().default('Root').describe('to_typescript: name of the top-level type.'),
    indent: z.number().int().min(0).max(8).default(2),
    ...outputFile,
  },
  example: { text: '{"users":[{"name":"a","email":"a@x.io"}]}', op: 'query', path: '$.users[*].email', separator: '.', root_name: 'Root', indent: 2, overwrite: false },
  async run(args) {
    const raw = typeof args.text === 'string' || args.text === undefined ? readTextInput({ text: args.text as string | undefined, file: args.file }) : JSON.stringify(args.text);
    const data = parseJson(raw);
    const pretty = (v: unknown) => JSON.stringify(v, null, args.indent) + '\n';
    const other = () => (args.other !== undefined && typeof args.other !== 'string' ? args.other : parseJson(readTextInput({ text: args.other as string | undefined, file: args.other_file }, 'other')));
    switch (args.op) {
      case 'validate':
        return { text: `Valid JSON (${typeOf(data)}${Array.isArray(data) ? ` of ${data.length} items` : ''}).`, data: { valid: true } };
      case 'format':
        return deliver(pretty(data), args);
      case 'minify':
        return deliver(JSON.stringify(data), args);
      case 'sort_keys':
        return deliver(pretty(sortKeys(data)), args);
      case 'flatten':
        return deliver(pretty(flatten(data, args.separator)), args);
      case 'unflatten':
        if (typeOf(data) !== 'object') throw new Error('unflatten expects an object of dotted keys.');
        return deliver(pretty(unflatten(data as Record<string, unknown>, args.separator)), args);
      case 'query': {
        if (!args.path) throw new Error('query needs `path`, e.g. "$.items[*].id".');
        const { JSONPath } = await import('jsonpath-plus');
        const result = JSONPath({ path: args.path, json: data as object, wrap: true }) as unknown[];
        return deliver(pretty(result), args, `${result.length} match(es) for ${args.path}.`);
      }
      case 'to_typescript':
        return deliver(toTypeScript(data, args.root_name), args);
      case 'infer_schema':
        return deliver(pretty({ $schema: 'https://json-schema.org/draft/2020-12/schema', ...inferSchema(data) }), args);
      case 'validate_schema': {
        const schema = other();
        const { Ajv } = await import('ajv');
        const ajv = new Ajv({ allErrors: true, strict: false });
        const validate = ajv.compile(schema as object);
        if (validate(data)) return { text: 'Valid: the document matches the schema.', data: { valid: true } };
        const errs = (validate.errors ?? []).map((e: { instancePath: string; message?: string; params?: Record<string, unknown> }) => `- ${e.instancePath || '(root)'} ${e.message}${e.params && 'allowedValues' in e.params ? `: ${JSON.stringify(e.params.allowedValues)}` : ''}`);
        return { text: `Invalid: ${errs.length} problem(s).\n${errs.join('\n')}`, data: { valid: false, errors: validate.errors } };
      }
      case 'diff': {
        const changes = jsonDiff(data, other());
        return changes.length === 0
          ? { text: 'The documents are equal.', data: { equal: true } }
          : deliver(changes.join('\n'), args, `${changes.length} difference(s). (- removed, + added, ~ changed)`);
      }
      case 'stats': {
        let objects = 0, arrays = 0, strings = 0, numbers = 0, booleans = 0, nulls = 0, maxDepth = 0;
        const keys = new Set<string>();
        const walk = (v: unknown, d: number) => {
          maxDepth = Math.max(maxDepth, d);
          const t = typeOf(v);
          if (t === 'object') {
            objects++;
            for (const [k, val] of Object.entries(v as object)) (keys.add(k), walk(val, d + 1));
          } else if (t === 'array') (arrays++, (v as unknown[]).forEach((x) => walk(x, d + 1)));
          else if (t === 'string') strings++;
          else if (t === 'number') numbers++;
          else if (t === 'boolean') booleans++;
          else nulls++;
        };
        walk(data, 0);
        const s = { bytes: Buffer.byteLength(raw), objects, arrays, strings, numbers, booleans, nulls, max_depth: maxDepth, distinct_keys: keys.size };
        return { text: Object.entries(s).map(([k, v]) => `${k.replace('_', ' ')}: ${v.toLocaleString('en-US')}`).join('\n'), data: s };
      }
    }
  },
});

export const FORMAT_TOOLS = [formatCodeTool, convertDataFormat, jsonTool];
