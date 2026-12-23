import { useEffect, useState } from 'react';
import { Package, Plus, Trash2 } from 'lucide-react';
import type { PackagesOverview, ProjectSummary } from '../../shared/types';
import { api } from '../lib/api';
import { formatBytes } from '../lib/format';

interface PackageManagerViewProps {
  projects: ProjectSummary[];
  activeProjectId: string | null;
  onNotify: (msg: string, tone?: 'ok' | 'err' | 'info') => void;
}

export function PackageManagerView({ projects, activeProjectId, onNotify }: PackageManagerViewProps) {
  const [selectedProject, setSelectedProject] = useState<string>(activeProjectId || 'typescript-cli');
  const [data, setData] = useState<PackagesOverview | null>(null);
  const [npmPkg, setNpmPkg] = useState('');
  const [installing, setInstalling] = useState(false);

  const [cacheName, setCacheName] = useState('');
  const [cacheVersion, setCacheVersion] = useState('1.0.0');
  const [cachePayload, setCachePayload] = useState('');

  const load = async (pid: string) => {
    try {
      const res = await api.getPackages(pid);
      setData(res);
    } catch (err: any) {
      onNotify(err.message, 'err');
    }
  };

  useEffect(() => {
    if (activeProjectId && activeProjectId !== selectedProject) {
      setSelectedProject(activeProjectId);
    }
  }, [activeProjectId]);

  useEffect(() => {
    if (selectedProject) load(selectedProject);
  }, [selectedProject]);

  const handleNpmInstall = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!npmPkg.trim()) return;
    setInstalling(true);
    try {
      const res = await api.npmInstall(selectedProject, npmPkg.trim());
      if (res.ok) {
        onNotify(`Installed ${npmPkg} (${res.durationMs} ms)`, 'ok');
        setNpmPkg('');
        await load(selectedProject);
      } else {
        onNotify(res.stderr.slice(0, 140) || 'npm install failed (check network/registry access)', 'err');
      }
    } catch (err: any) {
      onNotify(err.message, 'err');
    } finally {
      setInstalling(false);
    }
  };

  const handleCacheAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!cacheName.trim() || !cachePayload.trim()) return;
    try {
      const rec = await api.cachePackage({
        name: cacheName.trim(),
        version: cacheVersion.trim() || '1.0.0',
        payload: cachePayload,
      });
      setCacheName('');
      setCachePayload('');
      await load(selectedProject);
      onNotify(`Cached ${rec.name}@${rec.version} (SHA-256 ${rec.sha256.slice(0, 12)}...)`, 'ok');
    } catch (err: any) {
      onNotify(err.message, 'err');
    }
  };

  return (
    <div className="mx-auto flex w-full max-w-[1280px] flex-col gap-6 p-4 sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line pb-4">
        <div>
          <h1 className="text-xl font-semibold text-ink">Package Manager</h1>
          <p className="text-xs text-subtle">
            Unified workspace dependency inspector, safe npm installation (--ignore-scripts), Python stdlib check, and offline SHA-256 cache.
          </p>
        </div>
        <select
          value={selectedProject}
          onChange={(e) => setSelectedProject(e.target.value)}
          className="rounded border border-line bg-surface px-3 py-2 text-xs text-ink"
        >
          {projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
      </div>

      {/* Manager availability strip */}
      <section className="grid grid-cols-1 gap-px overflow-hidden rounded-lg border border-line bg-line sm:grid-cols-3">
        <div className="bg-surface p-4">
          <div className="text-xs text-muted">npm (Node.js)</div>
          <div className="mt-1 font-mono text-base font-semibold text-ink">
            {data?.npmAvailable ? `v${data.npmVersion}` : 'Not installed'}
          </div>
          <div className="mt-0.5 text-xs text-subtle">Installs confined to selected project</div>
        </div>
        <div className="bg-surface p-4">
          <div className="text-xs text-muted">pip3 (Python)</div>
          <div className="mt-1 font-mono text-base font-semibold text-ink">
            {data?.pipAvailable ? data.pipVersion : 'Not installed'}
          </div>
          <div className="mt-0.5 text-xs text-subtle">Python stdlib modules available offline</div>
        </div>
        <div className="bg-surface p-4">
          <div className="text-xs text-muted">Offline Cache</div>
          <div className="mt-1 font-mono text-base font-semibold tabular-nums text-ink">
            {data?.cachedArtifacts.length ?? 0} verified
          </div>
          <div className="mt-0.5 truncate font-mono text-[11px] text-subtle">{data?.cacheDir || '.uade-state/cache'}</div>
        </div>
      </section>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        {/* npm Dependencies */}
        <section className="flex flex-col gap-3 rounded-lg border border-line bg-surface p-4">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-ink">Project npm Dependencies</h2>
            <span className="text-xs text-subtle">{selectedProject}/package.json</span>
          </div>

          <form onSubmit={handleNpmInstall} className="flex items-center gap-2">
            <input
              value={npmPkg}
              onChange={(e) => setNpmPkg(e.target.value)}
              placeholder="Package name (e.g. zod)"
              className="min-w-0 flex-1 rounded border border-line bg-inset px-3 py-2 font-mono text-xs text-ink"
            />
            <button
              type="submit"
              disabled={installing || !data?.npmAvailable}
              className="min-h-[36px] shrink-0 rounded bg-accent px-3.5 text-xs font-medium text-white hover:bg-accent-hover disabled:opacity-50"
            >
              {installing ? 'Installing...' : 'Install'}
            </button>
          </form>

          <div className="divide-y divide-line rounded border border-line bg-inset">
            {!data || data.npmDependencies.length === 0 ? (
              <p className="p-4 text-xs text-subtle">
                No dependencies declared in this project's package.json.
              </p>
            ) : (
              data.npmDependencies.map((dep) => (
                <div key={`${dep.scope}-${dep.name}`} className="flex items-center justify-between px-3 py-2 text-xs">
                  <div className="flex items-center gap-2">
                    <Package className="h-3.5 w-3.5 text-subtle" />
                    <span className="font-mono font-medium text-ink">{dep.name}</span>
                  </div>
                  <span className="font-mono text-muted">
                    {dep.version} · {dep.scope}
                  </span>
                </div>
              ))
            )}
          </div>
        </section>

        {/* Python Built-in Modules */}
        <section className="flex flex-col gap-3 rounded-lg border border-line bg-surface p-4">
          <h2 className="text-sm font-semibold text-ink">Python 3 Offline Standard Modules</h2>
          <div className="divide-y divide-line rounded border border-line bg-inset">
            {(data?.pythonModules || []).map((mod) => (
              <div key={mod.name} className="flex items-center justify-between gap-2 px-3 py-2.5 text-xs">
                <div>
                  <div className="font-mono font-medium text-ink">{mod.name}</div>
                  <div className="text-[11px] text-subtle">{mod.source}</div>
                </div>
                <span className="text-emerald-600 dark:text-emerald-400">Available</span>
              </div>
            ))}
          </div>
        </section>
      </div>

      {/* Local Offline Integrity Cache */}
      <section className="flex flex-col gap-4 rounded-lg border border-line bg-surface p-4">
        <div>
          <h2 className="text-sm font-semibold text-ink">Local Offline Package Cache (SHA-256)</h2>
          <p className="text-xs text-subtle">
            Register local manifest or snippet bundles with SHA-256 verification without touching Android system directories.
          </p>
        </div>

        <form onSubmit={handleCacheAdd} className="grid grid-cols-1 gap-3 sm:grid-cols-12">
          <input
            value={cacheName}
            onChange={(e) => setCacheName(e.target.value)}
            placeholder="Bundle name (e.g. libc-headers)"
            className="rounded border border-line bg-inset px-3 py-2 text-xs text-ink sm:col-span-3"
          />
          <input
            value={cacheVersion}
            onChange={(e) => setCacheVersion(e.target.value)}
            placeholder="1.0.0"
            className="rounded border border-line bg-inset px-3 py-2 font-mono text-xs text-ink sm:col-span-2"
          />
          <input
            value={cachePayload}
            onChange={(e) => setCachePayload(e.target.value)}
            placeholder="Manifest text or checksum payload"
            className="rounded border border-line bg-inset px-3 py-2 font-mono text-xs text-ink sm:col-span-5"
          />
          <button
            type="submit"
            className="flex min-h-[36px] items-center justify-center gap-1 rounded bg-accent px-3 text-xs font-medium text-white hover:bg-accent-hover sm:col-span-2"
          >
            <Plus className="h-3.5 w-3.5" />
            Cache
          </button>
        </form>

        <div className="divide-y divide-line rounded border border-line bg-inset">
          {!data || data.cachedArtifacts.length === 0 ? (
            <p className="p-4 text-xs text-subtle">No offline cached bundles yet.</p>
          ) : (
            data.cachedArtifacts.map((item) => {
              const key = `${item.name}-${item.version}`.toLowerCase().replace(/[^a-z0-9._-]/g, '-');
              return (
                <div key={key} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5 text-xs">
                  <div className="min-w-0">
                    <div className="font-mono font-medium text-ink">
                      {item.name}@{item.version}
                    </div>
                    <div className="truncate font-mono text-[10px] text-subtle">sha256: {item.sha256}</div>
                  </div>
                  <div className="flex items-center gap-3">
                    <span className="text-subtle tabular-nums">{formatBytes(item.sizeBytes)}</span>
                    <button
                      type="button"
                      onClick={async () => {
                        await api.removeCachedPackage(key);
                        await load(selectedProject);
                      }}
                      className="text-subtle hover:text-red-500"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </section>
    </div>
  );
}
