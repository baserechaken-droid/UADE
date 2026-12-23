import { Suspense, lazy, useEffect, useRef, useState } from 'react';
import { onAuthStateChanged, type User } from 'firebase/auth';
import {
  Bug,
  Code2,
  Cpu,
  FolderGit2,
  Home,
  MessageSquare,
  Moon,
  MoreHorizontal,
  Package,
  Settings,
  Shield,
  Sun,
  TerminalSquare,
  X,
} from 'lucide-react';
import type {
  AppSettings,
  BuildToolInfo,
  DebugEvent,
  DebugFrame,
  DebugVariable,
  DebuggerToolInfo,
  NavSection,
  PluginManifest,
  ProjectSummary,
  SystemMetrics,
  ToolchainInfo,
} from '../shared/types';
import { api, type ProjectTemplateSummary } from './lib/api';
import { OfflineBanner, PWAInstallButton } from './components/PWAInstallButton';
import { AuthGate } from './components/AuthGate';
import { ErrorBoundary } from './components/ErrorBoundary';
import { LegalAndLaunchModal } from './components/LegalAndLaunchSheet';
import {
  auth,
  signOutAccount,
  syncUserProfileToFirestore,
  testFirestoreConnection,
} from './lib/firebase';

const HomeView = lazy(() => import('./components/HomeView').then((m) => ({ default: m.HomeView })));
const ProjectsView = lazy(() => import('./components/ProjectsView').then((m) => ({ default: m.ProjectsView })));
const EditorWorkspace = lazy(() => import('./components/EditorWorkspace').then((m) => ({ default: m.EditorWorkspace })));
const TerminalView = lazy(() => import('./components/TerminalView').then((m) => ({ default: m.TerminalView })));
const CompilerManagerView = lazy(() =>
  import('./components/CompilerManagerView').then((m) => ({ default: m.CompilerManagerView }))
);
const PackageManagerView = lazy(() =>
  import('./components/PackageManagerView').then((m) => ({ default: m.PackageManagerView }))
);
const DebuggerView = lazy(() => import('./components/DebuggerView').then((m) => ({ default: m.DebuggerView })));
const SettingsView = lazy(() => import('./components/SettingsView').then((m) => ({ default: m.SettingsView })));

const DEFAULT_SETTINGS: AppSettings = {
  theme: 'dark',
  accent: 'amber',
  fontSize: 14,
  tabSize: 2,
  wordWrap: false,
  autosave: true,
  lineNumbers: true,
  execTimeoutSec: 12,
  cloudBuildEnabled: false,
  cloudBuildUrl: '',
  aiAssistantEnabled: false,
  aiProvider: '',
  aiEndpoint: '',
};

const NAV_ITEMS: { id: NavSection; label: string; icon: typeof Home }[] = [
  { id: 'home', label: 'Start', icon: Home },
  { id: 'projects', label: 'Projects', icon: FolderGit2 },
  { id: 'editor', label: 'Editor', icon: Code2 },
  { id: 'terminal', label: 'Terminal', icon: TerminalSquare },
  { id: 'compilers', label: 'Compilers', icon: Cpu },
  { id: 'packages', label: 'Packages', icon: Package },
  { id: 'debugger', label: 'Debugger', icon: Bug },
  { id: 'settings', label: 'Settings', icon: Settings },
];

export default function App() {
  const [nav, setNav] = useState<NavSection>('home');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [legalTab, setLegalTab] = useState<'privacy' | 'terms' | 'delete' | 'feedback' | null>(null);

  const [settings, setSettings] = useState<AppSettings>(() => {
    try {
      const saved = localStorage.getItem('uade_settings_v1');
      return saved ? { ...DEFAULT_SETTINGS, ...JSON.parse(saved) } : DEFAULT_SETTINGS;
    } catch {
      return DEFAULT_SETTINGS;
    }
  });

  const [system, setSystem] = useState<SystemMetrics | null>(null);
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [templates, setTemplates] = useState<ProjectTemplateSummary[]>([]);
  const [toolchains, setToolchains] = useState<ToolchainInfo[]>([]);
  const [buildTools, setBuildTools] = useState<BuildToolInfo[]>([]);
  const [debuggers, setDebuggers] = useState<DebuggerToolInfo[]>([]);
  const [plugins, setPlugins] = useState<PluginManifest[]>([]);

  const [authReady, setAuthReady] = useState(false);
  const [authUser, setAuthUser] = useState<User | null>(null);
  const [isAdmin, setIsAdmin] = useState(false);
  const [activeProjectId, setActiveProjectId] = useState<string | null>(null);
  const [editorTargetFile, setEditorTargetFile] = useState<string | null>(null);
  const [toast, setToast] = useState<{ msg: string; tone: 'ok' | 'err' | 'info' } | null>(null);

  // Shared Interactive Python Debugger State
  const [breakpoints, setBreakpoints] = useState<Record<string, number[]>>({
    'main.py': [9, 10],
  });
  const [activeDebugId, setActiveDebugId] = useState<string | null>(null);
  const [debugStatus, setDebugStatus] = useState<'idle' | 'running' | 'paused' | 'exited'>('idle');
  const [pausedLocation, setPausedLocation] = useState<{ file: string; line: number; function?: string } | null>(null);
  const [debugFrames, setDebugFrames] = useState<DebugFrame[]>([]);
  const [debugVars, setDebugVars] = useState<DebugVariable[]>([]);
  const [debugConsole, setDebugConsole] = useState<string[]>([]);
  const debugSseRef = useRef<EventSource | null>(null);

  const notify = (msg: string, tone: 'ok' | 'err' | 'info' = 'info') => {
    setToast({ msg, tone });
  };

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 3600);
    return () => clearTimeout(t);
  }, [toast]);

  // Apply theme & custom accent color
  useEffect(() => {
    const root = document.documentElement;
    root.classList.toggle('dark', settings.theme === 'dark');
    root.setAttribute('data-accent', settings.accent);
    try {
      localStorage.setItem('uade_settings_v1', JSON.stringify(settings));
    } catch {
      // ignore storage quota
    }
  }, [settings]);

  const loadSystem = async () => {
    const sys = await api.getSystem();
    setSystem(sys);
  };

  const loadProjects = async () => {
    const list = await api.getProjects();
    setProjects(list);
    if (!activeProjectId && list.length > 0) {
      setActiveProjectId(list[0].id);
    } else if (activeProjectId && !list.some((p) => p.id === activeProjectId)) {
      setActiveProjectId(list[0]?.id || null);
    }
  };

  const loadToolchains = async (reprobe = false) => {
    const res = reprobe ? await api.probeToolchains() : await api.getToolchains();
    setToolchains(res.toolchains);
    setBuildTools(res.buildTools);
    setDebuggers(res.debuggers);
    setPlugins(res.plugins);
  };

  const loadAuthenticatedWorkspace = async () => {
    const [me] = await Promise.all([
      api.getMe(),
      loadSystem(),
      loadProjects(),
      api.getTemplates().then(setTemplates),
      loadToolchains(false),
    ]);
    setIsAdmin(Boolean(me?.isAdmin));
  };

  useEffect(() => {
    testFirestoreConnection().catch(() => {});
    const unsubscribe = onAuthStateChanged(auth, async (u) => {
      setAuthUser(u);
      setAuthReady(true);
      if (u && u.emailVerified) {
        syncUserProfileToFirestore(u).catch(() => {});
        loadAuthenticatedWorkspace().catch((err) => notify(err.message, 'err'));
      } else {
        setIsAdmin(false);
        setSystem(null);
        setProjects([]);
        setActiveProjectId(null);
        debugSseRef.current?.close();
        debugSseRef.current = null;
      }
    });
    return unsubscribe;
  }, []);

  const handleToggleBreakpoint = (file: string, line: number) => {
    setBreakpoints((prev) => {
      const current = prev[file] || [];
      const exists = current.includes(line);
      const nextList = exists ? current.filter((l) => l !== line) : [...current, line].sort((a, b) => a - b);
      const next = { ...prev, [file]: nextList };
      if (nextList.length === 0) delete next[file];
      if (activeDebugId && debugStatus !== 'exited') {
        api.debugCommand(activeDebugId, { cmd: 'set_breakpoints', breakpoints: next }).catch(() => {});
      }
      return next;
    });
  };

  const handleStartDebug = async (projectId: string, entryFile: string) => {
    try {
      if (debugSseRef.current) {
        debugSseRef.current.close();
        debugSseRef.current = null;
      }
      setDebugConsole([]);
      setDebugFrames([]);
      setDebugVars([]);
      setPausedLocation(null);
      setDebugStatus('running');
      setNav('debugger');

      const started = await api.startDebug({ projectId, entryFile, breakpoints });
      setActiveDebugId(started.id);
      const { ticket } = await api.getStreamTicket('debug-stream', started.id);

      const es = new EventSource(
        `/api/debug/${encodeURIComponent(started.id)}/stream?ticket=${encodeURIComponent(ticket)}`
      );
      debugSseRef.current = es;
      es.onmessage = (evt) => {
        try {
          const ev = JSON.parse(evt.data) as DebugEvent;
          if (ev.type === 'paused') {
            setDebugStatus('paused');
            if (ev.file && ev.line) {
              setPausedLocation({ file: ev.file, line: ev.line, function: ev.function });
            }
            setDebugFrames(ev.frames || []);
            setDebugVars(ev.variables || []);
          } else if (ev.type === 'stdout' && ev.text) {
            setDebugConsole((prev) => [...prev.slice(-199), ev.text!]);
          } else if (ev.type === 'stderr' && ev.text) {
            setDebugConsole((prev) => [...prev.slice(-199), `[stderr] ${ev.text!}`]);
          } else if (ev.type === 'exception' && ev.text) {
            setDebugConsole((prev) => [...prev.slice(-199), `[exception ${ev.file}:${ev.line}] ${ev.text}\n`]);
          } else if (ev.type === 'eval_result') {
            const line = ev.error ? `> ${ev.expression} => ERROR: ${ev.error}\n` : `> ${ev.expression} => ${ev.result}\n`;
            setDebugConsole((prev) => [...prev.slice(-199), line]);
          } else if (ev.type === 'exited') {
            setDebugStatus('exited');
            setPausedLocation(null);
            setDebugConsole((prev) => [...prev.slice(-199), `\n[debug session exited with code ${ev.exitCode ?? 0}]\n`]);
            es.close();
          } else if (ev.type === 'error' && ev.error) {
            setDebugConsole((prev) => [...prev.slice(-199), `[error] ${ev.error}\n`]);
          }
        } catch {
          // ignore parse error
        }
      };
    } catch (err: any) {
      setDebugStatus('idle');
      notify(err.message, 'err');
    }
  };

  const handleSendDebugCmd = async (cmd: Record<string, unknown>) => {
    if (!activeDebugId) return;
    if (['continue', 'step_over', 'step_into', 'step_out'].includes(String(cmd.cmd))) {
      setDebugStatus('running');
    }
    await api.debugCommand(activeDebugId, cmd);
  };

  const activeProject = projects.find((p) => p.id === activeProjectId) || null;
  const activeNavLabel = NAV_ITEMS.find((i) => i.id === nav)?.label || 'Home';

  return (
    <AuthGate
      authReady={authReady}
      user={authUser}
      onVerifiedRefresh={async () => {
        if (auth.currentUser) {
          await syncUserProfileToFirestore(auth.currentUser);
          setAuthUser(auth.currentUser);
          await loadAuthenticatedWorkspace();
        }
      }}
    >
    <div className="flex h-full w-full overflow-hidden bg-canvas text-ink">
      {/* Desktop Sidebar Rail */}
      <aside className="hidden w-56 shrink-0 flex-col border-r border-line bg-surface lg:flex">
        <div className="flex h-12 shrink-0 items-center border-b border-line px-4">
          <span className="whitespace-nowrap text-base font-semibold tracking-tight text-ink">UADE</span>
        </div>
        <nav aria-label="Primary" className="flex flex-1 flex-col gap-0.5 overflow-y-auto p-2">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = nav === item.id;
            return (
              <button
                key={item.id}
                type="button"
                aria-current={active ? 'page' : undefined}
                onClick={() => setNav(item.id)}
                className={`flex min-h-[40px] items-center gap-2.5 rounded-lg px-3 text-sm font-medium transition-colors ${
                  active ? 'bg-accent-soft text-accent-text' : 'text-muted hover:bg-elevated hover:text-ink'
                }`}
              >
                <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span className="whitespace-nowrap">{item.label}</span>
              </button>
            );
          })}
        </nav>
        <div className="shrink-0 space-y-2 border-t border-line p-3 text-xs text-muted">
          <div className="truncate font-medium text-ink">{activeProject?.name || 'No project selected'}</div>
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => setLegalTab('feedback')}
              className="hover:text-accent-text"
            >
              Feedback
            </button>
            <button
              type="button"
              onClick={() => setLegalTab('privacy')}
              className="hover:text-accent-text"
            >
              Privacy
            </button>
            <button
              type="button"
              onClick={() => setLegalTab('terms')}
              className="hover:text-accent-text"
            >
              Terms
            </button>
          </div>
        </div>
      </aside>

      {/* Mobile More Bottom Sheet / Drawer */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-50 flex items-end lg:hidden" role="dialog" aria-modal="true" aria-label="More options">
          <div className="fixed inset-0 bg-black/60" onClick={() => setMobileMenuOpen(false)} />
          <div className="relative z-10 flex max-h-[82dvh] w-full flex-col rounded-t-2xl border-t border-line bg-surface pb-safe">
            <div className="mx-auto mt-2.5 h-1 w-10 rounded-full bg-line" aria-hidden="true" />
            <div className="flex items-center justify-between border-b border-line px-4 py-3">
              <span className="text-base font-semibold text-ink">More</span>
              <button
                type="button"
                aria-label="Close menu"
                onClick={() => setMobileMenuOpen(false)}
                className="flex min-h-[44px] min-w-[44px] items-center justify-center rounded-lg text-muted hover:text-ink"
              >
                <X className="h-5 w-5" aria-hidden="true" />
              </button>
            </div>
            <nav aria-label="Secondary" className="grid grid-cols-1 gap-1 overflow-y-auto p-3">
              {NAV_ITEMS.filter((i) => !['projects', 'editor', 'terminal'].includes(i.id)).map((item) => {
                const Icon = item.icon;
                const active = nav === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      setNav(item.id);
                      setMobileMenuOpen(false);
                    }}
                    className={`flex min-h-[48px] items-center gap-3 rounded-lg px-4 text-sm font-medium ${
                      active ? 'bg-accent-soft text-accent-text' : 'text-ink hover:bg-elevated'
                    }`}
                  >
                    <Icon className="h-5 w-5 shrink-0 text-muted" aria-hidden="true" />
                    <span>{item.label}</span>
                  </button>
                );
              })}
              <div className="my-2 h-px bg-line" />
              <button
                type="button"
                onClick={() => {
                  setMobileMenuOpen(false);
                  setLegalTab('feedback');
                }}
                className="flex min-h-[48px] items-center gap-3 rounded-lg px-4 text-sm font-medium text-ink hover:bg-elevated"
              >
                <MessageSquare className="h-5 w-5 shrink-0 text-muted" aria-hidden="true" />
                <span>Send feedback</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setMobileMenuOpen(false);
                  setLegalTab('privacy');
                }}
                className="flex min-h-[48px] items-center gap-3 rounded-lg px-4 text-sm font-medium text-ink hover:bg-elevated"
              >
                <Shield className="h-5 w-5 shrink-0 text-muted" aria-hidden="true" />
                <span>Privacy, Terms &amp; Account</span>
              </button>
            </nav>
          </div>
        </div>
      )}

      {/* Main Content Shell */}
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        {/* Compact Top Bar */}
        <header className="flex h-12 shrink-0 items-center justify-between gap-4 border-b border-line bg-surface px-3 sm:px-4">
          <div className="flex min-w-0 items-center gap-2 text-sm">
            <span className="truncate font-semibold text-ink">{activeNavLabel}</span>
            {activeProject && (nav === 'editor' || nav === 'terminal' || nav === 'debugger') && (
              <>
                <span className="text-subtle" aria-hidden="true">/</span>
                <span className="truncate font-mono text-xs text-muted">{activeProject.name}</span>
              </>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <PWAInstallButton />
            <button
              type="button"
              onClick={() => setSettings((s) => ({ ...s, theme: s.theme === 'dark' ? 'light' : 'dark' }))}
              aria-label={`Switch to ${settings.theme === 'dark' ? 'light' : 'dark'} theme`}
              className="flex min-h-[40px] min-w-[40px] items-center justify-center rounded-lg border border-line bg-elevated text-muted hover:border-accent hover:text-ink"
            >
              {settings.theme === 'dark' ? <Sun className="h-4 w-4" aria-hidden="true" /> : <Moon className="h-4 w-4" aria-hidden="true" />}
            </button>
          </div>
        </header>

        {/* Active View Viewport */}
        <main className="min-h-0 flex-1 overflow-auto pb-16 lg:pb-0">
          <ErrorBoundary scope={activeNavLabel}>
            <Suspense
              fallback={
                <div className="flex h-full min-h-[240px] items-center justify-center p-6 text-sm text-muted">
                  Loading {activeNavLabel}…
                </div>
              }
            >
              {nav === 'home' && (
                <HomeView
                  system={system}
                  projects={projects}
                  templates={templates}
                  toolchains={toolchains}
                  onOpenProject={(id, target = 'editor') => {
                    setActiveProjectId(id);
                    setEditorTargetFile(null);
                    setNav(target);
                  }}
                  onNavigate={setNav}
                  onProjectCreated={async (id) => {
                    await loadProjects();
                    setActiveProjectId(id);
                    setEditorTargetFile(null);
                    setNav('editor');
                  }}
                  onToolchainsUpdated={() => {
                    loadToolchains(false).catch(() => {});
                  }}
                  onNotify={notify}
                />
              )}

              {nav === 'projects' && (
                <ProjectsView
                  projects={projects}
                  templates={templates}
                  activeProjectId={activeProjectId}
                  onSelectProject={setActiveProjectId}
                  onOpenInEditor={(id, file) => {
                    setActiveProjectId(id);
                    setEditorTargetFile(file || null);
                    setNav('editor');
                  }}
                  onRefreshProjects={loadProjects}
                  onNotify={notify}
                />
              )}

              {nav === 'editor' && (
                <EditorWorkspace
                  project={activeProject}
                  initialFile={editorTargetFile}
                  settings={settings}
                  breakpoints={breakpoints}
                  pausedLocation={pausedLocation}
                  onToggleBreakpoint={handleToggleBreakpoint}
                  onLaunchDebug={handleStartDebug}
                  onNotify={notify}
                />
              )}

              {nav === 'terminal' && (
                <div className="h-full">
                  <TerminalView activeProjectId={activeProjectId} onNotify={notify} />
                </div>
              )}

              {nav === 'compilers' && (
                <CompilerManagerView
                  toolchains={toolchains}
                  buildTools={buildTools}
                  plugins={plugins}
                  onRefresh={() => loadToolchains(true)}
                  onRunTests={async () => {
                    const res = await api.testToolchains();
                    setToolchains(res.toolchains);
                    setBuildTools(res.buildTools);
                    setDebuggers(res.debuggers);
                    setPlugins(res.plugins);
                    const passed = res.results.filter((r) => r.status === 'pass').length;
                    const failed = res.results.filter((r) => r.status === 'fail').length;
                    notify(`Verified ${passed} toolchain(s), ${failed} failed`, failed > 0 ? 'err' : 'ok');
                  }}
                  onNotify={notify}
                />
              )}

              {nav === 'packages' && (
                <PackageManagerView
                  projects={projects}
                  activeProjectId={activeProjectId}
                  onNotify={notify}
                />
              )}

              {nav === 'debugger' && (
                <DebuggerView
                  projects={projects}
                  activeProjectId={activeProjectId}
                  debuggers={debuggers}
                  breakpoints={breakpoints}
                  activeDebugId={activeDebugId}
                  debugStatus={debugStatus}
                  pausedLocation={pausedLocation}
                  frames={debugFrames}
                  variables={debugVars}
                  consoleLines={debugConsole}
                  onStartDebug={handleStartDebug}
                  onSendDebugCmd={handleSendDebugCmd}
                  onClearBreakpoint={handleToggleBreakpoint}
                  onOpenFile={(pid, file) => {
                    setActiveProjectId(pid);
                    setEditorTargetFile(file);
                    setNav('editor');
                  }}
                />
              )}

              {nav === 'settings' && (
                <SettingsView
                  settings={settings}
                  system={system}
                  userEmail={authUser?.email || undefined}
                  isAdmin={isAdmin}
                  onSignOut={() => signOutAccount()}
                  onOpenLegal={(t) => setLegalTab(t)}
                  onChange={setSettings}
                  onRefreshSystem={loadSystem}
                  onNotify={notify}
                />
              )}
            </Suspense>
          </ErrorBoundary>
        </main>

        {/* Mobile 4-tab Bottom Thumb-Zone Navigation */}
        <nav
          aria-label="Mobile navigation"
          className="fixed bottom-0 left-0 right-0 z-30 grid h-16 grid-cols-4 items-center border-t border-line bg-surface pb-safe lg:hidden"
        >
          {[
            { id: 'projects', label: 'Projects', icon: FolderGit2 },
            { id: 'editor', label: 'Editor', icon: Code2 },
            { id: 'terminal', label: 'Terminal', icon: TerminalSquare },
          ].map((item) => {
            const Icon = item.icon;
            const active = nav === item.id;
            return (
              <button
                key={item.id}
                type="button"
                aria-current={active ? 'page' : undefined}
                onClick={() => setNav(item.id as NavSection)}
                className={`flex h-full min-h-[48px] flex-col items-center justify-center gap-1 text-xs font-medium ${
                  active ? 'text-accent-text' : 'text-muted'
                }`}
              >
                <Icon className="h-5 w-5" aria-hidden="true" />
                <span>{item.label}</span>
              </button>
            );
          })}
          <button
            type="button"
            aria-expanded={mobileMenuOpen}
            onClick={() => setMobileMenuOpen(true)}
            className={`flex h-full min-h-[48px] flex-col items-center justify-center gap-1 text-xs font-medium ${
              !['projects', 'editor', 'terminal'].includes(nav) ? 'text-accent-text' : 'text-muted'
            }`}
          >
            <MoreHorizontal className="h-5 w-5" aria-hidden="true" />
            <span>More</span>
          </button>
        </nav>
      </div>

      <OfflineBanner />

      {legalTab && (
        <LegalAndLaunchModal
          tab={legalTab}
          onClose={() => setLegalTab(null)}
          onAccountDeleted={() => signOutAccount()}
          onNotify={notify}
        />
      )}

      {/* Transient Toast Notification */}
      {toast && (
        <div
          role={toast.tone === 'err' ? 'alert' : 'status'}
          className={`fixed bottom-20 left-4 right-4 z-50 rounded-lg border px-4 py-3 text-sm font-medium shadow-lg sm:left-auto sm:max-w-sm lg:bottom-4 ${
            toast.tone === 'ok'
              ? 'border-ok/40 bg-surface text-ok'
              : toast.tone === 'err'
                ? 'border-err/40 bg-surface text-err'
                : 'border-line bg-surface text-ink'
          }`}
        >
          {toast.msg}
        </div>
      )}
    </div>
    </AuthGate>
  );
}
