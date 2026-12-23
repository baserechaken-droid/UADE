import { useEffect, useMemo, useRef } from 'react';
import { Compartment, EditorState, RangeSet, StateEffect, StateField, type Extension } from '@codemirror/state';
import {
  Decoration,
  EditorView,
  GutterMarker,
  gutter,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  drawSelection,
  dropCursor,
  rectangularSelection,
  crosshairCursor,
  hoverTooltip,
} from '@codemirror/view';
import {
  HighlightStyle,
  StreamLanguage,
  bracketMatching,
  foldGutter,
  foldKeymap,
  indentOnInput,
  syntaxHighlighting,
} from '@codemirror/language';
import { defaultKeymap, history, historyKeymap, indentWithTab, redo, undo } from '@codemirror/commands';
import { closeBrackets, closeBracketsKeymap, autocompletion, completionKeymap } from '@codemirror/autocomplete';
import { highlightSelectionMatches, openSearchPanel, searchKeymap } from '@codemirror/search';
import { setDiagnostics, type Diagnostic as CmDiagnostic } from '@codemirror/lint';
import { buildOfflineCompletionSource, lookupOfflineDoc } from '../lib/intellisense';
import { tags } from '@lezer/highlight';
import type { AppSettings, DiagnosticItem } from '../../shared/types';

class BreakpointMarker extends GutterMarker {
  toDOM() {
    const el = document.createElement('span');
    el.className = 'cm-breakpoint-dot';
    return el;
  }
}

const bpMarker = new BreakpointMarker();
const toggleBreakpointEffect = StateEffect.define<{ pos: number; on: boolean }>();
const setBreakpointsEffect = StateEffect.define<number[]>();
const setPausedLineEffect = StateEffect.define<number | null>();

const pausedLineDeco = Decoration.line({ class: 'cm-debug-paused-line' });

const pausedLineField = StateField.define({
  create: () => Decoration.none,
  update(decos, tr) {
    for (const e of tr.effects) {
      if (e.is(setPausedLineEffect)) {
        if (e.value == null || e.value < 1 || e.value > tr.state.doc.lines) {
          return Decoration.none;
        }
        const line = tr.state.doc.line(e.value);
        return Decoration.set([pausedLineDeco.range(line.from)]);
      }
    }
    return decos.map(tr.changes);
  },
  provide: (f) => EditorView.decorations.from(f),
});

function buildHighlightStyle(isDark: boolean) {
  return HighlightStyle.define(
    isDark
      ? [
          { tag: tags.keyword, color: '#F2B544', fontWeight: '500' },
          { tag: [tags.name, tags.deleted, tags.character, tags.macroName], color: '#E8EBF0' },
          { tag: [tags.function(tags.variableName), tags.labelName], color: '#7CC7F2' },
          { tag: [tags.color, tags.constant(tags.name), tags.standard(tags.name)], color: '#E9A7D6' },
          { tag: [tags.definition(tags.name), tags.separator], color: '#E8EBF0' },
          { tag: [tags.typeName, tags.className, tags.number, tags.changed, tags.annotation, tags.modifier, tags.self, tags.namespace], color: '#F5C97B' },
          { tag: [tags.operator, tags.operatorKeyword, tags.url, tags.escape, tags.regexp, tags.link, tags.special(tags.string)], color: '#B4BFE8' },
          { tag: [tags.meta, tags.comment], color: '#8290A4', fontStyle: 'italic' },
          { tag: tags.string, color: '#5CC49A' },
          { tag: tags.bool, color: '#F59E6B' },
          { tag: tags.heading, color: '#F2B544', fontWeight: '600' },
          { tag: tags.invalid, color: '#F0716A' },
        ]
      : [
          { tag: tags.keyword, color: '#8A5300', fontWeight: '500' },
          { tag: [tags.name, tags.deleted, tags.character, tags.macroName], color: '#14181F' },
          { tag: [tags.function(tags.variableName), tags.labelName], color: '#0B5A7A' },
          { tag: [tags.typeName, tags.className, tags.number, tags.annotation], color: '#9A4B00' },
          { tag: [tags.operator, tags.operatorKeyword], color: '#3940A0' },
          { tag: [tags.meta, tags.comment], color: '#5C697C', fontStyle: 'italic' },
          { tag: tags.string, color: '#147D59' },
          { tag: tags.bool, color: '#B24310' },
          { tag: tags.invalid, color: '#C0362F' },
        ]
  );
}

async function loadLanguageExtension(filePath: string): Promise<Extension> {
  const lower = filePath.toLowerCase();
  const ext = lower.split('.').pop() || '';
  if (lower.endsWith('makefile') || ext === 'sh' || ext === 'bash') {
    const mod = await import('@codemirror/legacy-modes/mode/shell');
    return StreamLanguage.define(mod.shell);
  }
  switch (ext) {
    case 'c':
    case 'h':
    case 'cpp':
    case 'cc':
    case 'cxx':
    case 'hpp':
    case 'hh':
      return (await import('@codemirror/lang-cpp')).cpp();
    case 'py':
      return (await import('@codemirror/lang-python')).python();
    case 'js':
    case 'mjs':
    case 'cjs':
      return (await import('@codemirror/lang-javascript')).javascript();
    case 'jsx':
      return (await import('@codemirror/lang-javascript')).javascript({ jsx: true });
    case 'ts':
    case 'mts':
      return (await import('@codemirror/lang-javascript')).javascript({ typescript: true });
    case 'tsx':
      return (await import('@codemirror/lang-javascript')).javascript({ typescript: true, jsx: true });
    case 'html':
    case 'htm':
      return (await import('@codemirror/lang-html')).html();
    case 'css':
      return (await import('@codemirror/lang-css')).css();
    case 'json':
      return (await import('@codemirror/lang-json')).json();
    case 'sql':
      return (await import('@codemirror/lang-sql')).sql();
    case 'java':
    case 'kt':
    case 'kts':
      return (await import('@codemirror/lang-java')).java();
    case 'rs':
      return (await import('@codemirror/lang-rust')).rust();
    case 'go':
      return (await import('@codemirror/lang-go')).go();
    case 'php':
      return (await import('@codemirror/lang-php')).php();
    case 'xml':
    case 'svg':
      return (await import('@codemirror/lang-xml')).xml();
    case 'md':
      return (await import('@codemirror/lang-markdown')).markdown();
    case 'pl':
    case 'pm': {
      const mod = await import('@codemirror/legacy-modes/mode/perl');
      return StreamLanguage.define(mod.perl);
    }
    case 'rb': {
      const mod = await import('@codemirror/legacy-modes/mode/ruby');
      return StreamLanguage.define(mod.ruby);
    }
    case 'lua': {
      const mod = await import('@codemirror/legacy-modes/mode/lua');
      return StreamLanguage.define(mod.lua);
    }
    default:
      return [];
  }
}

function symbolsForFile(filePath: string): string[] {
  const ext = filePath.toLowerCase().split('.').pop() || '';
  if (ext === 'py') return ['Tab', ':', '(', ')', '[', ']', '{', '}', '=', '==', '!=', '->', '#', '"', "'"];
  if (['c', 'h', 'cpp', 'cc', 'cxx', 'hpp'].includes(ext)) {
    return ['Tab', '{', '}', '(', ')', '[', ']', ';', '->', '::', '*', '&', '=', '//', '"'];
  }
  if (['html', 'htm', 'xml', 'svg'].includes(ext)) {
    return ['Tab', '<', '>', '/', '=', '"', '-', '!', '{', '}', ':', ';'];
  }
  if (ext === 'css') return ['Tab', '{', '}', ':', ';', '.', '#', '-', '(', ')', '%', '!'];
  if (['js', 'jsx', 'ts', 'tsx', 'mjs'].includes(ext)) {
    return ['Tab', '{', '}', '(', ')', '[', ']', ';', '=>', '===', '?', ':', '`', "'", '"'];
  }
  if (ext === 'sql') return ['Tab', '(', ')', ';', '*', '=', "'", ',', '.', '--'];
  return ['Tab', '{', '}', '(', ')', '[', ']', ';', '=', '"', "'", '/', '->'];
}

interface CodeEditorPaneProps {
  filePath: string;
  content: string;
  allTabs: { path: string; content: string }[];
  settings: AppSettings;
  diagnostics: DiagnosticItem[];
  breakpoints: number[];
  pausedLine: number | null;
  jumpToLine: { line: number; nonce: number } | null;
  onChange: (value: string) => void;
  onSave: () => void;
  onToggleBreakpoint: (line: number) => void;
  onGoToDefinition?: (symbolName: string) => void;
  onCursorChange?: (line: number, col: number, word?: string) => void;
}

// Touch symbols adapt per active file language via symbolsForFile()

export function CodeEditorPane({
  filePath,
  content,
  allTabs,
  settings,
  diagnostics,
  breakpoints,
  pausedLine,
  jumpToLine,
  onChange,
  onSave,
  onToggleBreakpoint,
  onGoToDefinition,
  onCursorChange,
}: CodeEditorPaneProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const onChangeRef = useRef(onChange);
  const onSaveRef = useRef(onSave);
  const onToggleBpRef = useRef(onToggleBreakpoint);
  const onGoToDefRef = useRef(onGoToDefinition);
  const onCursorRef = useRef(onCursorChange);
  const filePathRef = useRef(filePath);
  const allTabsRef = useRef(allTabs);
  const suppressExternalRef = useRef(false);

  onChangeRef.current = onChange;
  onSaveRef.current = onSave;
  onToggleBpRef.current = onToggleBreakpoint;
  onGoToDefRef.current = onGoToDefinition;
  onCursorRef.current = onCursorChange;
  filePathRef.current = filePath;
  allTabsRef.current = allTabs;

  const langComp = useMemo(() => new Compartment(), []);
  const themeComp = useMemo(() => new Compartment(), []);
  const wrapComp = useMemo(() => new Compartment(), []);
  const gutterComp = useMemo(() => new Compartment(), []);
  const tabComp = useMemo(() => new Compartment(), []);

  const breakpointField = useMemo(
    () =>
      StateField.define<RangeSet<GutterMarker>>({
        create: () => RangeSet.empty,
        update(set, tr) {
          let next = set.map(tr.changes);
          for (const e of tr.effects) {
            if (e.is(toggleBreakpointEffect)) {
              next = next.update({
                filter: (from) => from !== e.value.pos,
                add: e.value.on ? [bpMarker.range(e.value.pos)] : [],
              });
            } else if (e.is(setBreakpointsEffect)) {
              const ranges = e.value
                .filter((ln) => ln >= 1 && ln <= tr.state.doc.lines)
                .map((ln) => bpMarker.range(tr.state.doc.line(ln).from))
                .sort((a, b) => a.from - b.from);
              next = RangeSet.of(ranges, true);
            }
          }
          return next;
        },
      }),
    []
  );

  // Initialize CodeMirror 6 instance once
  useEffect(() => {
    if (!hostRef.current) return;
    const isDark = settings.theme === 'dark';

    const bpGutter = gutter({
      class: 'cm-breakpoint-gutter',
      markers: (v) => v.state.field(breakpointField),
      initialSpacer: () => bpMarker,
      domEventHandlers: {
        mousedown(view, line) {
          const ln = view.state.doc.lineAt(line.from).number;
          onToggleBpRef.current(ln);
          return true;
        },
      },
    });

    const state = EditorState.create({
      doc: content,
      extensions: [
        breakpointField,
        bpGutter,
        pausedLineField,
        gutterComp.of(settings.lineNumbers ? lineNumbers() : []),
        highlightActiveLineGutter(),
        highlightActiveLine(),
        history(),
        foldGutter(),
        drawSelection(),
        dropCursor(),
        EditorState.allowMultipleSelections.of(true),
        indentOnInput(),
        bracketMatching(),
        closeBrackets(),
        autocompletion({
          override: [
            buildOfflineCompletionSource(
              () => filePathRef.current,
              () => allTabsRef.current
            ),
          ],
          activateOnTyping: true,
        }),
        hoverTooltip((view, pos) => {
          const wordRange = view.state.wordAt(pos);
          if (!wordRange) return null;
          const word = view.state.sliceDoc(wordRange.from, wordRange.to);
          const doc = lookupOfflineDoc(word, filePathRef.current, allTabsRef.current);
          if (!doc) return null;
          return {
            pos: wordRange.from,
            end: wordRange.to,
            above: true,
            create() {
              const dom = document.createElement('div');
              dom.className = 'max-w-xs rounded border border-line bg-surface px-2.5 py-2 text-xs shadow-lg';
              const title = document.createElement('div');
              title.className = 'font-semibold text-ink';
              title.textContent = doc.title;
              const detail = document.createElement('div');
              detail.className = 'mt-0.5 font-mono text-[11px] text-accent';
              detail.textContent = doc.detail;
              const body = document.createElement('div');
              body.className = 'mt-1 text-muted';
              body.textContent = doc.body;
              dom.append(title, detail, body);
              return { dom };
            },
          };
        }),
        rectangularSelection(),
        crosshairCursor(),
        highlightSelectionMatches(),
        tabComp.of(EditorState.tabSize.of(settings.tabSize)),
        wrapComp.of(settings.wordWrap ? EditorView.lineWrapping : []),
        langComp.of([]),
        themeComp.of([
          syntaxHighlighting(buildHighlightStyle(isDark)),
          EditorView.theme(
            {
              '&': { fontSize: `${settings.fontSize}px`, height: '100%' },
              '.cm-content': { caretColor: 'var(--accent)', padding: '10px 0' },
              '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection': {
                backgroundColor: 'var(--accent-soft)',
              },
              '.cm-panels': {
                backgroundColor: 'var(--bg-surface)',
                color: 'var(--text-ink)',
                borderTop: '1px solid var(--border-line)',
                borderBottom: '1px solid var(--border-line)',
              },
              '.cm-textfield': {
                backgroundColor: 'var(--bg-inset)',
                color: 'var(--text-ink)',
                border: '1px solid var(--border-line)',
                borderRadius: '4px',
              },
              '.cm-button': {
                backgroundImage: 'none',
                backgroundColor: 'var(--bg-elevated)',
                color: 'var(--text-ink)',
                border: '1px solid var(--border-line)',
                borderRadius: '4px',
              },
            },
            { dark: isDark }
          ),
        ]),
        keymap.of([
          {
            key: 'Mod-s',
            run: () => {
              onSaveRef.current();
              return true;
            },
          },
          {
            key: 'F12',
            run: (v) => {
              const wr = v.state.wordAt(v.state.selection.main.head);
              if (wr && onGoToDefRef.current) {
                onGoToDefRef.current(v.state.sliceDoc(wr.from, wr.to));
                return true;
              }
              return false;
            },
          },
          ...closeBracketsKeymap,
          ...defaultKeymap,
          ...searchKeymap,
          ...historyKeymap,
          ...foldKeymap,
          ...completionKeymap,
          indentWithTab,
        ]),
        EditorView.updateListener.of((update) => {
          if (update.docChanged && !suppressExternalRef.current) {
            onChangeRef.current(update.state.doc.toString());
          }
          if (update.selectionSet && onCursorRef.current) {
            const head = update.state.selection.main.head;
            const line = update.state.doc.lineAt(head);
            const wr = update.state.wordAt(head);
            const word = wr ? update.state.sliceDoc(wr.from, wr.to) : undefined;
            onCursorRef.current(line.number, head - line.from + 1, word);
          }
        }),
      ],
    });

    const view = new EditorView({ state, parent: hostRef.current });
    viewRef.current = view;
    return () => {
      view.destroy();
      viewRef.current = null;
    };
  }, []);

  // Sync external document content (tab switch / reload)
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const current = view.state.doc.toString();
    if (current !== content) {
      suppressExternalRef.current = true;
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: content },
      });
      suppressExternalRef.current = false;
    }
  }, [content, filePath]);

  // Reconfigure language on file change (lazy-loaded on demand)
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    let cancelled = false;
    loadLanguageExtension(filePath)
      .then((ext) => {
        if (!cancelled && viewRef.current === view) {
          view.dispatch({ effects: langComp.reconfigure(ext) });
        }
      })
      .catch(() => {
        // graceful fallback to plain text highlighting
      });
    return () => {
      cancelled = true;
    };
  }, [filePath, langComp]);

  // Reconfigure theme / font / wrap / line numbers
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const isDark = settings.theme === 'dark';
    view.dispatch({
      effects: [
        wrapComp.reconfigure(settings.wordWrap ? EditorView.lineWrapping : []),
        gutterComp.reconfigure(settings.lineNumbers ? lineNumbers() : []),
        tabComp.reconfigure(EditorState.tabSize.of(settings.tabSize)),
        themeComp.reconfigure([
          syntaxHighlighting(buildHighlightStyle(isDark)),
          EditorView.theme(
            {
              '&': { fontSize: `${settings.fontSize}px`, height: '100%' },
              '.cm-content': { caretColor: 'var(--accent)', padding: '10px 0' },
              '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection': {
                backgroundColor: 'var(--accent-soft)',
              },
              '.cm-panels': {
                backgroundColor: 'var(--bg-surface)',
                color: 'var(--text-ink)',
                borderTop: '1px solid var(--border-line)',
                borderBottom: '1px solid var(--border-line)',
              },
              '.cm-textfield': {
                backgroundColor: 'var(--bg-inset)',
                color: 'var(--text-ink)',
                border: '1px solid var(--border-line)',
                borderRadius: '4px',
              },
              '.cm-button': {
                backgroundImage: 'none',
                backgroundColor: 'var(--bg-elevated)',
                color: 'var(--text-ink)',
                border: '1px solid var(--border-line)',
                borderRadius: '4px',
              },
            },
            { dark: isDark }
          ),
        ]),
      ],
    });
  }, [settings.theme, settings.fontSize, settings.wordWrap, settings.lineNumbers, settings.tabSize, themeComp, wrapComp, gutterComp, tabComp]);

  // Sync breakpoints
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({ effects: setBreakpointsEffect.of(breakpoints) });
  }, [breakpoints, filePath, content]);

  // Sync paused debug line
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({ effects: setPausedLineEffect.of(pausedLine) });
    if (pausedLine && pausedLine >= 1 && pausedLine <= view.state.doc.lines) {
      const pos = view.state.doc.line(pausedLine).from;
      view.dispatch({ effects: EditorView.scrollIntoView(pos, { y: 'center' }) });
    }
  }, [pausedLine, filePath]);

  // Smooth jump from Outline / Go-to-Definition / References
  useEffect(() => {
    const view = viewRef.current;
    if (!view || !jumpToLine) return;
    const clamped = Math.max(1, Math.min(jumpToLine.line, view.state.doc.lines));
    const lineObj = view.state.doc.line(clamped);
    view.dispatch({
      selection: { anchor: lineObj.from },
      effects: EditorView.scrollIntoView(lineObj.from, { y: 'center' }),
    });
    view.focus();
  }, [jumpToLine?.nonce]);

  // Sync live compiler diagnostics into CodeMirror squiggles
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const baseName = filePath.split('/').pop() || filePath;
    const relevant = diagnostics.filter(
      (d) => d.file === filePath || d.file === baseName || filePath.endsWith(`/${d.file}`)
    );
    const cmDiags: CmDiagnostic[] = relevant
      .filter((d) => d.line >= 1 && d.line <= view.state.doc.lines)
      .map((d) => {
        const line = view.state.doc.line(d.line);
        const from = Math.min(line.to, line.from + Math.max(0, d.column - 1));
        const to = Math.max(from, line.to);
        return {
          from,
          to,
          severity: d.severity,
          message: d.message,
          source: d.source,
        };
      });
    view.dispatch(setDiagnostics(view.state, cmDiags));
  }, [diagnostics, filePath, content]);

  const insertToken = (token: string) => {
    const view = viewRef.current;
    if (!view) return;
    const insert = token === 'Tab' ? ' '.repeat(settings.tabSize) : token;
    const { from, to } = view.state.selection.main;
    view.dispatch({
      changes: { from, to, insert },
      selection: { anchor: from + insert.length },
    });
    view.focus();
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-inset">
      <div ref={hostRef} className="min-h-0 flex-1 overflow-hidden" />
      {/* Language-adapted mobile symbol bar */}
      <div
        role="toolbar"
        aria-label="Code symbols"
        className="flex shrink-0 items-center gap-1 overflow-x-auto border-t border-line bg-surface px-2 py-1"
      >
        {symbolsForFile(filePath).map((k) => (
          <button
            key={k}
            type="button"
            aria-label={k === 'Tab' ? 'Insert tab indentation' : `Insert ${k}`}
            onClick={() => insertToken(k)}
            className="min-h-[44px] min-w-[44px] shrink-0 rounded-md border border-line bg-elevated px-2.5 font-mono text-sm text-ink hover:border-accent hover:text-accent-text active:scale-95"
          >
            {k}
          </button>
        ))}
        <span className="mx-1 h-6 w-px shrink-0 bg-line" aria-hidden="true" />
        <button
          type="button"
          onClick={() => viewRef.current && undo(viewRef.current)}
          className="min-h-[44px] shrink-0 rounded-md border border-line bg-elevated px-3 text-xs font-medium text-muted hover:text-ink"
        >
          Undo
        </button>
        <button
          type="button"
          onClick={() => viewRef.current && redo(viewRef.current)}
          className="min-h-[44px] shrink-0 rounded-md border border-line bg-elevated px-3 text-xs font-medium text-muted hover:text-ink"
        >
          Redo
        </button>
        <button
          type="button"
          onClick={() => viewRef.current && openSearchPanel(viewRef.current)}
          className="min-h-[44px] shrink-0 rounded-md border border-line bg-elevated px-3 text-xs font-medium text-muted hover:text-ink"
        >
          Find
        </button>
      </div>
    </div>
  );
}
