export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

export function formatRelativeTime(iso: string): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (diffSec < 60) return 'just now';
  const min = Math.floor(diffSec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const days = Math.floor(hr / 24);
  return `${days}d ago`;
}

export function detectLanguageLabel(filePath: string): string {
  const ext = filePath.split('.').pop()?.toLowerCase() || '';
  const map: Record<string, string> = {
    c: 'C',
    h: 'C Header',
    cpp: 'C++',
    cc: 'C++',
    hpp: 'C++ Header',
    s: 'Assembly',
    S: 'Assembly',
    py: 'Python',
    js: 'JavaScript',
    mjs: 'JavaScript',
    cjs: 'JavaScript',
    jsx: 'JSX',
    ts: 'TypeScript',
    tsx: 'TSX',
    json: 'JSON',
    html: 'HTML',
    htm: 'HTML',
    css: 'CSS',
    sql: 'SQL',
    sh: 'Shell',
    bash: 'Bash',
    pl: 'Perl',
    kt: 'Kotlin',
    kts: 'Kotlin Script',
    java: 'Java',
    rs: 'Rust',
    go: 'Go',
    php: 'PHP',
    rb: 'Ruby',
    xml: 'XML',
    md: 'Markdown',
    makefile: 'Makefile',
  };
  if (filePath.toLowerCase().endsWith('makefile')) return 'Makefile';
  return map[ext] || 'Plain Text';
}

export interface AnsiSegment {
  text: string;
  color?: string;
  bold?: boolean;
  dim?: boolean;
}

const ANSI_COLORS: Record<number, string> = {
  30: '#64748b',
  31: '#f87171',
  32: '#34d399',
  33: '#fbbf24',
  34: '#60a5fa',
  35: '#c084fc',
  36: '#22d3ee',
  37: '#e2e8f0',
  90: '#7f8ea3',
  91: '#fca5a5',
  92: '#6ee7b7',
  93: '#fde68a',
  94: '#93c5fd',
  95: '#d8b4fe',
  96: '#67e8f9',
  97: '#f8fafc',
};

/**
 * Safe ANSI escape code parser returning structured React segments (no raw HTML injection).
 */
export function parseAnsiSegments(input: string): AnsiSegment[] {
  const cleaned = input
    .replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '') // OSC titles
    .replace(/\x1b\[[0-9;?]*[A-LN-Za-z]/g, '') // non-SGR CSI (e.g. ?2004h, clear, cursor)
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '');
  const regex = /\x1b\[([0-9;]*)m/g;
  const segments: AnsiSegment[] = [];
  let lastIndex = 0;
  let color: string | undefined;
  let bold = false;
  let dim = false;

  let match: RegExpExecArray | null;
  while ((match = regex.exec(cleaned)) !== null) {
    if (match.index > lastIndex) {
      segments.push({ text: cleaned.slice(lastIndex, match.index), color, bold, dim });
    }
    const codes = match[1] ? match[1].split(';').map(Number) : [0];
    for (const c of codes) {
      if (c === 0) {
        color = undefined;
        bold = false;
        dim = false;
      } else if (c === 1) {
        bold = true;
      } else if (c === 2) {
        dim = true;
      } else if (c === 22) {
        bold = false;
        dim = false;
      } else if (c === 39) {
        color = undefined;
      } else if (ANSI_COLORS[c]) {
        color = ANSI_COLORS[c];
      }
    }
    lastIndex = regex.lastIndex;
  }
  if (lastIndex < cleaned.length) {
    segments.push({ text: cleaned.slice(lastIndex), color, bold, dim });
  }
  return segments;
}

export interface DiffRow {
  type: 'same' | 'add' | 'del';
  leftLine?: number;
  rightLine?: number;
  text: string;
}

export function computeLineDiff(before: string, after: string): DiffRow[] {
  const a = before.split('\n');
  const b = after.split('\n');
  // Compact LCS diff for reasonably sized source files
  const maxLen = 600;
  const left = a.slice(0, maxLen);
  const right = b.slice(0, maxLen);
  const n = left.length;
  const m = right.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = left[i] === right[j] ? 1 + dp[i + 1][j + 1] : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const rows: DiffRow[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (left[i] === right[j]) {
      rows.push({ type: 'same', leftLine: i + 1, rightLine: j + 1, text: left[i] });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      rows.push({ type: 'del', leftLine: i + 1, text: left[i] });
      i++;
    } else {
      rows.push({ type: 'add', rightLine: j + 1, text: right[j] });
      j++;
    }
  }
  while (i < n) {
    rows.push({ type: 'del', leftLine: i + 1, text: left[i] });
    i++;
  }
  while (j < m) {
    rows.push({ type: 'add', rightLine: j + 1, text: right[j] });
    j++;
  }
  return rows;
}
