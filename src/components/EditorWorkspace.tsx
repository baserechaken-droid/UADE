import { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import {
  Bug,
  ChevronDown,
  ChevronRight,
  Columns2,
  CornerDownLeft,
  Download,
  FilePlus,
  Folder,
  FolderOpen,
  FolderPlus,
  Hammer,
  Maximize2,
  PanelLeft,
  Play,
  RotateCw,
  Save,
  Square,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import type {
  AppSettings,
  ArtifactInfo,
  BuildConfig,
  DiagnosticItem,
  ExecutionResult,
  FileNode,
  ProjectSummary,
  RunEvent,
} from '../../shared/types';
import { api, downloadWithAuth } from '../lib/api';
import { computeLineDiff, detectLanguageLabel, formatBytes } from '../lib/format';
import {
  extractSymbols,
  formatCodeOffline,
  parseMergeConflicts,
  resolveMergeConflict,
} from '../lib/intellisense';
import { deleteLocalDraft, getLocalDraft, saveLocalDraft } from '../lib/drafts';
import { CodeEditorPane } from './CodeEditorPane';
import { TerminalView } from './TerminalView';

interface OpenTab {
  path: string;
  content: string;
  savedContent: string;
  mtime?: string;
}

interface EditorWorkspaceProps {
  project: ProjectSummary | null;
  initialFile?: string | null;
  settings: AppSettings;
  breakpoints: Record<string, number[]>;
  pausedLocation: { file: string; line: number } | null;
  onToggleBreakpoint: (file: string, line: number) => void;
  onLaunchDebug: (projectId: string, entryFile: string) => void;
  onNotify: (msg: string, tone?: 'ok' | 'err' | 'info') => void;
}

type BottomTab = 'output' | 'diagnostics' | 'preview' | 'artifacts' | 'terminal' | 'refs';

const OFFLINE_CACHE_KEY = 'uade_offline_files_v1';

function cacheOfflineFile(projectId: string, relPath: string, content: string): void {
  try {
    const raw = localStorage.getItem(OFFLINE_CACHE_KEY);
    const map = raw ? JSON.parse(raw) : {};
    map[`${projectId}:${relPath}`] = content.slice(0, 120_000);
    localStorage.setItem(OFFLINE_CACHE_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage quota
  }
}

function readOfflineFile(projectId: string, relPath: string): string | null {
  try {
    const raw = localStorage.getItem(OFFLINE_CACHE_KEY);
    if (!raw) return null;
    const map = JSON.parse(raw);
    return typeof map[`${projectId}:${relPath}`] === 'string' ? map[`${projectId}:${relPath}`] : null;
  } catch {
    return null;
  }
}

export function EditorWorkspace({
  project,
  initialFile,
  settings,
  breakpoints,
  pausedLocation,
  onToggleBreakpoint,
  onLaunchDebug,
  onNotify,
}: EditorWorkspaceProps) {
  const [tree, setTree] = useState<FileNode[]>([]);
  const [artifacts, setArtifacts] = useState<ArtifactInfo[]>([]);
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(new Set(['src', 'app', 'docs']));
  const [showExplorer, setShowExplorer] = useState(() => (typeof window !== 'undefined' ? window.innerWidth >= 768 : true));
  const [showBottom, setShowBottom] = useState(true);
  const [bottomTab, setBottomTab] = useState<BottomTab>('output');
  const [diffMode, setDiffMode] = useState(false);

  const [tabs, setTabs] = useState<OpenTab[]>([]);
  const [activeFile, setActiveFile] = useState<string | null>(null);
  const [cursor, setCursor] = useState<{ line: number; col: number; word?: string }>({ line: 1, col: 1 });
  const [showOutline, setShowOutline] = useState(false);
  const [jumpToLine, setJumpToLine] = useState<{ line: number; nonce: number } | null>(null);
  const [references, setReferences] = useState<{ file: string; line: number; preview: string; symbol: string }[]>([]);

  const [buildConfig, setBuildConfig] = useState<BuildConfig | null>(null);
  const [showBuildFlags, setShowBuildFlags] = useState(false);
  const [stdinText, setStdinText] = useState('');
  const [running, setRunning] = useState(false);
  const [currentExecId, setCurrentExecId] = useState<string | null>(null);
  const [activeRunId, setActiveRunId] = useState<string | null>(null);
  const [runPhase, setRunPhase] = useState<'idle' | 'queued' | 'compiling' | 'running' | 'exited'>('idle');
  const [sheetHeight, setSheetHeight] = useState<number>(() => (typeof window !== 'undefined' && window.innerWidth < 640 ? 220 : 256));
  const dragStartRef = useRef<{ y: number; h: number } | null>(null);
  const [conflictInfo, setConflictInfo] = useState<{ path: string; serverContent: string; serverMtime?: string } | null>(null);
  const [runChunks, setRunChunks] = useState<{ kind: 'stdout' | 'stderr' | 'stdin' | 'status'; text: string }[]>([]);
  const [runMeta, setRunMeta] = useState<{
    toolchain: string;
    commandDisplay: string;
    exitCode: number | null;
    durationMs: number;
    timedOut?: boolean;
    cancelled?: boolean;
    cached?: boolean;
  } | null>(null);
  const [sqlResult, setSqlResult] = useState<ExecutionResult['sqlResult'] | null>(null);
  const [liveInputLine, setLiveInputLine] = useState('');
  const [diagnostics, setDiagnostics] = useState<DiagnosticItem[]>([]);
  const [previewNonce, setPreviewNonce] = useState(0);
  const [previewFile, setPreviewFile] = useState('index.html');
  const [previewExpanded, setPreviewExpanded] = useState(false);
  const [previewTicketReady, setPreviewTicketReady] = useState<string | null>(null);

  const [newItemName, setNewItemName] = useState('');
  const [newItemMode, setNewItemMode] = useState<'file' | 'folder' | null>(null);
  const uploadInputRef = useRef<HTMLInputElement | null>(null);
  const runEventSourceRef = useRef<EventSource | null>(null);
  const outputEndRef = useRef<HTMLDivElement | null>(null);
  const liveInputRef = useRef<HTMLInputElement | null>(null);
  const loadedProjectIdRef = useRef<string | null>(null);

  const appendRunChunk = (kind: 'stdout' | 'stderr' | 'stdin' | 'status', text: string) => {
    if (!text) return;
    setRunChunks((prev) => {
      if (prev.length > 0 && prev[prev.length - 1].kind === kind) {
        const next = prev.slice();
        next[next.length - 1] = { kind, text: next[next.length - 1].text + text };
        return next;
      }
      return [...prev, { kind, text }];
    });
  };

  useEffect(() => {
    outputEndRef.current?.scrollIntoView({ block: 'end' });
  }, [runChunks, sqlResult, runPhase]);

  useEffect(() => {
    if (!project || (bottomTab !== 'preview' && !previewExpanded)) return;
    let cancelled = false;
    api
      .getStreamTicket('preview', project.id)
      .then((res) => {
        if (!cancelled) setPreviewTicketReady(res.ticket);
      })
      .catch(() => {
        if (!cancelled) setPreviewTicketReady(null);
      });
    return () => {
      cancelled = true;
    };
  }, [project?.id, bottomTab, previewExpanded, previewNonce]);

  useEffect(() => {
    return () => {
      runEventSourceRef.current?.close();
      runEventSourceRef.current = null;
    };
  }, []);

  const loadWorkspace = async (pid: string, targetFile?: string | null) => {
    try {
      runEventSourceRef.current?.close();
      runEventSourceRef.current = null;
      setRunning(false);
      setActiveRunId(null);
      setRunPhase('idle');
      setRunChunks([]);
      setRunMeta(null);
      setSqlResult(null);

      const [fileData, cfg] = await Promise.all([api.getProjectFiles(pid), api.getBuildConfig(pid)]);
      setTree(fileData.tree);
      setArtifacts(fileData.artifacts);
      setBuildConfig(cfg);
      setDiagnostics([]);

      const entry = targetFile || fileData.meta.entryFile || firstFilePath(fileData.tree);
      if (entry) {
        const opened = await api.readFile(pid, entry);
        cacheOfflineFile(pid, opened.path, opened.content);
        const draft = await getLocalDraft(pid, opened.path);
        const hasDraft = Boolean(draft && draft.content !== opened.content);
        setTabs([{ path: opened.path, content: hasDraft ? draft!.content : opened.content, savedContent: opened.content, mtime: opened.updatedAt }]);
        setActiveFile(opened.path);
        if (hasDraft) {
          onNotify(`Restored local draft for ${opened.path}`, 'info');
        }
        if (opened.path.endsWith('.html')) setBottomTab('preview');
        else setBottomTab('output');
      } else {
        setTabs([]);
        setActiveFile(null);
      }
    } catch (err: any) {
      onNotify(err.message, 'err');
    }
  };

  useEffect(() => {
    if (!project?.id) return;
    if (loadedProjectIdRef.current !== project.id) {
      loadedProjectIdRef.current = project.id;
      loadWorkspace(project.id, initialFile);
    } else if (initialFile) {
      openFile(initialFile);
    }
  }, [project?.id, initialFile]);

  const openFile = async (relPath: string) => {
    if (!project) return;
    const existing = tabs.find((t) => t.path === relPath);
    if (existing) {
      setActiveFile(relPath);
      return;
    }
    try {
      const data = await api.readFile(project.id, relPath);
      cacheOfflineFile(project.id, data.path, data.content);
      const draft = await getLocalDraft(project.id, data.path);
      const hasDraft = Boolean(draft && draft.content !== data.content);
      setTabs((prev) => [
        ...prev,
        { path: data.path, content: hasDraft ? draft!.content : data.content, savedContent: data.content, mtime: data.updatedAt },
      ]);
      setActiveFile(data.path);
      if (hasDraft) onNotify(`Restored local draft for ${data.path}`, 'info');
    } catch (err: any) {
      const cached = readOfflineFile(project.id, relPath);
      if (cached !== null) {
        setTabs((prev) => [...prev, { path: relPath, content: cached, savedContent: cached }]);
        setActiveFile(relPath);
        onNotify(`Loaded ${relPath} from offline cache`, 'info');
      } else {
        onNotify(err.message, 'err');
      }
    }
  };

  const closeTab = (relPath: string) => {
    setTabs((prev) => {
      const next = prev.filter((t) => t.path !== relPath);
      if (activeFile === relPath) {
        setActiveFile(next.length > 0 ? next[next.length - 1].path : null);
      }
      return next;
    });
  };

  const activeTab = tabs.find((t) => t.path === activeFile) || null;

  const updateActiveContent = (value: string) => {
    if (!activeFile) return;
    setTabs((prev) => prev.map((t) => (t.path === activeFile ? { ...t, content: value } : t)));
    if (project) {
      saveLocalDraft(project.id, activeFile, value, activeTab?.mtime).catch(() => {});
    }
  };

  // Warn user before leaving page with unsaved work
  useEffect(() => {
    const hasDirty = tabs.some((t) => t.content !== t.savedContent);
    if (!hasDirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [tabs]);

  const saveActiveFile = async (silent = false, forceOverwrite = false) => {
    if (!project || !activeTab) return;
    cacheOfflineFile(project.id, activeTab.path, activeTab.content);
    try {
      const res = await api.saveFile(
        project.id,
        activeTab.path,
        activeTab.content,
        forceOverwrite ? undefined : activeTab.mtime
      );
      setTabs((prev) =>
        prev.map((t) =>
          t.path === activeTab.path ? { ...t, savedContent: t.content, mtime: res.updatedAt || t.mtime } : t
        )
      );
      setConflictInfo(null);
      deleteLocalDraft(project.id, activeTab.path).catch(() => {});
      if (!silent) onNotify(`Saved ${activeTab.path}`, 'ok');
    } catch (err: any) {
      if (String(err.message || '').toLowerCase().includes('changed on disk')) {
        try {
          const latest = await api.readFile(project.id, activeTab.path);
          setConflictInfo({ path: activeTab.path, serverContent: latest.content, serverMtime: latest.updatedAt });
          onNotify(`Conflict detected in ${activeTab.path}. Choose Keep mine or Reload disk version.`, 'err');
        } catch {
          onNotify(`Conflict saving ${activeTab.path}. Retry after reloading.`, 'err');
        }
        return;
      }
      onNotify(`Saved local draft offline: ${err.message}`, 'info');
    }
  };

  const handleGoToDefinition = (symbolName: string) => {
    if (!symbolName) return;
    for (const tab of tabs) {
      const hit = extractSymbols(tab.path, tab.content).find((s) => s.name === symbolName);
      if (hit) {
        setActiveFile(tab.path);
        setJumpToLine({ line: hit.line, nonce: Date.now() });
        onNotify(`Jumped to ${symbolName} (${tab.path}:${hit.line})`, 'info');
        return;
      }
    }
    onNotify(`No local definition found for "${symbolName}" in open tabs`, 'info');
  };

  const handleFindReferences = (symbolName: string) => {
    if (!symbolName) {
      onNotify('Place cursor on a symbol first to find references', 'info');
      return;
    }
    const found: { file: string; line: number; preview: string; symbol: string }[] = [];
    const rx = new RegExp(`\\b${symbolName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`);
    for (const tab of tabs) {
      const lines = tab.content.split('\n');
      for (let i = 0; i < lines.length; i++) {
        if (rx.test(lines[i])) {
          found.push({ file: tab.path, line: i + 1, preview: lines[i].trim().slice(0, 120), symbol: symbolName });
        }
      }
    }
    setReferences(found);
    setBottomTab('refs');
    setShowBottom(true);
    onNotify(`Found ${found.length} reference(s) for "${symbolName}"`, 'info');
  };

  // Optional debounced autosave
  useEffect(() => {
    if (!settings.autosave || !activeTab || activeTab.content === activeTab.savedContent) return;
    const timer = setTimeout(() => {
      saveActiveFile(true);
    }, 1200);
    return () => clearTimeout(timer);
  }, [activeTab?.content, settings.autosave]);

  const execute = async (action: 'build' | 'run', artifactName?: string) => {
    if (!project) return;
    // Save all dirty tabs before building/running
    const failedSaves: string[] = [];
    for (const tab of tabs) {
      if (tab.content !== tab.savedContent) {
        try {
          await api.saveFile(project.id, tab.path, tab.content);
        } catch (err: any) {
          failedSaves.push(tab.path);
          onNotify(`Could not save ${tab.path}: ${err.message}`, 'err');
        }
      }
    }
    if (failedSaves.length === 0) {
      setTabs((prev) => prev.map((t) => ({ ...t, savedContent: t.content })));
    } else {
      const failedSet = new Set(failedSaves);
      setTabs((prev) => prev.map((t) => (failedSet.has(t.path) ? t : { ...t, savedContent: t.content })));
    }

    runEventSourceRef.current?.close();
    runEventSourceRef.current = null;
    setActiveRunId(null);
    setRunChunks([]);
    setSqlResult(null);
    setDiagnostics([]);
    setShowBottom(true);

    const targetEntry = activeTab?.path || project.entryFile;

    if (action === 'build') {
      const execId = crypto.randomUUID();
      setCurrentExecId(execId);
      setRunning(true);
      setRunPhase('compiling');
      setRunMeta({ toolchain: 'Compiler', commandDisplay: `build ${targetEntry}`, exitCode: null, durationMs: 0 });
      setBottomTab('output');
      try {
        const res = await api.buildProject(project.id, {
          entryFile: targetEntry,
          timeoutMs: settings.execTimeoutSec * 1000,
          execId,
        });
        setRunPhase('exited');
        setRunMeta({
          toolchain: res.toolchain,
          commandDisplay: res.commandDisplay,
          exitCode: res.exitCode,
          durationMs: res.durationMs,
          timedOut: res.timedOut,
          cancelled: res.cancelled,
        });
        if (res.stdout) appendRunChunk('stdout', res.stdout);
        if (res.stderr) appendRunChunk('stderr', res.stderr);
        setDiagnostics(res.diagnostics);
        setArtifacts(res.artifacts);
        if (!res.ok && res.diagnostics.length > 0) setBottomTab('diagnostics');
        else setBottomTab('output');
        onNotify(
          res.ok ? `Build succeeded (${res.durationMs} ms)` : `Build exited with code ${res.exitCode ?? 'err'}`,
          res.ok ? 'ok' : 'err'
        );
      } catch (err: any) {
        setRunPhase('exited');
        appendRunChunk('stderr', `${err.message}\n`);
        onNotify(err.message, 'err');
      } finally {
        setRunning(false);
        setCurrentExecId(null);
      }
      return;
    }

    // Real-time interactive streaming execution
    setRunning(true);
    setRunPhase('queued');
    setRunMeta({
      toolchain: 'Queued…',
      commandDisplay: artifactName ? `./.uade/artifacts/${artifactName}` : targetEntry,
      exitCode: null,
      durationMs: 0,
    });
    setBottomTab('output');
    setLiveInputLine('');

    try {
      const { id } = await api.startInteractiveRun({
        projectId: project.id,
        entryFile: artifactName ? undefined : targetEntry,
        initialStdin: stdinText || undefined,
        timeoutMs: settings.execTimeoutSec * 1000,
        artifactName,
      });
      setActiveRunId(id);
      const { ticket } = await api.getStreamTicket('run-stream', id);

      const es = new EventSource(`/api/runs/${encodeURIComponent(id)}/stream?ticket=${encodeURIComponent(ticket)}`);
      runEventSourceRef.current = es;

      let compileFailedWithDiags = false;
      es.onmessage = (e) => {
        try {
          const ev = JSON.parse(e.data) as RunEvent;
          if (ev.type === 'status') {
            setRunPhase(ev.message?.toLowerCase().includes('queued') ? 'queued' : 'compiling');
            if (ev.message) appendRunChunk('status', `${ev.message}\n`);
          } else if (ev.type === 'compiled') {
            setRunPhase('running');
            setRunMeta({
              toolchain: ev.toolchain || 'Runtime',
              commandDisplay: ev.commandDisplay || targetEntry,
              exitCode: null,
              durationMs: ev.durationMs ?? 0,
              cached: ev.cached,
            });
            if (ev.diagnostics) setDiagnostics(ev.diagnostics);
            if (ev.stderr) appendRunChunk('stderr', `${ev.stderr}\n`);
            setTimeout(() => liveInputRef.current?.focus(), 30);
          } else if (ev.type === 'compile_error') {
            setRunMeta({
              toolchain: ev.toolchain || 'Compiler',
              commandDisplay: ev.commandDisplay || targetEntry,
              exitCode: 1,
              durationMs: ev.durationMs ?? 0,
            });
            if (ev.stderr) appendRunChunk('stderr', `${ev.stderr}\n`);
            if (ev.diagnostics && ev.diagnostics.length > 0) {
              setDiagnostics(ev.diagnostics);
              compileFailedWithDiags = true;
            }
          } else if (ev.type === 'stdout' && ev.text) {
            setRunPhase('running');
            appendRunChunk('stdout', ev.text);
          } else if (ev.type === 'stderr' && ev.text) {
            appendRunChunk('stderr', ev.text);
          } else if (ev.type === 'stdin_echo' && ev.text) {
            appendRunChunk('stdin', ev.text);
          } else if (ev.type === 'sql_result' && ev.sqlResult) {
            setSqlResult(ev.sqlResult);
          } else if (ev.type === 'preview_ready') {
            setPreviewFile(ev.previewFile || 'index.html');
            setPreviewNonce((n) => n + 1);
            setBottomTab('preview');
          } else if (ev.type === 'error' && ev.error) {
            appendRunChunk('stderr', `${ev.error}\n`);
          } else if (ev.type === 'exited') {
            es.close();
            if (runEventSourceRef.current === es) runEventSourceRef.current = null;
            setRunning(false);
            setActiveRunId(null);
            setRunPhase('exited');
            setRunMeta((prev) => ({
              toolchain: prev?.toolchain || 'Runtime',
              commandDisplay: prev?.commandDisplay || targetEntry,
              exitCode: ev.exitCode ?? null,
              durationMs: ev.durationMs ?? prev?.durationMs ?? 0,
              timedOut: ev.timedOut,
              cancelled: ev.cancelled,
              cached: prev?.cached,
            }));
            if (ev.artifacts) setArtifacts(ev.artifacts);
            if (compileFailedWithDiags) setBottomTab('diagnostics');
            const ok = ev.exitCode === 0 && !ev.timedOut && !ev.cancelled;
            onNotify(
              ok
                ? `Run succeeded (${ev.durationMs ?? 0} ms)`
                : ev.cancelled
                  ? 'Execution stopped'
                  : `Run exited with code ${ev.exitCode ?? 'err'}`,
              ok ? 'ok' : 'err'
            );
          }
        } catch {
          // ignore malformed frame
        }
      };

      es.onerror = () => {
        // Browser auto-retries SSE while open; if closed cleanly by server, handle above.
      };
    } catch (err: any) {
      setRunning(false);
      setActiveRunId(null);
      setRunPhase('exited');
      appendRunChunk('stderr', `${err.message}\n`);
      onNotify(err.message, 'err');
    }
  };

  const handleSendLiveInput = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!activeRunId) return;
    const payload = liveInputLine + '\n';
    setLiveInputLine('');
    try {
      await api.sendRunInput(activeRunId, { data: payload });
      liveInputRef.current?.focus();
    } catch (err: any) {
      onNotify(err.message, 'err');
    }
  };

  const handleSendEof = async () => {
    if (!activeRunId) return;
    try {
      await api.sendRunInput(activeRunId, { eof: true });
      appendRunChunk('status', '^D (EOF sent)\n');
    } catch (err: any) {
      onNotify(err.message, 'err');
    }
  };

  const handleCancel = async () => {
    if (activeRunId) {
      await api.killRun(activeRunId);
      onNotify('Stop signal sent', 'info');
      return;
    }
    if (currentExecId) {
      await api.cancelExecution(currentExecId);
      onNotify('Cancellation signal sent', 'info');
    }
  };

  const handleCreateItem = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!project || !newItemName.trim() || !newItemMode) return;
    try {
      if (newItemMode === 'folder') {
        await api.mkdir(project.id, newItemName.trim());
      } else {
        await api.saveFile(project.id, newItemName.trim(), '');
      }
      const data = await api.getProjectFiles(project.id);
      setTree(data.tree);
      if (newItemMode === 'file') await openFile(newItemName.trim());
      setNewItemName('');
      setNewItemMode(null);
    } catch (err: any) {
      onNotify(err.message, 'err');
    }
  };

  const handleDeleteFile = async (rel: string) => {
    if (!project) return;
    try {
      await api.deleteFile(project.id, rel);
      closeTab(rel);
      const data = await api.getProjectFiles(project.id);
      setTree(data.tree);
      onNotify(`Removed ${rel}`, 'info');
    } catch (err: any) {
      onNotify(err.message, 'err');
    }
  };

  const handleUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file || !project) return;
    try {
      const content = await file.text();
      await api.uploadFile(project.id, file.name, content);
      const data = await api.getProjectFiles(project.id);
      setTree(data.tree);
      await openFile(file.name);
      onNotify(`Imported ${file.name}`, 'ok');
    } catch (err: any) {
      onNotify(err.message, 'err');
    } finally {
      e.target.value = '';
    }
  };

  const activeProfile = buildConfig?.profiles.find((p) => p.name === buildConfig.activeProfile) || buildConfig?.profiles[0];

  // Defer expensive analysis so typing never lags on mid-range mobile CPUs
  const deferredContent = useDeferredValue(activeTab?.content || '');
  const deferredSaved = useDeferredValue(activeTab?.savedContent || '');

  const diffRows = useMemo(() => {
    if (!diffMode || !activeTab) return [];
    return computeLineDiff(deferredSaved, deferredContent);
  }, [diffMode, activeTab?.path, deferredSaved, deferredContent]);

  const outlineSymbols = useMemo(() => {
    if (!activeTab || (!showOutline && !activeTab.path)) return [];
    if (!showOutline) return [];
    return extractSymbols(activeTab.path, deferredContent);
  }, [showOutline, activeTab?.path, deferredContent]);

  const conflictBlocks = useMemo(() => {
    if (!activeTab || !deferredContent.includes('<<<<<<<')) return [];
    return parseMergeConflicts(deferredContent);
  }, [activeTab?.path, deferredContent]);

  const renderTree = (nodes: FileNode[], depth = 0) =>
    nodes.map((node) => {
      const isDir = node.type === 'directory';
      const isOpen = expandedDirs.has(node.path);
      const isActive = node.path === activeFile;
      return (
        <div key={node.path}>
          <div
            className={`group flex min-h-[32px] cursor-pointer items-center justify-between gap-1 px-2 text-xs transition-colors ${
              isActive ? 'bg-accent-soft text-accent' : 'text-muted hover:bg-elevated hover:text-ink'
            }`}
            style={{ paddingLeft: `${8 + depth * 14}px` }}
            onClick={() => {
              if (isDir) {
                setExpandedDirs((prev) => {
                  const next = new Set(prev);
                  if (next.has(node.path)) next.delete(node.path);
                  else next.add(node.path);
                  return next;
                });
              } else {
                openFile(node.path);
              }
            }}
          >
            <div className="flex min-w-0 items-center gap-1.5">
              {isDir ? (
                <>
                  {isOpen ? <ChevronDown className="h-3.5 w-3.5 shrink-0" /> : <ChevronRight className="h-3.5 w-3.5 shrink-0" />}
                  {isOpen ? <FolderOpen className="h-3.5 w-3.5 shrink-0 text-amber-500" /> : <Folder className="h-3.5 w-3.5 shrink-0 text-amber-500" />}
                </>
              ) : (
                <span className="inline-block w-3.5 shrink-0" />
              )}
              <span className="truncate font-mono text-[12px]">{node.name}</span>
            </div>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                handleDeleteFile(node.path);
              }}
              title={`Delete ${node.name}`}
              className="hidden shrink-0 rounded p-0.5 text-subtle hover:text-red-500 group-hover:inline-flex"
            >
              <Trash2 className="h-3 w-3" />
            </button>
          </div>
          {isDir && isOpen && node.children && renderTree(node.children, depth + 1)}
        </div>
      );
    });

  if (!project) {
    return (
      <div className="flex h-full items-center justify-center p-8 text-sm text-muted">
        Select or create a project from Projects to open the editor.
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-canvas">
      {/* Editor Toolbar */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-line bg-surface px-3 py-1.5">
        <div className="flex min-w-0 items-center gap-2">
          <button
            type="button"
            onClick={() => setShowExplorer((v) => !v)}
            title="Toggle File Explorer"
            className="flex min-h-[34px] min-w-[34px] items-center justify-center rounded border border-line bg-elevated text-muted hover:text-ink"
          >
            <PanelLeft className="h-4 w-4" />
          </button>
          <span className="truncate text-xs font-semibold text-ink">{project.name}</span>
          {buildConfig && (
            <select
              value={buildConfig.activeProfile}
              onChange={async (e) => {
                const next = { ...buildConfig, activeProfile: e.target.value };
                setBuildConfig(next);
                await api.saveBuildConfig(project.id, next);
              }}
              className="hidden rounded border border-line bg-elevated px-2 py-1 text-xs text-ink sm:inline-block"
            >
              {buildConfig.profiles.map((p) => (
                <option key={p.name} value={p.name}>
                  {p.name}
                </option>
              ))}
            </select>
          )}
          <button
            type="button"
            onClick={() => setShowBuildFlags((v) => !v)}
            className="hidden rounded px-2 py-1 text-xs text-muted hover:bg-elevated hover:text-ink md:inline-block"
          >
            Flags
          </button>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={() => {
              if (!activeTab) return;
              const formatted = formatCodeOffline(activeTab.path, activeTab.content, settings.tabSize);
              updateActiveContent(formatted);
              onNotify('Formatted buffer offline', 'ok');
            }}
            disabled={!activeTab}
            title="Format active file (offline)"
            className="hidden min-h-[34px] items-center rounded border border-line bg-elevated px-2.5 text-xs text-muted hover:text-ink disabled:opacity-40 sm:inline-flex"
          >
            Format
          </button>
          <button
            type="button"
            onClick={() => setShowOutline((v) => !v)}
            title="Toggle Symbol Outline (offline IntelliSense)"
            className={`hidden min-h-[34px] items-center rounded border px-2.5 text-xs sm:inline-flex ${
              showOutline ? 'border-accent bg-accent-soft text-accent' : 'border-line bg-elevated text-muted hover:text-ink'
            }`}
          >
            Outline
          </button>
          <button
            type="button"
            onClick={() => handleFindReferences(cursor.word || '')}
            disabled={!activeTab}
            title="Find references in open files"
            className="hidden min-h-[34px] items-center rounded border border-line bg-elevated px-2.5 text-xs text-muted hover:text-ink disabled:opacity-40 md:inline-flex"
          >
            Refs
          </button>
          <button
            type="button"
            onClick={() => setDiffMode((v) => !v)}
            title="Compare unsaved buffer vs disk"
            className={`flex min-h-[34px] items-center gap-1 rounded border px-2.5 text-xs ${
              diffMode ? 'border-accent bg-accent-soft text-accent' : 'border-line bg-elevated text-muted hover:text-ink'
            }`}
          >
            <Columns2 className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">Diff</span>
          </button>
          <button
            type="button"
            onClick={() => saveActiveFile(false)}
            disabled={!activeTab || activeTab.content === activeTab.savedContent}
            className="flex min-h-[34px] items-center gap-1 rounded border border-line bg-elevated px-2.5 text-xs text-ink hover:border-accent disabled:opacity-40"
          >
            <Save className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">Save</span>
          </button>
          <button
            type="button"
            onClick={() => execute('build')}
            disabled={running}
            className="flex min-h-[34px] items-center gap-1 rounded border border-line bg-elevated px-2.5 text-xs font-medium text-ink hover:border-accent disabled:opacity-50"
          >
            <Hammer className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">Build</span>
          </button>
          {activeTab?.path.endsWith('.py') && (
            <button
              type="button"
              onClick={async () => {
                await saveActiveFile(true);
                onLaunchDebug(project.id, activeTab.path);
              }}
              className="flex min-h-[34px] items-center gap-1 rounded border border-line bg-elevated px-2.5 text-xs font-medium text-amber-500 hover:border-amber-500/60"
            >
              <Bug className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">Debug</span>
            </button>
          )}
          {running ? (
            <button
              type="button"
              onClick={handleCancel}
              className="flex min-h-[40px] items-center gap-1.5 rounded-md bg-err px-3.5 text-sm font-semibold text-white hover:brightness-110"
            >
              <Square className="h-3.5 w-3.5" aria-hidden="true" />
              Stop
            </button>
          ) : (
            <button
              type="button"
              onClick={() => execute('run')}
              className="flex min-h-[40px] items-center gap-1.5 rounded-md bg-accent px-3.5 text-sm font-semibold text-accent-ink hover:bg-accent-hover"
            >
              <Play className="h-3.5 w-3.5" aria-hidden="true" />
              Run
            </button>
          )}
        </div>
        {conflictInfo && (
          <div
            role="alert"
            className="flex w-full flex-wrap items-center justify-between gap-2 rounded-lg border border-warn/50 bg-warn/10 px-3 py-2 text-xs text-ink"
          >
            <span>
              <strong>Conflict in {conflictInfo.path}:</strong> changed on disk since you opened it.
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  setTabs((prev) =>
                    prev.map((t) =>
                      t.path === conflictInfo.path
                        ? { ...t, content: conflictInfo.serverContent, savedContent: conflictInfo.serverContent, mtime: conflictInfo.serverMtime }
                        : t
                    )
                  );
                  setConflictInfo(null);
                  deleteLocalDraft(project.id, conflictInfo.path).catch(() => {});
                  onNotify('Reloaded latest file from disk', 'info');
                }}
                className="min-h-[36px] rounded border border-line bg-surface px-2.5 font-medium text-ink hover:border-accent"
              >
                Reload disk version
              </button>
              <button
                type="button"
                onClick={() => saveActiveFile(false, true)}
                className="min-h-[36px] rounded bg-accent px-2.5 font-semibold text-accent-ink"
              >
                Keep my version
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Expandable build flags & stdin row */}
      {showBuildFlags && buildConfig && activeProfile && (
        <div className="grid shrink-0 grid-cols-1 gap-2 border-b border-line bg-elevated/60 px-3 py-2 sm:grid-cols-3">
          <label className="flex flex-col gap-1 text-[11px] text-muted">
            Compiler Flags
            <input
              value={activeProfile.compilerFlags}
              onChange={(e) => {
                const nextProfiles = buildConfig.profiles.map((p) =>
                  p.name === activeProfile.name ? { ...p, compilerFlags: e.target.value } : p
                );
                setBuildConfig({ ...buildConfig, profiles: nextProfiles });
              }}
              onBlur={() => api.saveBuildConfig(project.id, buildConfig)}
              placeholder="-std=c11 -O2 -Wall"
              className="rounded border border-line bg-inset px-2 py-1 font-mono text-xs text-ink"
            />
          </label>
          <label className="flex flex-col gap-1 text-[11px] text-muted">
            Linker Flags
            <input
              value={activeProfile.linkerFlags}
              onChange={(e) => {
                const nextProfiles = buildConfig.profiles.map((p) =>
                  p.name === activeProfile.name ? { ...p, linkerFlags: e.target.value } : p
                );
                setBuildConfig({ ...buildConfig, profiles: nextProfiles });
              }}
              onBlur={() => api.saveBuildConfig(project.id, buildConfig)}
              placeholder="-lm -pthread"
              className="rounded border border-line bg-inset px-2 py-1 font-mono text-xs text-ink"
            />
          </label>
          <label className="flex flex-col gap-1 text-[11px] text-muted">
            Standard Input (stdin)
            <input
              value={stdinText}
              onChange={(e) => setStdinText(e.target.value)}
              placeholder="Optional input piped to program"
              className="rounded border border-line bg-inset px-2 py-1 font-mono text-xs text-ink"
            />
          </label>
        </div>
      )}

      {/* Main split workspace */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* File Explorer */}
        {showExplorer && (
          <aside className="flex w-52 shrink-0 flex-col border-r border-line bg-surface sm:w-60">
            <div className="flex shrink-0 items-center justify-between border-b border-line px-3 py-2">
              <span className="text-[11px] font-semibold uppercase tracking-wide text-subtle">Explorer</span>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => setNewItemMode('file')}
                  title="New file"
                  className="rounded p-1 text-muted hover:bg-elevated hover:text-ink"
                >
                  <FilePlus className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => setNewItemMode('folder')}
                  title="New folder"
                  className="rounded p-1 text-muted hover:bg-elevated hover:text-ink"
                >
                  <FolderPlus className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => uploadInputRef.current?.click()}
                  title="Import file"
                  className="rounded p-1 text-muted hover:bg-elevated hover:text-ink"
                >
                  <Upload className="h-3.5 w-3.5" />
                </button>
                <input ref={uploadInputRef} type="file" onChange={handleUpload} className="hidden" />
              </div>
            </div>

            {newItemMode && (
              <form onSubmit={handleCreateItem} className="flex items-center gap-1 border-b border-line bg-elevated p-2">
                <input
                  autoFocus
                  value={newItemName}
                  onChange={(e) => setNewItemName(e.target.value)}
                  placeholder={newItemMode === 'folder' ? 'src/utils' : 'src/helper.c'}
                  className="min-w-0 flex-1 rounded border border-line bg-inset px-2 py-1 font-mono text-xs text-ink"
                />
                <button type="submit" className="rounded bg-accent px-2 py-1 text-[11px] text-white">
                  Add
                </button>
                <button type="button" onClick={() => setNewItemMode(null)} className="text-subtle hover:text-ink">
                  <X className="h-3.5 w-3.5" />
                </button>
              </form>
            )}

            <div className="min-h-0 flex-1 overflow-auto py-1">{renderTree(tree)}</div>
          </aside>
        )}

        {/* Editor + Bottom Output stack */}
        <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
          {/* Open Tabs */}
          <div className="flex shrink-0 items-center justify-between border-b border-line bg-surface">
            <div className="flex min-w-0 items-center overflow-x-auto">
              {tabs.map((tab) => {
                const dirty = tab.content !== tab.savedContent;
                const isActive = tab.path === activeFile;
                return (
                  <div
                    key={tab.path}
                    className={`flex shrink-0 items-center gap-2 border-r border-line px-3 py-2 text-xs ${
                      isActive ? 'bg-inset text-ink font-medium' : 'text-muted hover:bg-elevated hover:text-ink'
                    }`}
                  >
                    <button type="button" onClick={() => setActiveFile(tab.path)} className="whitespace-nowrap font-mono">
                      {tab.path.split('/').pop()}
                      {dirty ? ' *' : ''}
                    </button>
                    <button type="button" onClick={() => closeTab(tab.path)} className="text-subtle hover:text-ink">
                      <X className="h-3 w-3" />
                    </button>
                  </div>
                );
              })}
            </div>
            {activeTab && (
              <div className="hidden shrink-0 items-center gap-3 px-3 text-[11px] text-subtle tabular-nums md:flex">
                <span>{detectLanguageLabel(activeTab.path)}</span>
                <span>
                  Ln {cursor.line}, Col {cursor.col}
                </span>
              </div>
            )}
          </div>

          {/* Git Merge Conflict Resolver Banner */}
          {conflictBlocks.length > 0 && activeTab && (
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-amber-500/40 bg-amber-500/10 px-3 py-1.5 text-xs">
              <span className="font-medium text-amber-500">
                {conflictBlocks.length} Git merge conflict(s) detected in {activeTab.path}
              </span>
              <div className="flex flex-wrap items-center gap-1.5">
                {(['ours', 'theirs', 'both'] as const).map((choice) => (
                  <button
                    key={choice}
                    type="button"
                    onClick={() => {
                      const next = resolveMergeConflict(activeTab.content, conflictBlocks[0], choice);
                      updateActiveContent(next);
                      onNotify(`Resolved conflict #1 (${choice})`, 'ok');
                    }}
                    className="rounded border border-amber-500/40 bg-surface px-2 py-0.5 text-[11px] font-medium text-ink hover:border-amber-500"
                  >
                    Accept {choice === 'ours' ? 'Ours' : choice === 'theirs' ? 'Theirs' : 'Both'}
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Code Editor or Diff View + optional Outline drawer */}
          <div className="flex min-h-0 flex-1 overflow-hidden">
            <div className="min-w-0 flex-1 overflow-hidden">
            {!activeTab ? (
              <div className="flex h-full items-center justify-center text-xs text-muted">
                Open a file from the explorer to begin editing.
              </div>
            ) : diffMode ? (
              <div className="h-full overflow-auto bg-inset font-mono text-xs">
                <div className="sticky top-0 flex items-center justify-between border-b border-line bg-surface px-4 py-1.5 text-[11px] text-muted">
                  <span>Comparing Saved Disk vs Current Buffer ({activeTab.path})</span>
                  <span>
                    {diffRows.filter((r) => r.type === 'add').length} added ·{' '}
                    {diffRows.filter((r) => r.type === 'del').length} removed
                  </span>
                </div>
                {diffRows.map((row, idx) => (
                  <div
                    key={idx}
                    className={`flex gap-3 px-3 py-0.5 ${
                      row.type === 'add'
                        ? 'bg-emerald-500/15 text-emerald-300'
                        : row.type === 'del'
                          ? 'bg-red-500/15 text-red-300'
                          : 'text-muted'
                    }`}
                  >
                    <span className="w-8 shrink-0 text-right opacity-50 tabular-nums">{row.leftLine ?? ''}</span>
                    <span className="w-8 shrink-0 text-right opacity-50 tabular-nums">{row.rightLine ?? ''}</span>
                    <span className="w-3 shrink-0">{row.type === 'add' ? '+' : row.type === 'del' ? '-' : ' '}</span>
                    <span className="whitespace-pre">{row.text}</span>
                  </div>
                ))}
              </div>
            ) : (
              <CodeEditorPane
                filePath={activeTab.path}
                content={activeTab.content}
                allTabs={tabs}
                settings={settings}
                diagnostics={diagnostics}
                breakpoints={breakpoints[activeTab.path] || []}
                pausedLine={
                  pausedLocation && (pausedLocation.file === activeTab.path || activeTab.path.endsWith(pausedLocation.file))
                    ? pausedLocation.line
                    : null
                }
                jumpToLine={jumpToLine}
                onChange={updateActiveContent}
                onSave={() => saveActiveFile(false)}
                onToggleBreakpoint={(ln) => onToggleBreakpoint(activeTab.path, ln)}
                onGoToDefinition={handleGoToDefinition}
                onCursorChange={(line, col, word) => setCursor({ line, col, word })}
              />
            )}
            </div>

            {showOutline && activeTab && (
              <aside className="flex w-52 shrink-0 flex-col border-l border-line bg-surface">
                <div className="flex items-center justify-between border-b border-line px-3 py-2">
                  <span className="text-[11px] font-semibold uppercase tracking-wide text-subtle">
                    Symbols ({outlineSymbols.length})
                  </span>
                  <button type="button" onClick={() => setShowOutline(false)} className="text-subtle hover:text-ink">
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
                <div className="min-h-0 flex-1 divide-y divide-line overflow-auto">
                  {outlineSymbols.length === 0 ? (
                    <p className="p-3 text-xs text-subtle">No symbols detected.</p>
                  ) : (
                    outlineSymbols.map((sym, idx) => (
                      <button
                        key={`${sym.name}-${sym.line}-${idx}`}
                        type="button"
                        onClick={() => setJumpToLine({ line: sym.line, nonce: Date.now() })}
                        className="flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left text-xs hover:bg-elevated"
                      >
                        <span className="truncate font-mono text-ink">{sym.name}</span>
                        <span className="shrink-0 font-mono text-[10px] text-subtle">
                          {sym.kind[0]}:{sym.line}
                        </span>
                      </button>
                    ))
                  )}
                </div>
              </aside>
            )}
          </div>

          {/* Draggable Output Bottom Sheet */}
          <div
            className="flex shrink-0 flex-col border-t border-line bg-surface"
            style={{ height: showBottom ? `${Math.max(150, Math.min(sheetHeight, typeof window !== 'undefined' ? Math.round(window.innerHeight * 0.72) : 500))}px` : '40px' }}
          >
            <div
              onPointerDown={(e) => {
                if (!showBottom) return;
                dragStartRef.current = { y: e.clientY, h: sheetHeight };
                (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
              }}
              onPointerMove={(e) => {
                if (!dragStartRef.current) return;
                const delta = dragStartRef.current.y - e.clientY;
                setSheetHeight(Math.max(150, Math.min(dragStartRef.current.h + delta, Math.round(window.innerHeight * 0.72))));
              }}
              onPointerUp={() => {
                dragStartRef.current = null;
              }}
              aria-label="Drag to resize output panel"
              className="flex h-3 shrink-0 cursor-ns-resize touch-none items-center justify-center bg-surface"
            >
              <span className="h-1 w-10 rounded-full bg-line" aria-hidden="true" />
            </div>
            <div className="flex h-9 shrink-0 items-center justify-between border-b border-line px-2">
              <div className="flex items-center gap-1 overflow-x-auto">
                {(
                  [
                    { id: 'output', label: 'Output' },
                    { id: 'diagnostics', label: `Diagnostics${diagnostics.length ? ` (${diagnostics.length})` : ''}` },
                    { id: 'refs', label: `Refs${references.length ? ` (${references.length})` : ''}` },
                    { id: 'preview', label: 'Preview' },
                    { id: 'artifacts', label: `Artifacts${artifacts.length ? ` (${artifacts.length})` : ''}` },
                    { id: 'terminal', label: 'Terminal' },
                  ] as { id: BottomTab; label: string }[]
                ).map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => {
                      setBottomTab(t.id);
                      setShowBottom(true);
                    }}
                    className={`min-h-[34px] shrink-0 whitespace-nowrap rounded px-2.5 py-1 text-xs font-medium ${
                      bottomTab === t.id && showBottom ? 'bg-accent-soft text-accent-text' : 'text-muted hover:text-ink'
                    }`}
                  >
                    {t.label}
                  </button>
                ))}
              </div>
              <button
                type="button"
                onClick={() => setShowBottom((v) => !v)}
                className="min-h-[34px] px-2.5 text-xs font-medium text-muted hover:text-ink"
              >
                {showBottom ? 'Hide' : 'Show'}
              </button>
            </div>

            {showBottom && (
              <div className="min-h-0 flex-1 overflow-auto bg-inset">
                {bottomTab === 'output' && (
                  <div className="flex h-full flex-col">
                    {runMeta ? (
                      <>
                        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line bg-surface/50 px-3 py-1.5 text-xs text-subtle">
                          <span className="truncate font-mono">{runMeta.commandDisplay}</span>
                          <span className="shrink-0 tabular-nums">
                            {runMeta.toolchain}
                            {runMeta.cached ? ' · Cached' : ''}
                            {' · '}
                            {runPhase === 'queued'
                              ? 'Queued…'
                              : runPhase === 'compiling'
                                ? 'Compiling…'
                                : runPhase === 'running'
                                  ? 'Running (interactive)'
                                  : `Exit ${runMeta.exitCode ?? '—'} · ${runMeta.durationMs} ms`}
                            {runMeta.timedOut ? ' · Timed out' : ''}
                            {runMeta.cancelled ? ' · Stopped' : ''}
                          </span>
                        </div>
                        {sqlResult && sqlResult.length > 0 ? (
                          <div className="space-y-4 overflow-auto p-3">
                            {sqlResult.map((tbl, idx) => (
                              <table key={idx} className="w-full border-collapse border border-line text-left font-mono text-xs">
                                <thead>
                                  <tr className="bg-surface text-muted">
                                    {tbl.columns.map((c) => (
                                      <th key={c} className="border border-line px-2.5 py-1.5 font-medium">
                                        {c}
                                      </th>
                                    ))}
                                  </tr>
                                </thead>
                                <tbody>
                                  {tbl.rows.map((row, rIdx) => (
                                    <tr key={rIdx}>
                                      {row.map((val, cIdx) => (
                                        <td key={cIdx} className="border border-line px-2.5 py-1 text-ink tabular-nums">
                                          {String(val ?? 'NULL')}
                                        </td>
                                      ))}
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                            ))}
                          </div>
                        ) : (
                          <div
                            onClick={() => running && liveInputRef.current?.focus()}
                            className="flex-1 overflow-auto p-3 font-mono text-xs leading-relaxed text-ink"
                          >
                            <pre className="whitespace-pre-wrap break-words font-mono text-xs">
                              {runChunks.map((c, idx) => (
                                <span
                                  key={idx}
                                  className={
                                    c.kind === 'stderr'
                                      ? 'text-red-400'
                                      : c.kind === 'stdin'
                                        ? 'font-semibold text-accent'
                                        : c.kind === 'status'
                                          ? 'italic text-subtle'
                                          : 'text-ink'
                                  }
                                >
                                  {c.text}
                                </span>
                              ))}
                              {runPhase === 'exited' && runChunks.length === 0 && (
                                <span className="text-subtle">(process exited with no output)</span>
                              )}
                            </pre>
                            <div ref={outputEndRef} />
                          </div>
                        )}
                        {running && (
                          <form
                            onSubmit={handleSendLiveInput}
                            className="flex shrink-0 items-center gap-1.5 border-t border-line bg-surface px-2.5 py-1.5"
                          >
                            <span className="font-mono text-xs font-bold text-accent">&gt;</span>
                            <input
                              ref={liveInputRef}
                              value={liveInputLine}
                              onChange={(e) => setLiveInputLine(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.ctrlKey && e.key.toLowerCase() === 'd') {
                                  e.preventDefault();
                                  handleSendEof();
                                }
                              }}
                              placeholder={
                                runPhase === 'compiling'
                                  ? 'Type input to queue once program starts…'
                                  : 'Type input for program (Enter to send, Ctrl+D for EOF)…'
                              }
                              className="min-w-0 flex-1 bg-transparent font-mono text-xs text-ink outline-none placeholder:text-subtle"
                            />
                            <button
                              type="submit"
                              className="inline-flex items-center gap-1 rounded bg-accent px-2 py-1 text-[11px] font-medium text-white hover:bg-accent-hover"
                            >
                              <CornerDownLeft className="h-3 w-3" />
                              Send
                            </button>
                            <button
                              type="button"
                              onClick={handleSendEof}
                              title="Send End-of-File (Ctrl+D)"
                              className="rounded border border-line bg-elevated px-2 py-1 font-mono text-[11px] text-muted hover:text-ink"
                            >
                              EOF
                            </button>
                            <button
                              type="button"
                              onClick={handleCancel}
                              className="rounded bg-red-600/90 px-2 py-1 text-[11px] font-medium text-white hover:bg-red-500"
                            >
                              Stop
                            </button>
                          </form>
                        )}
                      </>
                    ) : (
                      <div className="flex h-full items-center justify-center p-4 text-xs text-subtle">
                        Press Run or Build to compile and execute the active file with interactive input &amp; streaming output.
                      </div>
                    )}
                  </div>
                )}

                {bottomTab === 'diagnostics' && (
                  <div className="divide-y divide-line">
                    {diagnostics.length === 0 ? (
                      <p className="p-4 text-sm text-subtle">No compiler or runtime diagnostics reported.</p>
                    ) : (
                      diagnostics.map((d, idx) => (
                        <button
                          key={idx}
                          type="button"
                          onClick={() => {
                            openFile(d.file);
                            setJumpToLine({ line: d.line, nonce: Date.now() });
                          }}
                          className="flex w-full flex-col gap-1 px-4 py-3 text-left text-sm hover:bg-elevated"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className={d.severity === 'error' ? 'font-medium text-err' : d.severity === 'warning' ? 'font-medium text-warn' : 'font-medium text-accent-text'}>
                              {d.severity === 'error' ? 'Error' : d.severity === 'warning' ? 'Warning' : 'Info'} · {d.source}
                            </span>
                            <span className="shrink-0 font-mono text-xs text-subtle">
                              {d.file}:{d.line}:{d.column}
                            </span>
                          </div>
                          <span className="text-ink">{d.message}</span>
                          <span className="text-xs text-muted">
                            Tap to jump to line {d.line}, fix the issue, then tap Run again.
                          </span>
                        </button>
                      ))
                    )}
                  </div>
                )}

                {bottomTab === 'preview' && (
                  <div className="flex h-full w-full flex-col bg-inset">
                    <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line bg-surface px-2.5 py-1 text-[11px] text-subtle">
                      <span className="truncate font-mono">{previewFile}</span>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => setPreviewNonce((n) => n + 1)}
                          title="Reload preview"
                          className="inline-flex items-center gap-1 rounded border border-line bg-elevated px-2 py-0.5 text-[11px] text-ink hover:border-accent"
                        >
                          <RotateCw className="h-3 w-3" />
                          Reload
                        </button>
                        <button
                          type="button"
                          onClick={() => setPreviewExpanded(true)}
                          title="Expand app preview"
                          className="inline-flex items-center gap-1 rounded border border-line bg-elevated px-2 py-0.5 text-[11px] text-ink hover:border-accent"
                        >
                          <Maximize2 className="h-3 w-3" />
                          Expand
                        </button>
                      </div>
                    </div>
                    <div className="min-h-0 flex-1 bg-white">
                      {previewTicketReady ? (
                        <iframe
                          key={`${previewFile}-${previewNonce}-${previewTicketReady.slice(0, 8)}`}
                          title="Live Web Preview"
                          sandbox="allow-scripts allow-forms allow-modals"
                          src={`/api/preview/${encodeURIComponent(project.id)}/${previewFile}?v=${previewNonce}&ticket=${encodeURIComponent(previewTicketReady)}`}
                          className="h-full w-full border-0"
                        />
                      ) : (
                        <div className="flex h-full items-center justify-center bg-inset text-xs text-muted">
                          Authorizing isolated preview…
                        </div>
                      )}
                    </div>
                  </div>
                )}

                {bottomTab === 'artifacts' && (
                  <div className="divide-y divide-line">
                    {artifacts.length === 0 ? (
                      <p className="p-4 text-xs text-subtle">No compiled artifacts yet. Run Build on a C/C++, TypeScript, or SQLite project.</p>
                    ) : (
                      artifacts.map((a) => (
                        <div key={a.path} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs">
                          <div className="min-w-0">
                            <div className="font-mono font-medium text-ink">{a.name}</div>
                            <div className="font-mono text-[10px] text-subtle">
                              sha256: {a.sha256.slice(0, 24)}...
                            </div>
                          </div>
                          <div className="flex items-center gap-2">
                            <span className="text-muted tabular-nums">
                              {a.kind} · {formatBytes(a.sizeBytes)}
                            </span>
                            {(a.kind === 'binary' || a.kind === 'bundle') && (
                              <button
                                type="button"
                                onClick={() => execute('run', a.name)}
                                disabled={running}
                                className="inline-flex items-center gap-1 rounded bg-accent px-2 py-1 text-[11px] font-medium text-white hover:bg-accent-hover disabled:opacity-50"
                              >
                                <Play className="h-3 w-3" />
                                Run
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() =>
                                downloadWithAuth(api.getArtifactDownloadUrl(project.id, a.name), a.name).catch((e) =>
                                  onNotify(e.message, 'err')
                                )
                              }
                              className="inline-flex items-center gap-1 rounded border border-line bg-elevated px-2 py-1 text-[11px] text-ink hover:border-accent"
                            >
                              <Download className="h-3 w-3" />
                              Download
                            </button>
                          </div>
                        </div>
                      ))
                    )}
                  </div>
                )}

                {bottomTab === 'refs' && (
                  <div className="divide-y divide-line">
                    {references.length === 0 ? (
                      <p className="p-4 text-xs text-subtle">
                        Place cursor on any symbol and click Refs (or press F12 for Go to Definition) to search open tabs offline.
                      </p>
                    ) : (
                      references.map((r, idx) => (
                        <button
                          key={`${r.file}-${r.line}-${idx}`}
                          type="button"
                          onClick={() => {
                            setActiveFile(r.file);
                            setJumpToLine({ line: r.line, nonce: Date.now() });
                          }}
                          className="flex w-full items-center gap-3 px-3 py-2 text-left text-xs hover:bg-elevated"
                        >
                          <span className="shrink-0 font-mono text-[11px] text-accent">
                            {r.file}:{r.line}
                          </span>
                          <span className="truncate font-mono text-muted">{r.preview}</span>
                        </button>
                      ))
                    )}
                  </div>
                )}

                {bottomTab === 'terminal' && (
                  <TerminalView activeProjectId={project.id} compact onNotify={onNotify} />
                )}
              </div>
            )}
          </div>
        </div>
      </div>

      {previewExpanded && (
        <div className="fixed inset-0 z-50 flex flex-col bg-bg/95 p-2 sm:p-4">
          <div className="flex shrink-0 items-center justify-between gap-2 rounded-t-lg border border-line bg-surface px-3 py-2 text-xs">
            <span className="truncate font-mono font-medium text-ink">
              {project.name} — {previewFile}
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setPreviewNonce((n) => n + 1)}
                className="inline-flex items-center gap-1 rounded border border-line bg-elevated px-2.5 py-1 text-xs text-ink hover:border-accent"
              >
                <RotateCw className="h-3.5 w-3.5" />
                Reload
              </button>
              <button
                type="button"
                onClick={() => setPreviewExpanded(false)}
                className="inline-flex items-center gap-1 rounded bg-accent px-2.5 py-1 text-xs font-medium text-white hover:bg-accent-hover"
              >
                <X className="h-3.5 w-3.5" />
                Close
              </button>
            </div>
          </div>
          <div className="min-h-0 flex-1 overflow-hidden rounded-b-lg border-x border-b border-line bg-white">
            {previewTicketReady ? (
              <iframe
                key={`expanded-${previewFile}-${previewNonce}-${previewTicketReady.slice(0, 8)}`}
                title="Expanded App Preview"
                sandbox="allow-scripts allow-forms allow-modals"
                src={`/api/preview/${encodeURIComponent(project.id)}/${previewFile}?v=${previewNonce}&ticket=${encodeURIComponent(previewTicketReady)}`}
                className="h-full w-full border-0"
              />
            ) : (
              <div className="flex h-full items-center justify-center bg-inset text-xs text-muted">
                Authorizing isolated preview…
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function firstFilePath(nodes: FileNode[]): string | null {
  for (const n of nodes) {
    if (n.type === 'file') return n.path;
    if (n.children) {
      const f = firstFilePath(n.children);
      if (f) return f;
    }
  }
  return null;
}
