import { useEffect, useRef, useState } from 'react';
import {
  Download,
  FolderOpen,
  FolderPlus,
  GitBranch,
  GitCommitHorizontal,
  Play,
  Plus,
  Search,
  Trash2,
  Upload,
} from 'lucide-react';
import type { GitRemoteInfo, GitStatus, ProjectSummary, SearchMatch } from '../../shared/types';
import { api, downloadWithAuth, type ProjectTemplateSummary } from '../lib/api';
import { formatBytes, formatRelativeTime } from '../lib/format';

interface ProjectsViewProps {
  projects: ProjectSummary[];
  templates: ProjectTemplateSummary[];
  activeProjectId: string | null;
  onSelectProject: (id: string) => void;
  onOpenInEditor: (id: string, file?: string) => void;
  onRefreshProjects: () => Promise<void>;
  onNotify: (msg: string, tone?: 'ok' | 'err' | 'info') => void;
}

export function ProjectsView({
  projects,
  templates,
  activeProjectId,
  onSelectProject,
  onOpenInEditor,
  onRefreshProjects,
  onNotify,
}: ProjectsViewProps) {
  const [showCreate, setShowCreate] = useState(false);
  const [newName, setNewName] = useState('');
  const [newTpl, setNewTpl] = useState('hello-c');
  const [newLang, setNewLang] = useState('C');
  const [newDesc, setNewDesc] = useState('');
  const [creating, setCreating] = useState(false);

  const [rightTab, setRightTab] = useState<'git' | 'search'>('git');
  const [git, setGit] = useState<GitStatus | null>(null);
  const [remotes, setRemotes] = useState<GitRemoteInfo[]>([]);
  const [gitToken, setGitToken] = useState(''); // held in memory only, never persisted
  const [showClone, setShowClone] = useState(false);
  const [cloneName, setCloneName] = useState('');
  const [cloneUrl, setCloneUrl] = useState('');
  const [cloning, setCloning] = useState(false);
  const [commitMsg, setCommitMsg] = useState('');
  const [diffText, setDiffText] = useState('');
  const [branchName, setBranchName] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [searchMatches, setSearchMatches] = useState<SearchMatch[]>([]);
  const [searching, setSearching] = useState(false);
  const zipInputRef = useRef<HTMLInputElement | null>(null);
  const folderInputRef = useRef<HTMLInputElement | null>(null);

  const selected = projects.find((p) => p.id === activeProjectId) || projects[0] || null;

  const loadGit = async (pid: string) => {
    try {
      const [status, remList] = await Promise.all([
        api.getGitStatus(pid),
        api.gitRemotes(pid).catch(() => []),
      ]);
      setGit(status);
      setRemotes(remList);
    } catch (err: any) {
      onNotify(err.message, 'err');
    }
  };

  useEffect(() => {
    if (selected?.id) {
      loadGit(selected.id);
      setDiffText('');
    }
  }, [selected?.id]);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newName.trim()) return;
    setCreating(true);
    try {
      const created = await api.createProject({
        name: newName.trim(),
        templateId: newTpl === 'blank' ? undefined : newTpl,
        language: newLang,
        description: newDesc.trim() || undefined,
      });
      await onRefreshProjects();
      onSelectProject(created.id);
      setNewName('');
      setNewDesc('');
      setShowCreate(false);
      onNotify(`Project "${created.id}" created`, 'ok');
    } catch (err: any) {
      onNotify(err.message, 'err');
    } finally {
      setCreating(false);
    }
  };

  const handleDelete = async (id: string, name: string) => {
    try {
      await api.deleteProject(id);
      await onRefreshProjects();
      onNotify(`Deleted project "${name}"`, 'info');
    } catch (err: any) {
      onNotify(err.message, 'err');
    }
  };

  const runSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selected || searchQuery.trim().length < 2) return;
    setSearching(true);
    try {
      const matches = await api.searchProject(selected.id, searchQuery.trim());
      setSearchMatches(matches);
    } catch (err: any) {
      onNotify(err.message, 'err');
    } finally {
      setSearching(false);
    }
  };

  return (
    <div className="mx-auto flex h-full w-full max-w-[1360px] flex-col gap-6 p-4 sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line pb-4">
        <div>
          <h1 className="text-xl font-semibold text-ink">Projects & Git</h1>
          <p className="text-xs text-subtle">
            {projects.length} local workspace projects · Create from templates, search contents, and manage Git branches & commits.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => folderInputRef.current?.click()}
            className="flex min-h-[40px] items-center gap-1.5 rounded-md border border-line bg-surface px-3 text-xs font-medium text-ink hover:bg-elevated"
          >
            <FolderOpen className="h-3.5 w-3.5" />
            Open Folder
          </button>
          <input
            ref={folderInputRef}
            type="file"
            multiple
            webkitdirectory=""
            className="hidden"
            onChange={async (e) => {
              const list = Array.from(e.target.files || []);
              if (list.length === 0) return;
              try {
                const firstRel = (list[0] as any).webkitRelativePath || list[0].name;
                const folderName = firstRel.includes('/') ? firstRel.split('/')[0] : 'opened-app';
                const skipped = /\/?(node_modules|\.git|\.uade|__pycache__|dist\/assets)\//;
                const binaryExt = /\.(png|jpe?g|gif|webp|ico|pdf|zip|tar|gz|woff2?|ttf|eot|mp[34]|wav|wasm|exe|dll|so|a|o|db|sqlite)$/i;
                const payload: { path: string; content: string }[] = [];
                let total = 0;
                for (const f of list) {
                  const fullRel = String((f as any).webkitRelativePath || f.name).replace(/\\/g, '/');
                  if (skipped.test(fullRel) || binaryExt.test(fullRel) || f.size > 1024 * 1024) continue;
                  const rel = fullRel.startsWith(`${folderName}/`) ? fullRel.slice(folderName.length + 1) : fullRel;
                  if (!rel) continue;
                  const text = await f.text();
                  total += text.length;
                  if (total > 12 * 1024 * 1024 || payload.length >= 300) break;
                  payload.push({ path: rel, content: text });
                }
                if (payload.length === 0) {
                  onNotify('No text source files found in selected folder', 'err');
                  return;
                }
                const res = await api.importProjectFolder(folderName, payload);
                await onRefreshProjects();
                onSelectProject(res.id);
                onOpenInEditor(res.id, res.entryFile || undefined);
                onNotify(`Opened "${folderName}" (${res.fileCount} files, ${res.language})`, 'ok');
              } catch (err: any) {
                onNotify(err.message, 'err');
              } finally {
                e.target.value = '';
              }
            }}
          />
          <button
            type="button"
            onClick={() => zipInputRef.current?.click()}
            className="flex min-h-[40px] items-center gap-1.5 rounded-md border border-line bg-surface px-3 text-xs font-medium text-ink hover:bg-elevated"
          >
            <Upload className="h-3.5 w-3.5" />
            Import ZIP
          </button>
          <input
            ref={zipInputRef}
            type="file"
            accept=".zip"
            className="hidden"
            onChange={async (e) => {
              const file = e.target.files?.[0];
              if (!file) return;
              try {
                const reader = new FileReader();
                reader.onload = async () => {
                  try {
                    const base64 = String(reader.result || '');
                    const name = file.name.replace(/\.zip$/i, '') + '-imp';
                    const res = await api.importProjectZip(name, base64);
                    await onRefreshProjects();
                    onSelectProject(res.id);
                    onNotify(`Imported ${res.extractedFiles} file(s) into ${res.id}`, 'ok');
                  } catch (err: any) {
                    onNotify(err.message, 'err');
                  }
                };
                reader.readAsDataURL(file);
              } finally {
                e.target.value = '';
              }
            }}
          />
          <button
            type="button"
            onClick={() => setShowClone((v) => !v)}
            className="flex min-h-[40px] items-center gap-1.5 rounded-md border border-line bg-surface px-3 text-xs font-medium text-ink hover:bg-elevated"
          >
            <GitBranch className="h-3.5 w-3.5" />
            Clone HTTPS
          </button>
          <button
            type="button"
            onClick={() => setShowCreate((v) => !v)}
            className="flex min-h-[40px] items-center gap-2 rounded-md bg-accent px-4 text-sm font-medium text-white hover:bg-accent-hover"
          >
            <Plus className="h-4 w-4" />
            <span>New Project</span>
          </button>
        </div>
      </div>

      {showClone && (
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            if (!cloneName.trim() || !cloneUrl.trim()) return;
            setCloning(true);
            try {
              const r = await api.gitClone({
                name: cloneName.trim(),
                url: cloneUrl.trim(),
                token: gitToken || undefined,
              });
              await onRefreshProjects();
              onSelectProject(r.id);
              setCloneName('');
              setCloneUrl('');
              setShowClone(false);
              onNotify(`Cloned ${r.id}`, 'ok');
            } catch (err: any) {
              onNotify(err.message, 'err');
            } finally {
              setCloning(false);
            }
          }}
          className="grid grid-cols-1 gap-3 rounded-lg border border-line bg-surface p-4 sm:grid-cols-4"
        >
          <input
            required
            value={cloneName}
            onChange={(e) => setCloneName(e.target.value)}
            placeholder="local-folder-name"
            className="rounded border border-line bg-inset px-3 py-2 font-mono text-xs text-ink"
          />
          <input
            required
            value={cloneUrl}
            onChange={(e) => setCloneUrl(e.target.value)}
            placeholder="https://github.com/user/repo.git"
            className="rounded border border-line bg-inset px-3 py-2 font-mono text-xs text-ink sm:col-span-2"
          />
          <button
            type="submit"
            disabled={cloning}
            className="min-h-[36px] rounded bg-accent px-3 text-xs font-medium text-white hover:bg-accent-hover disabled:opacity-50"
          >
            {cloning ? 'Cloning...' : 'Clone Repository'}
          </button>
        </form>
      )}

      {showCreate && (
        <form
          onSubmit={handleCreate}
          className="grid grid-cols-1 gap-4 rounded-lg border border-line bg-surface p-4 sm:grid-cols-2 lg:grid-cols-4"
        >
          <label className="flex flex-col gap-1 text-xs text-muted">
            Project Name
            <input
              required
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="my-arm64-app"
              className="rounded border border-line bg-inset px-3 py-2 text-sm text-ink"
            />
          </label>
          <label className="flex flex-col gap-1 text-xs text-muted">
            Template
            <select
              value={newTpl}
              onChange={(e) => setNewTpl(e.target.value)}
              className="rounded border border-line bg-inset px-3 py-2 text-sm text-ink"
            >
              {templates.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name} ({t.language})
                </option>
              ))}
              <option value="blank">Blank Project</option>
            </select>
          </label>
          {newTpl === 'blank' ? (
            <label className="flex flex-col gap-1 text-xs text-muted">
              Language
              <select
                value={newLang}
                onChange={(e) => setNewLang(e.target.value)}
                className="rounded border border-line bg-inset px-3 py-2 text-sm text-ink"
              >
                {['C', 'C++', 'Python', 'JavaScript', 'TypeScript', 'HTML/CSS', 'Shell'].map((l) => (
                  <option key={l} value={l}>
                    {l}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <label className="flex flex-col gap-1 text-xs text-muted">
              Description (optional)
              <input
                value={newDesc}
                onChange={(e) => setNewDesc(e.target.value)}
                placeholder="Short summary"
                className="rounded border border-line bg-inset px-3 py-2 text-sm text-ink"
              />
            </label>
          )}
          <div className="flex items-end gap-2">
            <button
              type="submit"
              disabled={creating}
              className="min-h-[38px] flex-1 rounded bg-accent px-4 text-sm font-medium text-white hover:bg-accent-hover disabled:opacity-60"
            >
              {creating ? 'Creating...' : 'Create'}
            </button>
            <button
              type="button"
              onClick={() => setShowCreate(false)}
              className="min-h-[38px] rounded border border-line px-3 text-sm text-muted hover:text-ink"
            >
              Cancel
            </button>
          </div>
        </form>
      )}

      <div className="grid min-h-0 flex-1 grid-cols-1 gap-6 lg:grid-cols-12">
        {/* Project list */}
        <div className="flex flex-col gap-2 lg:col-span-6">
          <div className="overflow-hidden rounded-lg border border-line bg-surface">
            {projects.length === 0 ? (
              <div className="flex flex-col items-center justify-center gap-2 p-10 text-center text-sm text-muted">
                <FolderPlus className="h-6 w-6 text-subtle" />
                <p>No workspace projects yet. Click New Project to start.</p>
              </div>
            ) : (
              projects.map((p, idx) => {
                const isSelected = selected?.id === p.id;
                return (
                  <div
                    key={p.id}
                    onClick={() => onSelectProject(p.id)}
                    className={`flex cursor-pointer flex-col gap-2 px-4 py-3.5 transition-colors sm:flex-row sm:items-center sm:justify-between ${
                      idx > 0 ? 'border-t border-line' : ''
                    } ${isSelected ? 'bg-accent-soft/60' : 'hover:bg-elevated/60'}`}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-x-2 text-sm">
                        <span className="font-semibold text-ink">{p.name}</span>
                        <span className="text-xs text-subtle">·</span>
                        <span className="text-xs text-muted">{p.language}</span>
                        {p.hasGit && (
                          <>
                            <span className="text-xs text-subtle">·</span>
                            <span className="font-mono text-xs text-subtle">{p.gitBranch || 'main'}</span>
                          </>
                        )}
                      </div>
                      <p className="mt-0.5 truncate text-xs text-subtle">{p.description}</p>
                      <div className="mt-1 flex items-center gap-2 text-[11px] text-subtle tabular-nums">
                        <span>{p.fileCount} files</span>
                        <span>·</span>
                        <span>{formatBytes(p.sizeBytes)}</span>
                        <span>·</span>
                        <span>{formatRelativeTime(p.updatedAt)}</span>
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
                      <button
                        type="button"
                        onClick={() =>
                          downloadWithAuth(`/api/projects/${encodeURIComponent(p.id)}/export`, `${p.id}.zip`).catch((e) =>
                            onNotify(e.message, 'err')
                          )
                        }
                        title={`Export ${p.name} as ZIP`}
                        aria-label={`Export ${p.name} as ZIP`}
                        className="flex min-h-[34px] min-w-[34px] items-center justify-center rounded border border-line bg-elevated text-muted hover:border-accent hover:text-accent"
                      >
                        <Download className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => onOpenInEditor(p.id)}
                        className="flex min-h-[34px] items-center gap-1 rounded border border-line bg-elevated px-3 text-xs font-medium text-ink hover:border-accent hover:text-accent"
                      >
                        <Play className="h-3 w-3" />
                        Edit
                      </button>
                      <button
                        type="button"
                        onClick={() => handleDelete(p.id, p.name)}
                        title={`Delete ${p.name}`}
                        className="flex min-h-[34px] min-w-[34px] items-center justify-center rounded border border-line text-subtle hover:border-red-500/50 hover:text-red-500"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>

        {/* Selected Project Git & Content Search panel */}
        <div className="flex min-h-0 flex-col rounded-lg border border-line bg-surface lg:col-span-6">
          <div className="flex items-center justify-between border-b border-line px-4 py-2.5">
            <span className="truncate text-sm font-semibold text-ink">
              {selected ? selected.name : 'Select a project'}
            </span>
            <div className="flex items-center gap-1 rounded-md bg-elevated p-0.5">
              <button
                type="button"
                onClick={() => setRightTab('git')}
                className={`rounded px-2.5 py-1 text-xs font-medium ${
                  rightTab === 'git' ? 'bg-surface text-ink' : 'text-muted hover:text-ink'
                }`}
              >
                Git
              </button>
              <button
                type="button"
                onClick={() => setRightTab('search')}
                className={`rounded px-2.5 py-1 text-xs font-medium ${
                  rightTab === 'search' ? 'bg-surface text-ink' : 'text-muted hover:text-ink'
                }`}
              >
                Search Files
              </button>
            </div>
          </div>

          {!selected ? (
            <div className="p-8 text-center text-xs text-muted">Choose a project on the left to inspect Git or search.</div>
          ) : rightTab === 'git' ? (
            <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-auto p-4">
              {!git?.initialized ? (
                <div className="flex flex-col items-start gap-3">
                  <p className="text-xs leading-relaxed text-muted">
                    This project is not yet a Git repository. Initialize Git to track changes, inspect diffs, manage branches, and commit snapshots locally.
                  </p>
                  <button
                    type="button"
                    onClick={async () => {
                      await api.gitInit(selected.id);
                      await loadGit(selected.id);
                      await onRefreshProjects();
                      onNotify(`Initialized Git in ${selected.name}`, 'ok');
                    }}
                    className="flex min-h-[36px] items-center gap-2 rounded bg-accent px-3.5 text-xs font-medium text-white hover:bg-accent-hover"
                  >
                    <GitBranch className="h-3.5 w-3.5" />
                    Initialize Git Repository
                  </button>
                </div>
              ) : (
                <>
                  {/* Branch switch / create */}
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line pb-3">
                    <div className="flex items-center gap-2 text-xs">
                      <GitBranch className="h-4 w-4 text-accent" />
                      <span className="font-mono font-medium text-ink">{git.branch}</span>
                      <span className="text-subtle">· {git.changes.length} pending change(s)</span>
                    </div>
                    <form
                      onSubmit={async (e) => {
                        e.preventDefault();
                        if (!branchName.trim()) return;
                        try {
                          await api.gitBranch(selected.id, branchName.trim(), !git.branches.includes(branchName.trim()));
                          setBranchName('');
                          await loadGit(selected.id);
                          await onRefreshProjects();
                          onNotify('Switched branch', 'ok');
                        } catch (err: any) {
                          onNotify(err.message, 'err');
                        }
                      }}
                      className="flex items-center gap-1.5"
                    >
                      <input
                        value={branchName}
                        onChange={(e) => setBranchName(e.target.value)}
                        placeholder="new/branch"
                        className="w-32 rounded border border-line bg-inset px-2 py-1 font-mono text-xs text-ink"
                      />
                      <button
                        type="submit"
                        className="rounded border border-line bg-elevated px-2.5 py-1 text-xs text-ink hover:border-accent"
                      >
                        Checkout
                      </button>
                    </form>
                  </div>

                  {/* Remote Pull / Push (token held in memory only) */}
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded border border-line bg-inset p-2.5 text-xs">
                    <input
                      type="password"
                      value={gitToken}
                      onChange={(e) => setGitToken(e.target.value)}
                      placeholder="Optional HTTPS token (memory only)"
                      className="min-w-0 flex-1 rounded border border-line bg-surface px-2 py-1 font-mono text-[11px] text-ink"
                    />
                    <button
                      type="button"
                      disabled={remotes.length === 0}
                      onClick={async () => {
                        try {
                          const r = await api.gitPull(selected.id, { remote: remotes[0]?.name, token: gitToken || undefined });
                          onNotify(r.ok ? 'Pulled latest changes' : r.stderr.slice(0, 120), r.ok ? 'ok' : 'err');
                          await loadGit(selected.id);
                        } catch (err: any) {
                          onNotify(err.message, 'err');
                        }
                      }}
                      className="rounded border border-line bg-surface px-2.5 py-1 text-[11px] text-ink hover:border-accent disabled:opacity-40"
                    >
                      Pull
                    </button>
                    <button
                      type="button"
                      disabled={remotes.length === 0}
                      onClick={async () => {
                        try {
                          const r = await api.gitPush(selected.id, { remote: remotes[0]?.name, token: gitToken || undefined });
                          onNotify(r.ok ? 'Pushed commits to remote' : r.stderr.slice(0, 120), r.ok ? 'ok' : 'err');
                          await loadGit(selected.id);
                        } catch (err: any) {
                          onNotify(err.message, 'err');
                        }
                      }}
                      className="rounded border border-line bg-surface px-2.5 py-1 text-[11px] text-ink hover:border-accent disabled:opacity-40"
                    >
                      Push
                    </button>
                  </div>

                  {/* Working tree changes */}
                  <div>
                    <div className="mb-2 flex items-center justify-between">
                      <span className="text-xs font-medium text-muted">Working Tree Changes</span>
                      {git.changes.length > 0 && (
                        <button
                          type="button"
                          onClick={async () => {
                            await api.gitStage(selected.id, '.');
                            await loadGit(selected.id);
                          }}
                          className="text-xs text-accent hover:underline"
                        >
                          Stage all
                        </button>
                      )}
                    </div>
                    {git.changes.length === 0 ? (
                      <p className="text-xs text-subtle">Working tree clean.</p>
                    ) : (
                      <div className="divide-y divide-line rounded border border-line bg-inset">
                        {git.changes.map((ch) => (
                          <div key={ch.path} className="flex items-center justify-between gap-2 px-3 py-2 text-xs">
                            <div className="flex min-w-0 items-center gap-2">
                              <span className="font-mono text-amber-500">{ch.status}</span>
                              <button
                                type="button"
                                onClick={async () => {
                                  const d = await api.gitDiff(selected.id, ch.path);
                                  setDiffText(d.diff || '(untracked or staged file; no unstaged diff)');
                                }}
                                className="truncate font-mono text-ink hover:text-accent"
                              >
                                {ch.path}
                              </button>
                            </div>
                            <button
                              type="button"
                              onClick={async () => {
                                if (ch.staged) await api.gitUnstage(selected.id, ch.path);
                                else await api.gitStage(selected.id, ch.path);
                                await loadGit(selected.id);
                              }}
                              className="shrink-0 text-xs text-accent hover:underline"
                            >
                              {ch.staged ? 'Unstage' : 'Stage'}
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* Commit box */}
                  <form
                    onSubmit={async (e) => {
                      e.preventDefault();
                      if (!commitMsg.trim()) return;
                      try {
                        const res = await api.gitCommit(selected.id, commitMsg.trim());
                        if (!res.ok) throw new Error(res.stderr || 'Nothing staged to commit.');
                        setCommitMsg('');
                        await loadGit(selected.id);
                        onNotify('Commit recorded', 'ok');
                      } catch (err: any) {
                        onNotify(err.message, 'err');
                      }
                    }}
                    className="flex items-center gap-2"
                  >
                    <input
                      value={commitMsg}
                      onChange={(e) => setCommitMsg(e.target.value)}
                      placeholder="Commit message..."
                      className="min-w-0 flex-1 rounded border border-line bg-inset px-3 py-2 text-xs text-ink"
                    />
                    <button
                      type="submit"
                      className="min-h-[34px] shrink-0 rounded bg-accent px-3 text-xs font-medium text-white hover:bg-accent-hover"
                    >
                      Commit
                    </button>
                  </form>

                  {diffText && (
                    <pre className="max-h-48 overflow-auto rounded border border-line bg-inset p-3 font-mono text-[11px] leading-relaxed text-muted">
                      {diffText}
                    </pre>
                  )}

                  {/* Recent commits */}
                  <div>
                    <div className="mb-2 text-xs font-medium text-muted">Recent Commits</div>
                    {git.recentCommits.length === 0 ? (
                      <p className="text-xs text-subtle">No commits yet.</p>
                    ) : (
                      <div className="divide-y divide-line rounded border border-line bg-inset">
                        {git.recentCommits.map((c) => (
                          <div key={c.hash} className="flex items-start justify-between gap-3 px-3 py-2 text-xs">
                            <div className="min-w-0">
                              <div className="flex items-center gap-1.5 font-medium text-ink">
                                <GitCommitHorizontal className="h-3.5 w-3.5 shrink-0 text-subtle" />
                                <span className="truncate">{c.message}</span>
                              </div>
                              <div className="mt-0.5 text-[11px] text-subtle">
                                {c.author} · {c.date.slice(0, 16)}
                              </div>
                            </div>
                            <span className="shrink-0 font-mono text-[11px] text-accent">{c.shortHash}</span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </>
              )}
            </div>
          ) : (
            <div className="flex min-h-0 flex-1 flex-col gap-3 p-4">
              <form onSubmit={runSearch} className="flex items-center gap-2">
                <div className="flex min-w-0 flex-1 items-center gap-2 rounded border border-line bg-inset px-3 py-1.5">
                  <Search className="h-3.5 w-3.5 text-subtle" />
                  <input
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder={`Search across ${selected.name}...`}
                    className="w-full bg-transparent text-xs text-ink outline-none placeholder:text-subtle"
                  />
                </div>
                <button
                  type="submit"
                  disabled={searching}
                  className="min-h-[34px] rounded bg-accent px-3 text-xs font-medium text-white hover:bg-accent-hover"
                >
                  {searching ? '...' : 'Search'}
                </button>
              </form>
              <div className="min-h-0 flex-1 divide-y divide-line overflow-auto rounded border border-line bg-inset">
                {searchMatches.length === 0 ? (
                  <p className="p-4 text-xs text-subtle">Enter at least 2 characters to search project source files.</p>
                ) : (
                  searchMatches.map((m, idx) => (
                    <button
                      key={`${m.path}-${m.line}-${idx}`}
                      type="button"
                      onClick={() => onOpenInEditor(selected.id, m.path)}
                      className="flex w-full flex-col gap-0.5 px-3 py-2 text-left hover:bg-elevated"
                    >
                      <span className="font-mono text-[11px] text-accent">
                        {m.path}:{m.line}:{m.column}
                      </span>
                      <span className="truncate font-mono text-xs text-muted">{m.preview}</span>
                    </button>
                  ))
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
