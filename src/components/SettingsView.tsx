import { useEffect, useState } from 'react';
import { Download, Trash2 } from 'lucide-react';
import type { AccentColorId, AppSettings, CloudBuildJob, SystemMetrics } from '../../shared/types';
import { api, downloadWithAuth } from '../lib/api';
import { formatBytes } from '../lib/format';
import { PWAInstallButton } from './PWAInstallButton';

interface SettingsViewProps {
  settings: AppSettings;
  system: SystemMetrics | null;
  userEmail?: string;
  isAdmin?: boolean;
  onSignOut?: () => void;
  onOpenLegal?: (tab: 'privacy' | 'terms' | 'delete' | 'feedback') => void;
  onChange: (next: AppSettings) => void;
  onRefreshSystem: () => Promise<void>;
  onNotify: (msg: string, tone?: 'ok' | 'err' | 'info') => void;
}

const ACCENTS: { id: AccentColorId; label: string; swatch: string }[] = [
  { id: 'cobalt', label: 'Cobalt', swatch: '#3b82f6' },
  { id: 'emerald', label: 'Emerald', swatch: '#10b981' },
  { id: 'amber', label: 'Amber', swatch: '#f59e0b' },
  { id: 'violet', label: 'Violet', swatch: '#8b5cf6' },
  { id: 'rose', label: 'Rose', swatch: '#f43f5e' },
];

export function SettingsView({
  settings,
  system,
  userEmail,
  isAdmin,
  onSignOut,
  onOpenLegal,
  onChange,
  onRefreshSystem,
  onNotify,
}: SettingsViewProps) {
  const [checkingUrl, setCheckingUrl] = useState(false);
  const [urlResult, setUrlResult] = useState<string | null>(null);
  const [cleaning, setCleaning] = useState(false);
  const [cloudToken, setCloudToken] = useState(''); // memory only
  const [cloudProject, setCloudProject] = useState('uade-android-core');
  const [cloudTarget, setCloudTarget] = useState('android-aab-arm64');
  const [jobs, setJobs] = useState<CloudBuildJob[]>([]);
  const [dispatching, setDispatching] = useState(false);
  const [quotas, setQuotas] = useState<{
    freeTierQuotaBytes: number;
    usedBytes: number;
    estimatedMonthlyCostPerActiveUserUsd: number;
    costModelNote: string;
  } | null>(null);
  const [adminOverview, setAdminOverview] = useState<{
    activeUserCount: number;
    totalWorkspaceBytes: number;
    live: { runs: number; terminals: number; debuggers: number };
    feedback: { id: string; category: string; message: string; createdAt: string }[];
    recentIssues: { ts: string; level: string; event: string; message?: string }[];
  } | null>(null);

  const loadJobs = async () => {
    try {
      setJobs(await api.listCloudBuilds());
    } catch {
      // ignore offline
    }
  };

  useEffect(() => {
    loadJobs();
    api.getQuotas().then(setQuotas).catch(() => {});
    if (isAdmin) {
      api.getAdminOverview().then(setAdminOverview).catch(() => {});
    }
  }, [isAdmin]);

  const update = <K extends keyof AppSettings>(key: K, value: AppSettings[K]) => {
    onChange({ ...settings, [key]: value });
  };

  const handleCleanup = async () => {
    setCleaning(true);
    try {
      const res = await api.cleanupTemp();
      await onRefreshSystem();
      onNotify(`Reclaimed ${formatBytes(res.reclaimedBytes)} from temporary build directories`, 'ok');
    } catch (err: any) {
      onNotify(err.message, 'err');
    } finally {
      setCleaning(false);
    }
  };

  const validateCloudUrl = async () => {
    setCheckingUrl(true);
    setUrlResult(null);
    try {
      const res = await api.checkRemoteBuildUrl(settings.cloudBuildUrl);
      setUrlResult(res.note || `Validated endpoint ${res.origin}`);
      onNotify('Cloud build endpoint passed validation', 'ok');
    } catch (err: any) {
      setUrlResult(err.message);
      onNotify(err.message, 'err');
    } finally {
      setCheckingUrl(false);
    }
  };

  return (
    <div className="mx-auto flex w-full max-w-[960px] flex-col gap-6 p-4 sm:p-6">
      <div className="border-b border-line pb-4">
        <h1 className="text-xl font-semibold text-ink">Settings & Security Architecture</h1>
        <p className="text-xs text-subtle">
          Configure appearance, editor behavior, sandbox limits, storage cleanup, optional cloud builds, and review Android platform constraints.
        </p>
      </div>

      {/* Appearance & Theme */}
      <section className="flex flex-col gap-4 rounded-lg border border-line bg-surface p-5">
        <h2 className="text-sm font-semibold text-ink">Appearance</h2>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div>
            <div className="mb-2 text-xs text-muted">Color Theme</div>
            <div className="inline-flex rounded-md bg-elevated p-1">
              {(['dark', 'light'] as const).map((t) => (
                <button
                  key={t}
                  type="button"
                  onClick={() => update('theme', t)}
                  className={`rounded px-4 py-1.5 text-xs font-medium capitalize ${
                    settings.theme === t ? 'bg-surface text-ink' : 'text-muted hover:text-ink'
                  }`}
                >
                  {t}
                </button>
              ))}
            </div>
          </div>

          <div>
            <div className="mb-2 text-xs text-muted">Accent Color</div>
            <div className="flex flex-wrap items-center gap-2">
              {ACCENTS.map((a) => (
                <button
                  key={a.id}
                  type="button"
                  onClick={() => update('accent', a.id)}
                  className={`flex min-h-[34px] items-center gap-1.5 rounded border px-2.5 text-xs ${
                    settings.accent === a.id ? 'border-accent bg-accent-soft text-ink' : 'border-line bg-elevated text-muted'
                  }`}
                >
                  <span className="h-2.5 w-2.5 rounded-full" style={{ backgroundColor: a.swatch }} />
                  {a.label}
                </button>
              ))}
            </div>
          </div>
        </div>
      </section>

      {/* Editor Preferences */}
      <section className="flex flex-col gap-4 rounded-lg border border-line bg-surface p-5">
        <h2 className="text-sm font-semibold text-ink">Editor</h2>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <label className="flex flex-col gap-1.5 text-xs text-muted">
            Font Size: <span className="font-mono text-ink">{settings.fontSize}px</span>
            <input
              type="range"
              min={11}
              max={22}
              value={settings.fontSize}
              onChange={(e) => update('fontSize', Number(e.target.value))}
              className="accent-[var(--accent)]"
            />
          </label>
          <label className="flex flex-col gap-1.5 text-xs text-muted">
            Tab Width
            <select
              value={settings.tabSize}
              onChange={(e) => update('tabSize', Number(e.target.value))}
              className="rounded border border-line bg-inset px-3 py-2 text-xs text-ink"
            >
              <option value={2}>2 spaces</option>
              <option value={4}>4 spaces</option>
              <option value={8}>8 spaces</option>
            </select>
          </label>
          <label className="flex items-center justify-between rounded border border-line bg-inset px-3 py-2.5 text-xs text-ink">
            <span>Word Wrap</span>
            <input
              type="checkbox"
              checked={settings.wordWrap}
              onChange={(e) => update('wordWrap', e.target.checked)}
              className="h-4 w-4 accent-[var(--accent)]"
            />
          </label>
          <label className="flex items-center justify-between rounded border border-line bg-inset px-3 py-2.5 text-xs text-ink">
            <span>Autosave Changes</span>
            <input
              type="checkbox"
              checked={settings.autosave}
              onChange={(e) => update('autosave', e.target.checked)}
              className="h-4 w-4 accent-[var(--accent)]"
            />
          </label>
          <label className="flex items-center justify-between rounded border border-line bg-inset px-3 py-2.5 text-xs text-ink">
            <span>Line Numbers</span>
            <input
              type="checkbox"
              checked={settings.lineNumbers}
              onChange={(e) => update('lineNumbers', e.target.checked)}
              className="h-4 w-4 accent-[var(--accent)]"
            />
          </label>
          <label className="flex flex-col gap-1.5 text-xs text-muted">
            Execution Timeout: <span className="font-mono text-ink">{settings.execTimeoutSec}s</span>
            <input
              type="range"
              min={3}
              max={60}
              value={settings.execTimeoutSec}
              onChange={(e) => update('execTimeoutSec', Number(e.target.value))}
              className="accent-[var(--accent)]"
            />
          </label>
        </div>
      </section>

      {/* Storage & Resource Management */}
      <section className="flex flex-col gap-3 rounded-lg border border-line bg-surface p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold text-ink">Storage & Resource Monitoring</h2>
            <p className="text-xs text-subtle tabular-nums">
              {system
                ? `Workspace: ${formatBytes(system.workspaceBytes)} · Temp: ${formatBytes(system.tempBytes)} · Free RAM: ${system.freeMemMb} / ${system.totalMemMb} MB`
                : 'Loading storage metrics...'}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {isAdmin && (
              <>
                <button
                  type="button"
                  onClick={() =>
                    downloadWithAuth('/api/system/export-source', 'uade-source-code.zip').catch((e) =>
                      onNotify(e.message, 'err')
                    )
                  }
                  className="flex min-h-[40px] items-center gap-1.5 rounded bg-accent px-3 text-xs font-medium text-white hover:bg-accent-hover"
                >
                  <Download className="h-3.5 w-3.5" />
                  Download Source ZIP
                </button>
                <button
                  type="button"
                  disabled={cleaning}
                  onClick={handleCleanup}
                  className="flex min-h-[40px] items-center gap-1.5 rounded border border-line bg-elevated px-3 text-xs text-ink hover:border-accent"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  {cleaning ? 'Cleaning...' : 'Clean Temp Files'}
                </button>
              </>
            )}
            {onSignOut && (
              <button
                type="button"
                onClick={onSignOut}
                className="flex min-h-[44px] items-center gap-1.5 rounded-lg border border-line bg-elevated px-3.5 text-sm font-medium text-ink hover:border-err hover:text-err"
              >
                Sign out{userEmail ? ` (${userEmail})` : ''}
              </button>
            )}
          </div>
        </div>
        {quotas && (
          <p className="border-t border-line pt-3 text-xs leading-relaxed text-muted tabular-nums">
            Quota: {formatBytes(quotas.usedBytes)} / {formatBytes(quotas.freeTierQuotaBytes)} · Estimated cost: $
            {quotas.estimatedMonthlyCostPerActiveUserUsd}/active user/mo ({quotas.costModelNote})
          </p>
        )}
      </section>

      {/* Account Data, Privacy & Feedback */}
      <section className="flex flex-col gap-3 rounded-xl border border-line bg-surface p-5">
        <h2 className="text-sm font-semibold text-ink">Privacy, data export &amp; account</h2>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() =>
              downloadWithAuth('/api/account/export', 'uade-account-export.json').catch((e) =>
                onNotify(e.message, 'err')
              )
            }
            className="flex min-h-[44px] items-center gap-1.5 rounded-lg border border-line bg-elevated px-3.5 text-sm font-medium text-ink hover:border-accent"
          >
            <Download className="h-4 w-4" aria-hidden="true" />
            Export my data
          </button>
          <button
            type="button"
            onClick={() => onOpenLegal?.('feedback')}
            className="min-h-[44px] rounded-lg border border-line bg-elevated px-3.5 text-sm font-medium text-ink hover:border-accent"
          >
            Report bug / feedback
          </button>
          <button
            type="button"
            onClick={() => onOpenLegal?.('privacy')}
            className="min-h-[44px] rounded-lg border border-line bg-elevated px-3.5 text-sm font-medium text-ink hover:border-accent"
          >
            Privacy policy
          </button>
          <button
            type="button"
            onClick={() => onOpenLegal?.('terms')}
            className="min-h-[44px] rounded-lg border border-line bg-elevated px-3.5 text-sm font-medium text-ink hover:border-accent"
          >
            Terms
          </button>
          <button
            type="button"
            onClick={() => onOpenLegal?.('delete')}
            className="min-h-[44px] rounded-lg border border-err/50 bg-err/10 px-3.5 text-sm font-medium text-err hover:bg-err/20"
          >
            Delete account data
          </button>
        </div>
      </section>

      {isAdmin && adminOverview && (
        <section className="flex flex-col gap-3 rounded-xl border border-line bg-surface p-5">
          <h2 className="text-sm font-semibold text-ink">Admin controls &amp; monitoring</h2>
          <p className="text-xs text-muted tabular-nums">
            Active workspaces: {adminOverview.activeUserCount} · Total disk:{' '}
            {formatBytes(adminOverview.totalWorkspaceBytes)} · Live runs: {adminOverview.live.runs} · Terminals:{' '}
            {adminOverview.live.terminals} · Debuggers: {adminOverview.live.debuggers}
          </p>
          {adminOverview.feedback.length > 0 && (
            <div className="divide-y divide-line rounded-lg border border-line bg-inset text-xs">
              {adminOverview.feedback.slice(0, 5).map((f) => (
                <div key={f.id} className="px-3 py-2">
                  <span className="font-medium text-accent-text">{f.category}</span>{' '}
                  <span className="text-ink">{f.message}</span>
                </div>
              ))}
            </div>
          )}
          {adminOverview.recentIssues.length > 0 && (
            <div className="divide-y divide-line rounded-lg border border-line bg-inset font-mono text-[11px] text-muted">
              {adminOverview.recentIssues.slice(0, 5).map((l, i) => (
                <div key={i} className="truncate px-3 py-1.5">
                  [{l.level}] {l.event} {l.message || ''}
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {/* Optional Cloud Compilation */}
      <section className="flex flex-col gap-3 rounded-lg border border-line bg-surface p-5">
        <div className="flex items-center justify-between">
          <div>
            <h2 className="text-sm font-semibold text-ink">Optional Cloud Compilation</h2>
            <p className="text-xs text-subtle">
              Local compilation is always the default. Configure a remote build server only for heavy workloads (e.g., Android APK or Rust).
            </p>
          </div>
          <input
            type="checkbox"
            checked={settings.cloudBuildEnabled}
            onChange={(e) => update('cloudBuildEnabled', e.target.checked)}
            className="h-4 w-4 accent-[var(--accent)]"
          />
        </div>
        {settings.cloudBuildEnabled && (
          <div className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <input
                value={settings.cloudBuildUrl}
                onChange={(e) => update('cloudBuildUrl', e.target.value)}
                placeholder="https://build.example.com"
                className="min-w-0 flex-1 rounded border border-line bg-inset px-3 py-2 font-mono text-xs text-ink"
              />
              <button
                type="button"
                disabled={checkingUrl}
                onClick={validateCloudUrl}
                className="min-h-[36px] rounded border border-line bg-elevated px-3 text-xs font-medium text-ink hover:border-accent disabled:opacity-50"
              >
                {checkingUrl ? 'Checking...' : 'Validate URL'}
              </button>
            </div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              <input
                value={cloudProject}
                onChange={(e) => setCloudProject(e.target.value)}
                placeholder="Project ID"
                className="rounded border border-line bg-inset px-2.5 py-1.5 font-mono text-xs text-ink"
              />
              <select
                value={cloudTarget}
                onChange={(e) => setCloudTarget(e.target.value)}
                className="rounded border border-line bg-inset px-2.5 py-1.5 text-xs text-ink"
              >
                <option value="android-aab-arm64">Android AAB (arm64-v8a)</option>
                <option value="android-apk-debug">Android APK (Debug)</option>
                <option value="rust-aarch64-linux-android">Rust (aarch64-android)</option>
                <option value="go-android-arm64">Go (android/arm64)</option>
              </select>
              <input
                type="password"
                value={cloudToken}
                onChange={(e) => setCloudToken(e.target.value)}
                placeholder="Bearer token (memory only)"
                className="rounded border border-line bg-inset px-2.5 py-1.5 font-mono text-xs text-ink"
              />
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={dispatching || !settings.cloudBuildUrl.trim()}
                onClick={async () => {
                  setDispatching(true);
                  try {
                    const job = await api.dispatchCloudBuild({
                      projectId: cloudProject.trim(),
                      target: cloudTarget,
                      endpointUrl: settings.cloudBuildUrl.trim(),
                      bearerToken: cloudToken || undefined,
                    });
                    onNotify(`Dispatched cloud job ${job.id}`, 'ok');
                    setTimeout(loadJobs, 600);
                    await loadJobs();
                  } catch (err: any) {
                    onNotify(err.message, 'err');
                  } finally {
                    setDispatching(false);
                  }
                }}
                className="min-h-[34px] rounded bg-accent px-3.5 text-xs font-medium text-white hover:bg-accent-hover disabled:opacity-50"
              >
                {dispatching ? 'Packaging ZIP...' : 'Dispatch Build Job'}
              </button>
              <button
                type="button"
                onClick={loadJobs}
                className="min-h-[34px] rounded border border-line px-3 text-xs text-muted hover:text-ink"
              >
                Refresh Jobs
              </button>
            </div>
            {urlResult && <p className="text-xs text-muted">{urlResult}</p>}
            {jobs.length > 0 && (
              <div className="divide-y divide-line rounded border border-line bg-inset">
                {jobs.map((j) => (
                  <div key={j.id} className="flex flex-col gap-1 px-3 py-2 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono font-medium text-ink">
                        {j.projectName} · {j.target}
                      </span>
                      <div className="flex items-center gap-2">
                        <span className="text-muted">{j.status}</span>
                        {(j.status === 'uploading' || j.status === 'building') && (
                          <button
                            type="button"
                            onClick={async () => {
                              await api.cancelCloudBuild(j.id);
                              await loadJobs();
                            }}
                            className="text-red-500 hover:underline"
                          >
                            Cancel
                          </button>
                        )}
                      </div>
                    </div>
                    <div className="font-mono text-[10px] text-subtle">
                      sha256: {j.archiveSha256.slice(0, 20)}... · {formatBytes(j.archiveBytes)}
                    </div>
                    {j.logs.slice(-2).map((l, idx) => (
                      <div key={idx} className="font-mono text-[11px] text-muted">
                        {l}
                      </div>
                    ))}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </section>

      {/* Optional AI Coding Provider (disabled by default, never required) */}
      <section className="flex flex-col gap-3 rounded-lg border border-line bg-surface p-5">
        <div className="flex items-center justify-between">
          <div>
            <h2 className="text-sm font-semibold text-ink">Optional AI Assistance Provider</h2>
            <p className="text-xs text-subtle">
              Disabled by default. Never required for compilation, debugging, terminal, or project management.
            </p>
          </div>
          <input
            type="checkbox"
            checked={settings.aiAssistantEnabled}
            onChange={(e) => update('aiAssistantEnabled', e.target.checked)}
            className="h-4 w-4 accent-[var(--accent)]"
          />
        </div>
        {settings.aiAssistantEnabled && (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <input
              value={settings.aiProvider}
              onChange={(e) => update('aiProvider', e.target.value)}
              placeholder="Provider label (e.g. OpenAI-compatible)"
              className="rounded border border-line bg-inset px-3 py-2 text-xs text-ink"
            />
            <input
              value={settings.aiEndpoint}
              onChange={(e) => update('aiEndpoint', e.target.value)}
              placeholder="https://api.example.com/v1"
              className="rounded border border-line bg-inset px-3 py-2 font-mono text-xs text-ink"
            />
          </div>
        )}
      </section>

      {/* Google Play Store & Offline PWA Guide */}
      <section className="flex flex-col gap-3 rounded-lg border border-line bg-surface p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-sm font-semibold text-ink">Install on Phone & Offline PWA Readiness</h2>
          <PWAInstallButton variant="panel" />
        </div>
        <p className="text-xs leading-relaxed text-muted">
          Install UADE directly on Android (Chrome, Edge, Samsung Internet) or iPhone/iPad (Safari) to run full-screen from your home screen. AI Studio cannot upload directly to your Google Play Console / Play Store Library; a ready-to-build <span className="font-mono text-ink">twa-manifest.json</span> + checklist is included inside <span className="font-mono text-ink">uade-android-core/docs/PLAY_STORE_CHECKLIST.md</span> to package a signed <span className="font-mono text-ink">.aab</span> with Bubblewrap CLI or Android Studio.
        </p>
        <p className="text-xs text-subtle">
          Works offline: CodeMirror editor shell, IntelliSense autocomplete & hover docs, document outline, find references, formatting, merge conflict resolution, and cached project files. Live compilation/PTY shell require the local server host or an Android-native toolchain build.
        </p>
      </section>

      {/* Security & Android Limitations Documentation */}
      <section className="flex flex-col gap-2 rounded-lg border border-line bg-surface p-5 pb-6">
        <h2 className="text-sm font-semibold text-ink">Security Isolation & Android 10+ Limitations</h2>
        <ul className="space-y-1.5 text-xs leading-relaxed text-muted">
          <li>• All file operations are canonicalized and strictly confined inside the workspace directory (path traversal and symlink escapes blocked).</li>
          <li>• Compiler, build, Git, and debugger processes invoke binaries directly via argument arrays without shell interpolation, with scrubbed environment variables and 256 KB output caps.</li>
          <li>• Android 10+ SELinux W^X restricts executing binaries written to writable app-data paths; native toolchains on device ship in jniLibs / nativeLibraryDir or signed feature modules.</li>
          <li>• Remote cloud build endpoints block loopback, private, and cloud metadata IP ranges.</li>
          <li>• Web HTML/CSS/JS live previews run inside a sandboxed iframe with restricted CSP.</li>
        </ul>
      </section>
    </div>
  );
}
