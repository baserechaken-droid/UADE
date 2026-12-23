import { useState } from 'react';
import { ArrowRight, CheckCircle2, Play, Plus, RefreshCw, XCircle } from 'lucide-react';
import type {
  CompatibilityTestResult,
  NavSection,
  ProjectSummary,
  SystemMetrics,
  ToolchainInfo,
} from '../../shared/types';
import { api, type ProjectTemplateSummary } from '../lib/api';
import { formatBytes, formatRelativeTime } from '../lib/format';

interface HomeViewProps {
  system: SystemMetrics | null;
  projects: ProjectSummary[];
  templates: ProjectTemplateSummary[];
  toolchains: ToolchainInfo[];
  onOpenProject: (id: string, target?: NavSection) => void;
  onNavigate: (section: NavSection) => void;
  onProjectCreated: (id: string) => void;
  onToolchainsUpdated: (results: CompatibilityTestResult[]) => void;
  onNotify: (msg: string, tone?: 'ok' | 'err' | 'info') => void;
}

export function HomeView({
  projects,
  templates,
  toolchains,
  onOpenProject,
  onNavigate,
  onProjectCreated,
  onToolchainsUpdated,
  onNotify,
}: HomeViewProps) {
  const [testing, setTesting] = useState(false);
  const [matrix, setMatrix] = useState<CompatibilityTestResult[]>([]);
  const [creatingTpl, setCreatingTpl] = useState<string | null>(null);

  const installedLanguages = toolchains.filter((t) => t.status !== 'not_installed');
  const starterProject =
    projects.find((p) => p.id === 'python-analytics') ||
    projects.find((p) => p.id === 'hello-c') ||
    projects[0] ||
    null;

  const runSelfTests = async () => {
    setTesting(true);
    try {
      const res = await api.testToolchains();
      setMatrix(res.results);
      onToolchainsUpdated(res.results);
      const passed = res.results.filter((r) => r.status === 'pass').length;
      const failed = res.results.filter((r) => r.status === 'fail').length;
      onNotify(`Self-test finished: ${passed} passed, ${failed} failed`, failed > 0 ? 'err' : 'ok');
    } catch (err: any) {
      onNotify(err.message, 'err');
    } finally {
      setTesting(false);
    }
  };

  const quickCreate = async (tpl: ProjectTemplateSummary) => {
    setCreatingTpl(tpl.id);
    try {
      const suffix = Math.floor(Date.now() / 1000).toString().slice(-4);
      const created = await api.createProject({
        name: `${tpl.id}-${suffix}`,
        templateId: tpl.id,
      });
      onNotify(`Created ${tpl.name}`, 'ok');
      onProjectCreated(created.id);
    } catch (err: any) {
      onNotify(err.message, 'err');
    } finally {
      setCreatingTpl(null);
    }
  };

  return (
    <div className="mx-auto flex w-full max-w-5xl flex-col gap-8 p-4 sm:p-6">
      {/* Focused Quick-Start Header (first program in under a minute) */}
      <section className="flex flex-col justify-between gap-4 border-b border-line pb-6 sm:flex-row sm:items-center">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-ink sm:text-2xl [text-wrap:balance]">
            Open a project and run code
          </h1>
          <p className="mt-1 text-sm text-muted">
            {installedLanguages.length} runtimes ready on this host. Tap a project or start from a template below.
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {starterProject && (
            <button
              type="button"
              onClick={() => onOpenProject(starterProject.id, 'editor')}
              className="inline-flex min-h-[48px] items-center gap-2 rounded-lg bg-accent px-5 text-sm font-semibold text-accent-ink hover:bg-accent-hover"
            >
              <Play className="h-4 w-4" aria-hidden="true" />
              Open {starterProject.name}
            </button>
          )}
          <button
            type="button"
            onClick={() => onNavigate('projects')}
            className="inline-flex min-h-[48px] items-center gap-2 rounded-lg border border-line bg-surface px-4 text-sm font-medium text-ink hover:border-accent"
          >
            <Plus className="h-4 w-4" aria-hidden="true" />
            New project
          </button>
        </div>
      </section>

      {/* Recent Projects */}
      <section className="flex flex-col gap-3">
        <div className="flex items-center justify-between gap-4">
          <h2 className="text-base font-semibold text-ink">Recent projects</h2>
          <button
            type="button"
            onClick={() => onNavigate('projects')}
            className="inline-flex min-h-[40px] items-center gap-1 text-sm font-medium text-accent-text hover:underline"
          >
            All projects <ArrowRight className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        <div className="overflow-hidden rounded-xl border border-line bg-surface">
          {projects.length === 0 ? (
            <p className="p-6 text-sm text-muted">No projects yet. Choose a template below to create your first file.</p>
          ) : (
            projects.slice(0, 6).map((p, idx) => (
              <div
                key={p.id}
                className={`flex items-center justify-between gap-3 px-4 py-3 ${
                  idx > 0 ? 'border-t border-line' : ''
                } hover:bg-elevated/60`}
              >
                <button
                  type="button"
                  onClick={() => onOpenProject(p.id, 'editor')}
                  className="min-w-0 flex-1 text-left"
                >
                  <div className="flex flex-wrap items-center gap-x-2 text-sm">
                    <span className="truncate font-semibold text-ink">{p.name}</span>
                    <span className="text-subtle" aria-hidden="true">·</span>
                    <span className="text-muted">{p.language}</span>
                    {p.isScaffoldOnly && (
                      <>
                        <span className="text-subtle" aria-hidden="true">·</span>
                        <span className="text-warn">Not runnable on host</span>
                      </>
                    )}
                  </div>
                  <div className="mt-0.5 truncate text-xs text-subtle tabular-nums">
                    {p.fileCount} files · {formatBytes(p.sizeBytes)} · {formatRelativeTime(p.updatedAt)}
                  </div>
                </button>
                <button
                  type="button"
                  onClick={() => onOpenProject(p.id, 'editor')}
                  aria-label={`Open ${p.name}`}
                  className="inline-flex min-h-[44px] shrink-0 items-center gap-1.5 rounded-lg border border-line bg-elevated px-3.5 text-sm font-medium text-ink hover:border-accent"
                >
                  <Play className="h-3.5 w-3.5" aria-hidden="true" />
                  Open
                </button>
              </div>
            ))
          )}
        </div>
      </section>

      {/* Templates */}
      <section className="flex flex-col gap-3">
        <h2 className="text-base font-semibold text-ink">Start from a template</h2>
        <div className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-surface">
          {templates.slice(0, 6).map((tpl) => (
            <div key={tpl.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2 text-sm">
                  <span className="font-semibold text-ink">{tpl.name}</span>
                  <span className="text-subtle" aria-hidden="true">·</span>
                  <span className="text-muted">{tpl.language}</span>
                  {tpl.isScaffoldOnly && (
                    <span className="text-xs text-warn">Scaffold only</span>
                  )}
                </div>
                <p className="mt-0.5 text-xs text-subtle">{tpl.entryFile}</p>
              </div>
              <button
                type="button"
                disabled={creatingTpl === tpl.id}
                onClick={() => quickCreate(tpl)}
                className="min-h-[44px] shrink-0 rounded-lg border border-line bg-elevated px-4 text-sm font-medium text-ink hover:border-accent disabled:opacity-50"
              >
                {creatingTpl === tpl.id ? 'Creating…' : 'Create'}
              </button>
            </div>
          ))}
        </div>
      </section>

      {/* Runtime availability table (honest host capability status) */}
      <section className="flex flex-col gap-3 pb-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-ink">Language support on this host</h2>
            <p className="text-xs text-muted">
              Only languages verified by a real compile-and-run check are marked Verified.
            </p>
          </div>
          <button
            type="button"
            onClick={runSelfTests}
            disabled={testing}
            className="inline-flex min-h-[44px] items-center gap-2 rounded-lg border border-line bg-surface px-4 text-sm font-medium text-ink hover:border-accent disabled:opacity-50"
          >
            <RefreshCw className={`h-4 w-4 ${testing ? 'animate-spin' : ''}`} aria-hidden="true" />
            {testing ? 'Checking…' : 'Verify runtimes'}
          </button>
        </div>

        <div className="overflow-x-auto rounded-xl border border-line bg-surface">
          <table className="w-full min-w-[520px] border-collapse text-left text-sm">
            <thead>
              <tr className="border-b border-line bg-elevated/60 text-xs text-muted">
                <th className="px-4 py-2.5 font-medium">Language</th>
                <th className="px-4 py-2.5 font-medium">Status</th>
                <th className="px-4 py-2.5 text-right font-medium">Time</th>
                <th className="px-4 py-2.5 font-medium">Detail</th>
              </tr>
            </thead>
            <tbody>
              {(matrix.length > 0
                ? matrix.slice(0, 14)
                : [...installedLanguages, ...toolchains.filter((t) => t.status === 'not_installed').slice(0, 6)]
              ).map((item) => {
                const isTestRow = 'outputPreview' in item;
                const key = isTestRow ? item.toolchainId : item.id;
                const lang = item.language;
                const status = isTestRow
                  ? item.status
                  : item.status === 'verified'
                    ? 'pass'
                    : item.status === 'installed'
                      ? 'installed'
                      : 'skipped';
                const ms = isTestRow ? item.durationMs : item.lastTestMs;
                const note = isTestRow
                  ? item.message
                  : item.status === 'not_installed'
                    ? 'Unavailable on this host (edit & syntax only)'
                    : item.version || 'Detected on host';
                return (
                  <tr key={key} className="border-t border-line first:border-t-0">
                    <td className="px-4 py-2.5 font-medium text-ink">{lang}</td>
                    <td className="px-4 py-2.5 text-xs font-medium">
                      {status === 'pass' ? (
                        <span className="inline-flex items-center gap-1.5 text-ok">
                          <CheckCircle2 className="h-4 w-4" aria-hidden="true" /> Verified
                        </span>
                      ) : status === 'fail' ? (
                        <span className="inline-flex items-center gap-1.5 text-err">
                          <XCircle className="h-4 w-4" aria-hidden="true" /> Failed
                        </span>
                      ) : status === 'installed' ? (
                        <span className="text-muted">Installed</span>
                      ) : (
                        <span className="text-subtle">Not installed</span>
                      )}
                    </td>
                    <td className="px-4 py-2.5 text-right font-mono text-xs tabular-nums text-muted">
                      {ms !== undefined ? `${ms} ms` : '—'}
                    </td>
                    <td className="max-w-[260px] truncate px-4 py-2.5 text-xs text-subtle">{note}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
