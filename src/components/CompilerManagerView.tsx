import { Fragment, useMemo, useState } from 'react';
import { CheckCircle2, Plus, RefreshCw, Search, Trash2, XCircle } from 'lucide-react';
import type {
  BuildToolInfo,
  LanguageCategory,
  PluginManifest,
  ToolchainInfo,
} from '../../shared/types';
import { api } from '../lib/api';

interface CompilerManagerViewProps {
  toolchains: ToolchainInfo[];
  buildTools: BuildToolInfo[];
  plugins: PluginManifest[];
  onRefresh: () => Promise<void>;
  onRunTests: () => Promise<void>;
  onNotify: (msg: string, tone?: 'ok' | 'err' | 'info') => void;
}

const CATEGORIES: ('All' | LanguageCategory)[] = [
  'All',
  'Systems',
  'Application',
  'Web',
  'Data & Scientific',
  'Additional',
];

const SAMPLE_PLUGIN_JSON = `{
  "name": "Zig ARM64 Toolchain Pack",
  "version": "0.13.0",
  "language": "Zig",
  "category": "Systems",
  "supportedArchitectures": ["arm64-v8a", "x86_64"],
  "extensions": [".zig"],
  "dependencies": [],
  "installCommand": "tar -xf zig-linux-aarch64-0.13.0.tar.xz",
  "buildCommand": "zig build-exe {entry}",
  "runCommand": "{out}",
  "features": ["syntax", "compile", "execute"],
  "minAndroidApi": 29
}`;

export function CompilerManagerView({
  toolchains,
  buildTools,
  plugins,
  onRefresh,
  onRunTests,
  onNotify,
}: CompilerManagerViewProps) {
  const [category, setCategory] = useState<'All' | LanguageCategory>('All');
  const [statusFilter, setStatusFilter] = useState<'all' | 'installed' | 'missing'>('all');
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [showPluginForm, setShowPluginForm] = useState(false);
  const [pluginJson, setPluginJson] = useState(SAMPLE_PLUGIN_JSON);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return toolchains.filter((t) => {
      if (category !== 'All' && t.category !== category) return false;
      if (statusFilter === 'installed' && t.status === 'not_installed') return false;
      if (statusFilter === 'missing' && t.status !== 'not_installed') return false;
      if (q && !`${t.name} ${t.language} ${t.binary} ${t.extensions.join(' ')}`.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [toolchains, category, statusFilter, query]);

  const installedCount = toolchains.filter((t) => t.status !== 'not_installed').length;
  const verifiedCount = toolchains.filter((t) => t.status === 'verified').length;

  const handleInstallPlugin = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const parsed = JSON.parse(pluginJson);
      await api.installPlugin(parsed);
      await onRefresh();
      setShowPluginForm(false);
      onNotify(`Registered plugin "${parsed.name}" (never auto-executed)`, 'ok');
    } catch (err: any) {
      onNotify(err.message, 'err');
    }
  };

  return (
    <div className="mx-auto flex w-full max-w-[1360px] flex-col gap-6 p-4 sm:p-6">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line pb-4">
        <div>
          <h1 className="text-xl font-semibold text-ink">Compiler Manager & Language Registry</h1>
          <p className="text-xs text-subtle tabular-nums">
            {installedCount} of {toolchains.length} detected on host · {verifiedCount} verified · Truthful host probing with zero simulated support.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setShowPluginForm((v) => !v)}
            className="flex min-h-[38px] items-center gap-1.5 rounded border border-line bg-surface px-3 text-xs font-medium text-ink hover:bg-elevated"
          >
            <Plus className="h-3.5 w-3.5" />
            Install Plugin
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              try {
                await onRefresh();
                onNotify('Host toolchains re-probed', 'ok');
              } finally {
                setBusy(false);
              }
            }}
            className="flex min-h-[38px] items-center gap-1.5 rounded border border-line bg-surface px-3 text-xs font-medium text-ink hover:bg-elevated disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${busy ? 'animate-spin' : ''}`} />
            Re-probe Host
          </button>
          <button
            type="button"
            disabled={testing}
            onClick={async () => {
              setTesting(true);
              try {
                await onRunTests();
              } finally {
                setTesting(false);
              }
            }}
            className="flex min-h-[38px] items-center gap-1.5 rounded bg-accent px-3.5 text-xs font-medium text-white hover:bg-accent-hover disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${testing ? 'animate-spin' : ''}`} />
            {testing ? 'Testing...' : 'Verify Installed'}
          </button>
        </div>
      </div>

      {/* Plugin Manifest Installer */}
      {showPluginForm && (
        <form onSubmit={handleInstallPlugin} className="flex flex-col gap-3 rounded-lg border border-line bg-surface p-4">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-ink">Register Toolchain Plugin Manifest</h2>
              <p className="text-xs text-subtle">
                Manifests are schema-validated and checked for 64-hex SHA-256 digests when supplied. Plugin code is never auto-executed.
              </p>
            </div>
            <button type="button" onClick={() => setShowPluginForm(false)} className="text-xs text-muted hover:text-ink">
              Close
            </button>
          </div>
          <textarea
            rows={10}
            value={pluginJson}
            onChange={(e) => setPluginJson(e.target.value)}
            className="w-full rounded border border-line bg-inset p-3 font-mono text-xs text-ink"
          />
          <div className="flex justify-end">
            <button
              type="submit"
              className="min-h-[36px] rounded bg-accent px-4 text-xs font-medium text-white hover:bg-accent-hover"
            >
              Validate & Register
            </button>
          </div>
        </form>
      )}

      {/* Filter Bar */}
      <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex flex-wrap items-center gap-1 rounded-md bg-elevated p-1">
          {CATEGORIES.map((cat) => (
            <button
              key={cat}
              type="button"
              onClick={() => setCategory(cat)}
              className={`rounded px-2.5 py-1.5 text-xs font-medium transition-colors ${
                category === cat ? 'bg-surface text-ink' : 'text-muted hover:text-ink'
              }`}
            >
              {cat}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1 rounded-md bg-elevated p-1">
            {(
              [
                { id: 'all', label: 'All' },
                { id: 'installed', label: 'Installed' },
                { id: 'missing', label: 'Not Installed' },
              ] as const
            ).map((s) => (
              <button
                key={s.id}
                type="button"
                onClick={() => setStatusFilter(s.id)}
                className={`rounded px-2.5 py-1 text-xs font-medium ${
                  statusFilter === s.id ? 'bg-surface text-ink' : 'text-muted hover:text-ink'
                }`}
              >
                {s.label}
              </button>
            ))}
          </div>
          <div className="flex items-center gap-2 rounded border border-line bg-surface px-2.5 py-1.5">
            <Search className="h-3.5 w-3.5 text-subtle" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Filter languages..."
              className="w-40 bg-transparent text-xs text-ink outline-none placeholder:text-subtle"
            />
          </div>
        </div>
      </div>

      {/* Language Toolchains Table */}
      <div className="overflow-x-auto rounded-lg border border-line bg-surface">
        <table className="w-full min-w-[720px] border-collapse text-left text-xs">
          <thead>
            <tr className="border-b border-line bg-elevated/40 text-muted">
              <th className="px-4 py-2.5 font-medium">Language</th>
              <th className="px-4 py-2.5 font-medium">Category</th>
              <th className="px-4 py-2.5 font-medium">Binary</th>
              <th className="px-4 py-2.5 font-medium">Status</th>
              <th className="px-4 py-2.5 font-medium">Version / Path</th>
              <th className="px-4 py-2.5 text-right font-medium">Details</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {filtered.map((t) => {
              const isOpen = expandedId === t.id;
              return (
                <Fragment key={t.id}>
                  <tr className="hover:bg-elevated/40">
                    <td className="px-4 py-3 font-medium text-ink">
                      {t.language}
                      <span className="ml-2 font-mono text-[11px] font-normal text-subtle">
                        {t.extensions.join(' ')}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-muted">{t.category}</td>
                    <td className="px-4 py-3 font-mono text-muted">{t.binary}</td>
                    <td className="px-4 py-3">
                      {t.status === 'verified' ? (
                        <span className="inline-flex items-center gap-1 text-emerald-600 dark:text-emerald-400">
                          <CheckCircle2 className="h-3.5 w-3.5" /> Verified
                        </span>
                      ) : t.status === 'installed' ? (
                        <span className="text-ink">Installed</span>
                      ) : (
                        <span className="inline-flex items-center gap-1 text-subtle">
                          <XCircle className="h-3.5 w-3.5" /> Not installed
                        </span>
                      )}
                    </td>
                    <td className="max-w-[260px] truncate px-4 py-3 font-mono text-[11px] text-subtle">
                      {t.version || t.resolvedPath || 'Awaiting toolchain pack'}
                    </td>
                    <td className="px-4 py-3 text-right">
                      <button
                        type="button"
                        onClick={() => setExpandedId(isOpen ? null : t.id)}
                        className="text-xs font-medium text-accent hover:underline"
                      >
                        {isOpen ? 'Hide' : 'Inspect'}
                      </button>
                    </td>
                  </tr>
                  {isOpen && (
                    <tr key={`${t.id}-detail`} className="bg-inset">
                      <td colSpan={6} className="px-4 py-3.5">
                        <div className="grid grid-cols-1 gap-3 text-xs sm:grid-cols-2 lg:grid-cols-3">
                          <div>
                            <div className="text-subtle">Runtime Model</div>
                            <div className="mt-0.5 text-ink">{t.runtimeType}</div>
                          </div>
                          <div>
                            <div className="text-subtle">Build Systems</div>
                            <div className="mt-0.5 text-ink">{t.buildSystems.join(', ')}</div>
                          </div>
                          <div>
                            <div className="text-subtle">Debugger Integration</div>
                            <div className="mt-0.5 text-ink">{t.debuggerSupport}</div>
                          </div>
                          <div>
                            <div className="text-subtle">Target Architectures</div>
                            <div className="mt-0.5 font-mono text-ink">{t.targetArch.join(', ')}</div>
                          </div>
                          <div>
                            <div className="text-subtle">Integrity Policy</div>
                            <div className="mt-0.5 text-ink">{t.sha256Policy}</div>
                          </div>
                          <div>
                            <div className="text-subtle">Android ARM64 Note</div>
                            <div className="mt-0.5 text-muted">{t.androidTargetNote}</div>
                          </div>
                          <div className="sm:col-span-2 lg:col-span-3">
                            <div className="text-subtle">Installation Recipe</div>
                            <div className="mt-0.5 font-mono text-[11px] text-ink">{t.installRecipe}</div>
                          </div>
                        </div>
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>

      {/* Build Systems Table */}
      <section className="flex flex-col gap-2">
        <h2 className="text-base font-semibold text-ink">Build Systems & Orchestrators</h2>
        <div className="overflow-x-auto rounded-lg border border-line bg-surface">
          <table className="w-full min-w-[600px] border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-line bg-elevated/40 text-muted">
                <th className="px-4 py-2 font-medium">Tool</th>
                <th className="px-4 py-2 font-medium">Status</th>
                <th className="px-4 py-2 font-medium">Version</th>
                <th className="px-4 py-2 font-medium">Purpose</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {buildTools.map((b) => (
                <tr key={b.id}>
                  <td className="px-4 py-2 font-medium text-ink">{b.name}</td>
                  <td className="px-4 py-2">
                    <span className={b.installed ? 'text-emerald-600 dark:text-emerald-400' : 'text-subtle'}>
                      {b.installed ? 'Installed' : 'Not installed'}
                    </span>
                  </td>
                  <td className="px-4 py-2 font-mono text-[11px] text-muted">{b.version || '—'}</td>
                  <td className="px-4 py-2 text-subtle">{b.purpose}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* Registered Plugins */}
      <section className="flex flex-col gap-2 pb-4">
        <h2 className="text-base font-semibold text-ink">Installed Plugins ({plugins.length})</h2>
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-3">
          {plugins.map((pl) => (
            <div key={pl.id} className="flex flex-col justify-between gap-2 rounded-lg border border-line bg-surface p-4">
              <div>
                <div className="flex items-start justify-between gap-2">
                  <div className="text-sm font-semibold text-ink">{pl.name}</div>
                  {pl.source === 'user' && (
                    <button
                      type="button"
                      onClick={async () => {
                        await api.removePlugin(pl.id);
                        await onRefresh();
                        onNotify(`Removed plugin ${pl.name}`, 'info');
                      }}
                      className="text-subtle hover:text-red-500"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
                <div className="mt-1 text-xs text-subtle">
                  {pl.language} · v{pl.version} · {pl.source}
                  {pl.verifiedHash ? ' · SHA-256 verified' : ''}
                </div>
                <div className="mt-2 font-mono text-[11px] text-muted">
                  arch: {pl.supportedArchitectures.join(', ')}
                </div>
                <div className="mt-1 text-[11px] text-subtle">
                  features: {pl.features.join(', ')}
                </div>
              </div>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
