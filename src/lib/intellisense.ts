import type { Completion, CompletionContext, CompletionResult } from '@codemirror/autocomplete';

export interface SymbolEntry {
  name: string;
  kind: 'function' | 'class' | 'type' | 'variable' | 'macro' | 'keyword';
  detail: string;
  doc?: string;
  file: string;
  line: number;
}

export interface ConflictBlock {
  index: number;
  startLine: number;
  sepLine: number;
  endLine: number;
  oursLabel: string;
  theirsLabel: string;
  ours: string;
  theirs: string;
}

const OFFLINE_CATALOGS: Record<string, { name: string; kind: SymbolEntry['kind']; detail: string; doc: string }[]> = {
  c: [
    { name: 'printf', kind: 'function', detail: 'int printf(const char *fmt, ...)', doc: 'Write formatted output to stdout (<stdio.h>).' },
    { name: 'fprintf', kind: 'function', detail: 'int fprintf(FILE *s, const char *fmt, ...)', doc: 'Write formatted output to stream.' },
    { name: 'scanf', kind: 'function', detail: 'int scanf(const char *fmt, ...)', doc: 'Read formatted input from stdin.' },
    { name: 'snprintf', kind: 'function', detail: 'int snprintf(char *buf, size_t n, const char *fmt, ...)', doc: 'Bounds-checked string formatting.' },
    { name: 'malloc', kind: 'function', detail: 'void *malloc(size_t size)', doc: 'Allocate heap memory (<stdlib.h>).' },
    { name: 'calloc', kind: 'function', detail: 'void *calloc(size_t nmemb, size_t size)', doc: 'Allocate zero-initialized array memory.' },
    { name: 'realloc', kind: 'function', detail: 'void *realloc(void *ptr, size_t size)', doc: 'Resize previously allocated heap block.' },
    { name: 'free', kind: 'function', detail: 'void free(void *ptr)', doc: 'Release heap memory block.' },
    { name: 'memcpy', kind: 'function', detail: 'void *memcpy(void *dst, const void *src, size_t n)', doc: 'Copy n bytes between non-overlapping regions.' },
    { name: 'memset', kind: 'function', detail: 'void *memset(void *s, int c, size_t n)', doc: 'Fill memory region with constant byte.' },
    { name: 'strlen', kind: 'function', detail: 'size_t strlen(const char *s)', doc: 'Return length of null-terminated string.' },
    { name: 'strcmp', kind: 'function', detail: 'int strcmp(const char *a, const char *b)', doc: 'Compare two C strings lexicographically.' },
    { name: 'fopen', kind: 'function', detail: 'FILE *fopen(const char *path, const char *mode)', doc: 'Open a file stream.' },
    { name: 'fclose', kind: 'function', detail: 'int fclose(FILE *stream)', doc: 'Close an open file stream.' },
    { name: 'size_t', kind: 'type', detail: 'unsigned integer type', doc: 'Standard byte/index size type (<stddef.h>).' },
    { name: 'stdint', kind: 'macro', detail: '#include <stdint.h>', doc: 'Fixed-width integer types (int32_t, uint64_t).' },
    { name: 'int32_t', kind: 'type', detail: '32-bit signed integer', doc: 'Fixed-width signed integer (<stdint.h>).' },
    { name: 'uint64_t', kind: 'type', detail: '64-bit unsigned integer', doc: 'Fixed-width unsigned integer (<stdint.h>).' },
  ],
  cpp: [
    { name: 'std::cout', kind: 'variable', detail: 'std::ostream', doc: 'Standard character output stream (<iostream>).' },
    { name: 'std::cerr', kind: 'variable', detail: 'std::ostream', doc: 'Standard unbuffered error stream.' },
    { name: 'std::vector', kind: 'class', detail: 'template<class T> class vector', doc: 'Contiguous dynamic array container (<vector>).' },
    { name: 'std::string', kind: 'class', detail: 'std::basic_string<char>', doc: 'Managed character sequence (<string>).' },
    { name: 'std::unordered_map', kind: 'class', detail: 'hash map container', doc: 'Average O(1) key-value lookup (<unordered_map>).' },
    { name: 'std::priority_queue', kind: 'class', detail: 'heap adapter', doc: 'Max/min priority queue (<queue>).' },
    { name: 'std::unique_ptr', kind: 'class', detail: 'exclusive smart pointer', doc: 'RAII unique ownership pointer (<memory>).' },
    { name: 'std::shared_ptr', kind: 'class', detail: 'shared smart pointer', doc: 'Reference-counted smart pointer (<memory>).' },
    { name: 'std::optional', kind: 'class', detail: 'nullable value wrapper', doc: 'Represents an optional C++17 value (<optional>).' },
    { name: 'std::sort', kind: 'function', detail: 'std::sort(first, last[, cmp])', doc: 'O(n log n) sorting (<algorithm>).' },
    { name: 'std::move', kind: 'function', detail: 'T&& std::move(T& x)', doc: 'Cast expression to rvalue reference (<utility>).' },
    { name: 'push_back', kind: 'function', detail: 'void push_back(const T& val)', doc: 'Append element to end of container.' },
    { name: 'emplace_back', kind: 'function', detail: 'T& emplace_back(Args&&...)', doc: 'Construct element in-place at end.' },
    { name: 'constexpr', kind: 'keyword', detail: 'compile-time constant specifier', doc: 'Evaluate value or function at compile time.' },
  ],
  py: [
    { name: 'print', kind: 'function', detail: 'print(*values, sep=" ", end="\\n")', doc: 'Write text representations to stdout.' },
    { name: 'len', kind: 'function', detail: 'len(obj) -> int', doc: 'Return item count of a container or sequence.' },
    { name: 'range', kind: 'function', detail: 'range(start, stop[, step])', doc: 'Immutable integer sequence generator.' },
    { name: 'enumerate', kind: 'function', detail: 'enumerate(iterable, start=0)', doc: 'Yield (index, value) pairs.' },
    { name: 'zip', kind: 'function', detail: 'zip(*iterables)', doc: 'Iterate over multiple iterables in parallel.' },
    { name: 'sorted', kind: 'function', detail: 'sorted(iterable, key=None, reverse=False)', doc: 'Return a new sorted list.' },
    { name: 'isinstance', kind: 'function', detail: 'isinstance(obj, classinfo) -> bool', doc: 'Check object type or subclass membership.' },
    { name: 'open', kind: 'function', detail: 'open(file, mode="r", encoding="utf-8")', doc: 'Open a file and return a stream.' },
    { name: 'json.load', kind: 'function', detail: 'json.load(fp)', doc: 'Deserialize JSON from file-like object.' },
    { name: 'json.dumps', kind: 'function', detail: 'json.dumps(obj, indent=None)', doc: 'Serialize Python object to JSON string.' },
    { name: 'sqlite3.connect', kind: 'function', detail: 'sqlite3.connect(database)', doc: 'Open a connection to a SQLite database file.' },
    { name: 'pathlib.Path', kind: 'class', detail: 'class Path(*segments)', doc: 'Object-oriented filesystem path.' },
    { name: 'dataclass', kind: 'function', detail: '@dataclasses.dataclass', doc: 'Auto-generate __init__, __repr__, and __eq__.' },
    { name: 'asyncio.run', kind: 'function', detail: 'asyncio.run(coro)', doc: 'Execute top-level async coroutine.' },
  ],
  js: [
    { name: 'console.log', kind: 'function', detail: 'console.log(...data: unknown[]): void', doc: 'Log values to standard output.' },
    { name: 'console.error', kind: 'function', detail: 'console.error(...data: unknown[]): void', doc: 'Log errors to stderr.' },
    { name: 'JSON.parse', kind: 'function', detail: 'JSON.parse(text: string): any', doc: 'Parse a JSON string into a value.' },
    { name: 'JSON.stringify', kind: 'function', detail: 'JSON.stringify(value, replacer?, space?)', doc: 'Serialize a value as JSON.' },
    { name: 'Promise.all', kind: 'function', detail: 'Promise.all(promises)', doc: 'Resolve when all promises fulfill.' },
    { name: 'Array.from', kind: 'function', detail: 'Array.from(iterable, mapFn?)', doc: 'Create an Array from an iterable or array-like.' },
    { name: 'Object.entries', kind: 'function', detail: 'Object.entries(obj)', doc: 'Return [key, value] pairs.' },
    { name: 'fetch', kind: 'function', detail: 'fetch(url, init?): Promise<Response>', doc: 'Perform an HTTP request.' },
    { name: 'setTimeout', kind: 'function', detail: 'setTimeout(fn, delayMs)', doc: 'Schedule callback after delay in ms.' },
    { name: 'Map', kind: 'class', detail: 'new Map<K, V>()', doc: 'Ordered key-value collection.' },
    { name: 'Set', kind: 'class', detail: 'new Set<T>()', doc: 'Collection of unique values.' },
    { name: 'addEventListener', kind: 'function', detail: 'target.addEventListener(type, listener)', doc: 'Register DOM event handler.' },
    { name: 'querySelector', kind: 'function', detail: 'document.querySelector(selector)', doc: 'Return first matching DOM element.' },
  ],
  sql: [
    { name: 'SELECT', kind: 'keyword', detail: 'SELECT cols FROM table', doc: 'Query rows from one or more tables.' },
    { name: 'CREATE TABLE', kind: 'keyword', detail: 'CREATE TABLE name (...)', doc: 'Define a new table schema.' },
    { name: 'INSERT INTO', kind: 'keyword', detail: 'INSERT INTO table (cols) VALUES (...)', doc: 'Insert rows into a table.' },
    { name: 'GROUP BY', kind: 'keyword', detail: 'GROUP BY expr', doc: 'Aggregate rows sharing identical column values.' },
    { name: 'ORDER BY', kind: 'keyword', detail: 'ORDER BY col ASC|DESC', doc: 'Sort result set.' },
    { name: 'COUNT', kind: 'function', detail: 'COUNT(* | expr)', doc: 'Aggregate count of rows or non-null values.' },
    { name: 'COALESCE', kind: 'function', detail: 'COALESCE(a, b, ...)', doc: 'Return first non-NULL argument.' },
    { name: 'PRIMARY KEY', kind: 'keyword', detail: 'INTEGER PRIMARY KEY AUTOINCREMENT', doc: 'Unique row identifier constraint.' },
  ],
  sh: [
    { name: 'echo', kind: 'function', detail: 'echo [args...]', doc: 'Print text followed by newline.' },
    { name: 'printf', kind: 'function', detail: 'printf format [args...]', doc: 'Formatted portable shell output.' },
    { name: 'set -euo pipefail', kind: 'keyword', detail: 'strict bash mode', doc: 'Exit on error, unset variable, or failed pipe.' },
    { name: 'command -v', kind: 'function', detail: 'command -v name', doc: 'Locate executable in PATH portably.' },
    { name: 'grep', kind: 'function', detail: 'grep -rnE pattern path', doc: 'Search lines matching regex.' },
  ],
  kt: [
    { name: 'fun', kind: 'keyword', detail: 'fun name(args): ReturnType', doc: 'Declare a Kotlin function.' },
    { name: 'data class', kind: 'keyword', detail: 'data class Name(val x: T)', doc: 'Immutable value holder with equals/copy/toString.' },
    { name: 'remember', kind: 'function', detail: '@Composable remember { ... }', doc: 'Persist state across Jetpack Compose recompositions.' },
    { name: 'mutableStateOf', kind: 'function', detail: 'mutableStateOf(initial)', doc: 'Observable Compose state holder.' },
    { name: 'LazyColumn', kind: 'class', detail: '@Composable LazyColumn { ... }', doc: 'Efficient scrollable vertical list.' },
    { name: 'LaunchedEffect', kind: 'function', detail: 'LaunchedEffect(key) { ... }', doc: 'Run coroutine scoped to composition.' },
  ],
};

function catalogKeyFor(filePath: string): string {
  const ext = filePath.split('.').pop()?.toLowerCase() || '';
  if (ext === 'c' || ext === 'h') return 'c';
  if (['cpp', 'cc', 'cxx', 'hpp', 'hh'].includes(ext)) return 'cpp';
  if (ext === 'py') return 'py';
  if (['js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'mts'].includes(ext)) return 'js';
  if (ext === 'sql') return 'sql';
  if (['sh', 'bash'].includes(ext)) return 'sh';
  if (['kt', 'kts', 'java'].includes(ext)) return 'kt';
  return 'js';
}

/**
 * Extracts functions, classes, structs, types, macros, and variables offline via fast regex parsing.
 */
export function extractSymbols(filePath: string, content: string): SymbolEntry[] {
  const symbols: SymbolEntry[] = [];
  const lines = content.split('\n');
  const seen = new Set<string>();

  const push = (name: string, kind: SymbolEntry['kind'], detail: string, line: number) => {
    if (!name || name.length < 2) return;
    const key = `${kind}:${name}:${line}`;
    if (seen.has(key)) return;
    seen.add(key);
    symbols.push({ name, kind, detail: detail.trim().slice(0, 100), file: filePath, line });
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('# ') || trimmed.startsWith('*')) continue;
    const ln = i + 1;

    // Python def / class
    const pyDef = trimmed.match(/^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(([^)]*)\)/);
    if (pyDef) { push(pyDef[1], 'function', `def ${pyDef[1]}(${pyDef[2]})`, ln); continue; }
    const pyCls = trimmed.match(/^class\s+([A-Za-z_]\w*)/);
    if (pyCls) { push(pyCls[1], 'class', trimmed.replace(/:$/, ''), ln); continue; }

    // JS / TS / Kotlin functions & types
    const jsFn = trimmed.match(/^(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$]\w*)\s*\(([^)]*)\)/);
    if (jsFn) { push(jsFn[1], 'function', `function ${jsFn[1]}(${jsFn[2]})`, ln); continue; }
    const ktFun = trimmed.match(/^(?:private\s+|public\s+|override\s+|suspend\s+)*fun\s+([A-Za-z_]\w*)\s*\(([^)]*)\)/);
    if (ktFun) { push(ktFun[1], 'function', `fun ${ktFun[1]}(${ktFun[2]})`, ln); continue; }
    const tsType = trimmed.match(/^(?:export\s+)?(?:interface|type|enum)\s+([A-Za-z_]\w*)/);
    if (tsType) { push(tsType[1], 'type', trimmed.split('{')[0], ln); continue; }
    const jsCls = trimmed.match(/^(?:export\s+)?(?:data\s+)?class\s+([A-Za-z_]\w*)/);
    if (jsCls) { push(jsCls[1], 'class', trimmed.split('{')[0], ln); continue; }
    const jsConst = trimmed.match(/^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$]\w*)\s*=/);
    if (jsConst) { push(jsConst[1], 'variable', trimmed.slice(0, 72), ln); continue; }

    // C / C++ struct, typedef, #define, functions
    const cDefine = trimmed.match(/^#define\s+([A-Za-z_]\w*)/);
    if (cDefine) { push(cDefine[1], 'macro', trimmed, ln); continue; }
    const cStruct = trimmed.match(/^(?:typedef\s+)?(?:struct|enum|union)\s+([A-Za-z_]\w*)/);
    if (cStruct) { push(cStruct[1], 'type', trimmed.split('{')[0], ln); continue; }
    const cFn = trimmed.match(/^(?:inline\s+|static\s+|const\s+)*(?:void|int|double|float|char|bool|size_t|long|short|unsigned|auto|std::\w+(?:<[^>]+>)?)\s*\*?\s*([A-Za-z_]\w*)\s*\(([^;]*)\)\s*\{?/);
    if (cFn && !['if', 'for', 'while', 'switch', 'return'].includes(cFn[1])) {
      push(cFn[1], 'function', `${cFn[1]}(${cFn[2]})`, ln);
    }
  }
  return symbols;
}

export function buildOfflineCompletionSource(
  getFilePath: () => string,
  getAllTabs: () => { path: string; content: string }[]
) {
  return (context: CompletionContext): CompletionResult | null => {
    const word = context.matchBefore(/[\w:.$]+/);
    if (!word || (word.from === word.to && !context.explicit)) return null;

    const activePath = getFilePath();
    const catKey = catalogKeyFor(activePath);
    const catalog = OFFLINE_CATALOGS[catKey] || [];
    const options: Completion[] = [];
    const seen = new Set<string>();

    for (const item of catalog) {
      if (seen.has(item.name)) continue;
      seen.add(item.name);
      options.push({
        label: item.name,
        type: item.kind === 'macro' ? 'constant' : item.kind,
        detail: item.detail,
        info: item.doc,
        boost: 2,
      });
    }

    for (const tab of getAllTabs()) {
      for (const sym of extractSymbols(tab.path, tab.content)) {
        if (seen.has(sym.name)) continue;
        seen.add(sym.name);
        options.push({
          label: sym.name,
          type: sym.kind === 'macro' ? 'constant' : sym.kind,
          detail: `${sym.file.split('/').pop()}:${sym.line}`,
          info: sym.detail,
          boost: tab.path === activePath ? 3 : 1,
        });
      }
    }

    return {
      from: word.from,
      options,
      validFor: /^[\w:.$]*$/,
    };
  };
}

export function lookupOfflineDoc(
  word: string,
  filePath: string,
  tabs: { path: string; content: string }[]
): { title: string; detail: string; body: string } | null {
  const cat = OFFLINE_CATALOGS[catalogKeyFor(filePath)] || [];
  const hit = cat.find((c) => c.name === word || c.name.endsWith(`::${word}`) || c.name.endsWith(`.${word}`));
  if (hit) {
    return { title: `${hit.name} (${hit.kind})`, detail: hit.detail, body: hit.doc };
  }
  for (const tab of tabs) {
    const sym = extractSymbols(tab.path, tab.content).find((s) => s.name === word);
    if (sym) {
      return {
        title: `${sym.name} (${sym.kind})`,
        detail: sym.detail,
        body: `Defined in ${sym.file}:${sym.line}`,
      };
    }
  }
  return null;
}

/**
 * Lightweight offline code formatter for JSON, brace-delimited languages (C/C++/JS/TS/CSS/Kotlin),
 * and SQL keyword normalization.
 */
export function formatCodeOffline(filePath: string, content: string, tabSize = 2): string {
  const ext = filePath.split('.').pop()?.toLowerCase() || '';
  if (ext === 'json') {
    try {
      return JSON.stringify(JSON.parse(content), null, tabSize) + '\n';
    } catch {
      return content;
    }
  }
  if (ext === 'py' || ext === 'sh' || ext === 'bash' || ext === 'md') {
    // Preserve Python/Shell significant indentation; only trim trailing whitespace & normalize EOL
    return content.replace(/\r\n/g, '\n').split('\n').map((l) => l.replace(/[ \t]+$/, '')).join('\n').trimEnd() + '\n';
  }
  if (ext === 'sql') {
    const keywords = /\b(select|from|where|group by|order by|insert into|values|create table|drop table|left join|inner join|as|and|or|case|when|then|else|end|having|limit)\b/gi;
    return content
      .replace(/\r\n/g, '\n')
      .split('\n')
      .map((l) => l.replace(/[ \t]+$/, '').replace(keywords, (m) => m.toUpperCase()))
      .join('\n')
      .trimEnd() + '\n';
  }

  // Brace-indentation formatter for C/C++/JS/TS/CSS/Java/Kotlin
  const indentUnit = ' '.repeat(tabSize);
  let level = 0;
  const out: string[] = [];
  for (const raw of content.replace(/\r\n/g, '\n').split('\n')) {
    const trimmed = raw.trim();
    if (!trimmed) {
      out.push('');
      continue;
    }
    if (/^[}\])]/.test(trimmed)) level = Math.max(0, level - 1);
    out.push(indentUnit.repeat(level) + trimmed);
    const opens = (trimmed.match(/[{]/g) || []).length;
    const closes = (trimmed.match(/[}]/g) || []).length;
    const net = opens - closes;
    if (/^[}\])]/.test(trimmed)) {
      level = Math.max(0, level + net + 1);
    } else {
      level = Math.max(0, level + net);
    }
  }
  return out.join('\n').trimEnd() + '\n';
}

export function parseMergeConflicts(content: string): ConflictBlock[] {
  const lines = content.split('\n');
  const blocks: ConflictBlock[] = [];
  let i = 0;
  let idx = 0;
  while (i < lines.length) {
    if (lines[i].startsWith('<<<<<<<')) {
      const startLine = i;
      const oursLabel = lines[i].slice(7).trim() || 'HEAD';
      let sepLine = -1;
      let endLine = -1;
      for (let j = i + 1; j < lines.length; j++) {
        if (lines[j].startsWith('=======') && sepLine === -1) sepLine = j;
        if (lines[j].startsWith('>>>>>>>') && sepLine !== -1) {
          endLine = j;
          break;
        }
      }
      if (sepLine !== -1 && endLine !== -1) {
        blocks.push({
          index: idx++,
          startLine,
          sepLine,
          endLine,
          oursLabel,
          theirsLabel: lines[endLine].slice(7).trim() || 'incoming',
          ours: lines.slice(startLine + 1, sepLine).join('\n'),
          theirs: lines.slice(sepLine + 1, endLine).join('\n'),
        });
        i = endLine + 1;
        continue;
      }
    }
    i++;
  }
  return blocks;
}

export function resolveMergeConflict(
  content: string,
  block: ConflictBlock,
  choice: 'ours' | 'theirs' | 'both'
): string {
  const lines = content.split('\n');
  const replacement =
    choice === 'ours'
      ? block.ours
      : choice === 'theirs'
        ? block.theirs
        : [block.ours, block.theirs].filter(Boolean).join('\n');
  const next = [...lines.slice(0, block.startLine), replacement, ...lines.slice(block.endLine + 1)];
  return next.join('\n');
}
