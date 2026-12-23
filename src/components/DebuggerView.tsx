import { useEffect, useState } from 'react';
import {
  ArrowDownToLine,
  ArrowRight,
  ArrowUpFromLine,
  Bug,
  Play,
  Square,
  Trash2,
} from 'lucide-react';
import type {
  DebugFrame,
  DebugVariable,
  DebuggerToolInfo,
  ProjectSummary,
} from '../../shared/types';
import { api } from '../lib/api';

interface DebuggerViewProps {
  projects: ProjectSummary[];
  activeProjectId: string | null;
  debuggers: DebuggerToolInfo[];
  breakpoints: Record<string, number[]>;
  activeDebugId: string | null;
  debugStatus: 'idle' | 'running' | 'paused' | 'exited';
  pausedLocation: { file: string; line: number; function?: string } | null;
  frames: DebugFrame[];
  variables: DebugVariable[];
  consoleLines: string[];
  onStartDebug: (projectId: string, entryFile: string) => void;
  onSendDebugCmd: (cmd: Record<string, unknown>) => Promise<void>;
  onClearBreakpoint: (file: string, line: number) => void;
  onOpenFile: (projectId: string, file: string) => void;
}

export function DebuggerView({
  projects,
  activeProjectId,
  debuggers,
  breakpoints,
  activeDebugId,
  debugStatus,
  pausedLocation,
  frames,
  variables,
  consoleLines,
  onStartDebug,
  onSendDebugCmd,
  onClearBreakpoint,
  onOpenFile,
}: DebuggerViewProps) {
  const [selectedProject, setSelectedProject] = useState<string>(activeProjectId || 'python-analytics');
  const [entryFile, setEntryFile] = useState('main.py');
  const [pyFiles, setPyFiles] = useState<string[]>([]);
  const [watchExpr, setWatchExpr] = useState('');

  useEffect(() => {
    if (activeProjectId) setSelectedProject(activeProjectId);
  }, [activeProjectId]);

  useEffect(() => {
    if (!selectedProject) return;
    api
      .getProjectFiles(selectedProject)
      .then((res) => {
        const found: string[] = [];
        const walk = (nodes: typeof res.tree) => {
          for (const n of nodes) {
            if (n.type === 'file' && n.path.endsWith('.py')) found.push(n.path);
            if (n.children) walk(n.children);
          }
        };
        walk(res.tree);
        setPyFiles(found);
        if (found.length > 0 && !found.includes(entryFile)) {
          setEntryFile(found[0]);
        }
      })
      .catch(() => setPyFiles([]));
  }, [selectedProject]);

  const bpEntries = Object.entries(breakpoints).flatMap(([file, lines]) =>
    lines.map((line) => ({ file, line }))
  );

  return (
    <div className="mx-auto flex h-full w-full max-w-[1360px] flex-col gap-6 p-4 sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line pb-4">
        <div>
          <h1 className="text-xl font-semibold text-ink">Interactive Debugger</h1>
          <p className="text-xs text-subtle">
            Live Python 3 bdb debugging with breakpoints, step controls, stack frames, variables, and watch expressions.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <select
            value={selectedProject}
            onChange={(e) => setSelectedProject(e.target.value)}
            className="rounded border border-line bg-surface px-2.5 py-2 text-xs text-ink"
          >
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          <select
            value={entryFile}
            onChange={(e) => setEntryFile(e.target.value)}
            className="rounded border border-line bg-surface px-2.5 py-2 font-mono text-xs text-ink"
          >
            {pyFiles.length === 0 ? (
              <option value="main.py">No .py files</option>
            ) : (
              pyFiles.map((f) => (
                <option key={f} value={f}>
                  {f}
                </option>
              ))
            )}
          </select>
          <button
            type="button"
            disabled={pyFiles.length === 0}
            onClick={() => onStartDebug(selectedProject, entryFile)}
            className="flex min-h-[36px] items-center gap-1.5 rounded bg-accent px-3.5 text-xs font-medium text-white hover:bg-accent-hover disabled:opacity-50"
          >
            <Bug className="h-3.5 w-3.5" />
            Start Debug
          </button>
        </div>
      </div>

      {/* Step Controls Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-line bg-surface px-4 py-2.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            disabled={debugStatus !== 'paused'}
            onClick={() => onSendDebugCmd({ cmd: 'continue' })}
            className="flex min-h-[34px] items-center gap-1.5 rounded border border-line bg-elevated px-3 text-xs text-ink hover:border-accent disabled:opacity-40"
          >
            <Play className="h-3.5 w-3.5" />
            Continue
          </button>
          <button
            type="button"
            disabled={debugStatus !== 'paused'}
            onClick={() => onSendDebugCmd({ cmd: 'step_over' })}
            className="flex min-h-[34px] items-center gap-1.5 rounded border border-line bg-elevated px-3 text-xs text-ink hover:border-accent disabled:opacity-40"
          >
            <ArrowRight className="h-3.5 w-3.5" />
            Step Over
          </button>
          <button
            type="button"
            disabled={debugStatus !== 'paused'}
            onClick={() => onSendDebugCmd({ cmd: 'step_into' })}
            className="flex min-h-[34px] items-center gap-1.5 rounded border border-line bg-elevated px-3 text-xs text-ink hover:border-accent disabled:opacity-40"
          >
            <ArrowDownToLine className="h-3.5 w-3.5" />
            Step Into
          </button>
          <button
            type="button"
            disabled={debugStatus !== 'paused'}
            onClick={() => onSendDebugCmd({ cmd: 'step_out' })}
            className="flex min-h-[34px] items-center gap-1.5 rounded border border-line bg-elevated px-3 text-xs text-ink hover:border-accent disabled:opacity-40"
          >
            <ArrowUpFromLine className="h-3.5 w-3.5" />
            Step Out
          </button>
          <button
            type="button"
            disabled={!activeDebugId || debugStatus === 'exited' || debugStatus === 'idle'}
            onClick={() => onSendDebugCmd({ cmd: 'stop' })}
            className="flex min-h-[34px] items-center gap-1.5 rounded border border-line bg-elevated px-3 text-xs text-red-500 hover:border-red-500/60 disabled:opacity-40"
          >
            <Square className="h-3 w-3" />
            Stop
          </button>
        </div>

        <div className="font-mono text-xs text-muted">
          State: <span className="text-ink">{debugStatus}</span>
          {pausedLocation && (
            <span className="ml-2 text-amber-500">
              · {pausedLocation.file}:{pausedLocation.line} ({pausedLocation.function || 'module'})
            </span>
          )}
        </div>
      </div>

      {/* Main Inspector Grid */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        {/* Variables */}
        <section className="flex flex-col rounded-lg border border-line bg-surface lg:col-span-7">
          <div className="border-b border-line px-4 py-2.5 text-xs font-semibold text-ink">
            Variables ({variables.length})
          </div>
          <div className="max-h-72 overflow-auto">
            {variables.length === 0 ? (
              <p className="p-4 text-xs text-subtle">
                Start a Python debug session to inspect live local and global frame variables.
              </p>
            ) : (
              <table className="w-full border-collapse text-left font-mono text-xs">
                <thead>
                  <tr className="border-b border-line bg-elevated/40 text-muted">
                    <th className="px-3 py-2 font-medium">Name</th>
                    <th className="px-3 py-2 font-medium">Type</th>
                    <th className="px-3 py-2 font-medium">Scope</th>
                    <th className="px-3 py-2 font-medium">Value</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {variables.map((v, i) => (
                    <tr key={`${v.scope}-${v.name}-${i}`}>
                      <td className="px-3 py-1.5 font-medium text-ink">{v.name}</td>
                      <td className="px-3 py-1.5 text-amber-500">{v.type}</td>
                      <td className="px-3 py-1.5 text-subtle">{v.scope}</td>
                      <td className="max-w-[260px] truncate px-3 py-1.5 text-muted">{v.value}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </section>

        {/* Call stack & Breakpoints */}
        <div className="flex flex-col gap-4 lg:col-span-5">
          <section className="rounded-lg border border-line bg-surface">
            <div className="border-b border-line px-4 py-2.5 text-xs font-semibold text-ink">
              Call Stack ({frames.length})
            </div>
            <div className="max-h-36 divide-y divide-line overflow-auto">
              {frames.length === 0 ? (
                <p className="p-3 text-xs text-subtle">No active stack frames.</p>
              ) : (
                frames.map((f) => (
                  <button
                    key={`${f.index}-${f.file}-${f.line}`}
                    type="button"
                    onClick={() => onOpenFile(selectedProject, f.file)}
                    className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left font-mono text-xs hover:bg-elevated"
                  >
                    <span className="truncate text-ink">{f.function}</span>
                    <span className="shrink-0 text-subtle">
                      {f.file}:{f.line}
                    </span>
                  </button>
                ))
              )}
            </div>
          </section>

          <section className="rounded-lg border border-line bg-surface">
            <div className="border-b border-line px-4 py-2.5 text-xs font-semibold text-ink">
              Breakpoints ({bpEntries.length})
            </div>
            <div className="max-h-32 divide-y divide-line overflow-auto">
              {bpEntries.length === 0 ? (
                <p className="p-3 text-xs text-subtle">Click the left gutter in Editor to toggle line breakpoints.</p>
              ) : (
                bpEntries.map((bp) => (
                  <div key={`${bp.file}:${bp.line}`} className="flex items-center justify-between px-3 py-1.5 font-mono text-xs">
                    <span className="text-ink">
                      {bp.file}:{bp.line}
                    </span>
                    <button
                      type="button"
                      onClick={() => onClearBreakpoint(bp.file, bp.line)}
                      className="text-subtle hover:text-red-500"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ))
              )}
            </div>
          </section>
        </div>
      </div>

      {/* Watch Evaluator + Debug Console */}
      <section className="flex flex-col rounded-lg border border-line bg-surface">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-2">
          <span className="text-xs font-semibold text-ink">Watch Expressions & Debug Console</span>
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              if (!watchExpr.trim()) return;
              await onSendDebugCmd({ cmd: 'eval', expression: watchExpr.trim() });
              setWatchExpr('');
            }}
            className="flex items-center gap-2"
          >
            <input
              value={watchExpr}
              onChange={(e) => setWatchExpr(e.target.value)}
              disabled={debugStatus !== 'paused'}
              placeholder="Evaluate expression (e.g. len(samples))"
              className="w-56 rounded border border-line bg-inset px-2.5 py-1 font-mono text-xs text-ink disabled:opacity-50"
            />
            <button
              type="submit"
              disabled={debugStatus !== 'paused'}
              className="rounded bg-accent px-2.5 py-1 text-xs font-medium text-white disabled:opacity-40"
            >
              Eval
            </button>
          </form>
        </div>
        <pre className="max-h-48 overflow-auto whitespace-pre-wrap bg-inset p-3 font-mono text-xs leading-relaxed text-ink">
          {consoleLines.length === 0 ? (
            <span className="text-subtle">Debug output, exceptions, and watch evaluations appear here.</span>
          ) : (
            consoleLines.join('')
          )}
        </pre>
      </section>

      {/* Native Debugger Backend Availability */}
      <section className="flex flex-col gap-2">
        <h2 className="text-sm font-semibold text-ink">Debugger Backends</h2>
        <div className="overflow-x-auto rounded-lg border border-line bg-surface">
          <table className="w-full min-w-[600px] border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-line bg-elevated/40 text-muted">
                <th className="px-4 py-2 font-medium">Backend</th>
                <th className="px-4 py-2 font-medium">Languages</th>
                <th className="px-4 py-2 font-medium">Availability</th>
                <th className="px-4 py-2 font-medium">Notes</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {debuggers.map((d) => (
                <tr key={d.id}>
                  <td className="px-4 py-2.5 font-medium text-ink">{d.name}</td>
                  <td className="px-4 py-2.5 text-muted">{d.languages.join(', ')}</td>
                  <td className="px-4 py-2.5">
                    <span className={d.installed ? 'text-emerald-600 dark:text-emerald-400' : 'text-subtle'}>
                      {d.installed ? `Available (${d.mode})` : 'Not installed'}
                    </span>
                  </td>
                  <td className="px-4 py-2.5 text-subtle">{d.note}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
