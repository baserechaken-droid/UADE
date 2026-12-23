import { useEffect, useMemo, useRef, useState } from 'react';
import { Copy, Plus, Search, Square, Trash2, X } from 'lucide-react';
import type { TerminalSessionInfo } from '../../shared/types';
import { api } from '../lib/api';
import { parseAnsiSegments } from '../lib/format';

interface TerminalViewProps {
  activeProjectId: string | null;
  compact?: boolean;
  onNotify: (msg: string, tone?: 'ok' | 'err' | 'info') => void;
}

export function TerminalView({ activeProjectId, compact = false, onNotify }: TerminalViewProps) {
  const [sessions, setSessions] = useState<TerminalSessionInfo[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [buffers, setBuffers] = useState<Record<string, string>>({});
  const [command, setCommand] = useState('');
  const [history, setHistory] = useState<string[]>([]);
  const [historyIdx, setHistoryIdx] = useState(-1);
  const [searchTerm, setSearchTerm] = useState('');
  const [showSearch, setShowSearch] = useState(false);
  const scrollRef = useRef<HTMLPreElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const sseRef = useRef<EventSource | null>(null);

  const loadSessions = async () => {
    const list = await api.listTerminals();
    setSessions(list);
    if (list.length === 0) {
      const created = await api.createTerminal({ title: 'Shell 1', projectId: activeProjectId || undefined });
      setSessions([created]);
      setActiveId(created.id);
    } else if (!activeId || !list.some((s) => s.id === activeId)) {
      setActiveId(list[0].id);
    }
  };

  useEffect(() => {
    loadSessions().catch((err) => onNotify(err.message, 'err'));
  }, []);

  // Connect SSE stream for active terminal session with sequence-based reconnect & backoff
  const lastSeqRef = useRef<Record<string, number>>({});
  const [connState, setConnState] = useState<'connecting' | 'connected' | 'reconnecting' | 'offline'>('connecting');

  useEffect(() => {
    if (!activeId) return;
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let attempt = 0;

    const connect = () => {
      if (cancelled) return;
      if (sseRef.current) {
        sseRef.current.close();
        sseRef.current = null;
      }
      setConnState(attempt === 0 ? 'connecting' : 'reconnecting');

      api
        .getStreamTicket('terminal-stream', activeId)
        .then(({ ticket }) => {
          if (cancelled) return;
          const lastSeq = lastSeqRef.current[activeId] || 0;
          const qs = new URLSearchParams({ ticket });
          if (lastSeq > 0) qs.set('lastEventId', String(lastSeq));
          const es = new EventSource(
            `/api/terminal/sessions/${encodeURIComponent(activeId)}/stream?${qs.toString()}`
          );
          sseRef.current = es;
          es.onopen = () => {
            attempt = 0;
            if (!cancelled) setConnState('connected');
          };
          es.onmessage = (ev) => {
            try {
              const msg = JSON.parse(ev.data);
              const seq = Number(msg.seq || ev.lastEventId || 0);
              if (seq > 0) {
                lastSeqRef.current[activeId] = Math.max(lastSeqRef.current[activeId] || 0, seq);
              }
              if (msg.type === 'data' && msg.text) {
                setBuffers((prev) => {
                  const next = ((prev[activeId] || '') + msg.text).slice(-64000);
                  return { ...prev, [activeId]: next };
                });
              } else if (msg.type === 'exit') {
                setSessions((prev) => prev.map((s) => (s.id === activeId ? { ...s, alive: false, exitCode: msg.code } : s)));
              }
            } catch {
              // ignore malformed chunk
            }
          };
          es.onerror = () => {
            es.close();
            if (cancelled) return;
            attempt += 1;
            if (attempt > 8) {
              setConnState('offline');
              return;
            }
            setConnState('reconnecting');
            const delayMs = Math.min(8000, 600 * Math.pow(1.6, attempt));
            retryTimer = setTimeout(connect, delayMs);
          };
        })
        .catch(() => {
          if (cancelled) return;
          attempt += 1;
          if (attempt > 5) {
            setConnState('offline');
            return;
          }
          setConnState('reconnecting');
          retryTimer = setTimeout(connect, Math.min(8000, 1000 * attempt));
        });
    };

    connect();

    return () => {
      cancelled = true;
      if (retryTimer) clearTimeout(retryTimer);
      sseRef.current?.close();
      sseRef.current = null;
    };
  }, [activeId]);

  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [buffers[activeId || '']]);

  useEffect(() => {
    if (!activeId || !scrollRef.current) return;
    const el = scrollRef.current;
    const sendResize = () => {
      const cols = Math.max(40, Math.floor(el.clientWidth / 7.8));
      const rows = Math.max(10, Math.floor(el.clientHeight / 19));
      api.terminalResize(activeId, cols, rows).catch(() => {});
    };
    sendResize();
    const ro = new ResizeObserver(sendResize);
    ro.observe(el);
    return () => ro.disconnect();
  }, [activeId]);

  const handleNewSession = async () => {
    try {
      const created = await api.createTerminal({
        title: `Shell ${sessions.length + 1}`,
        projectId: activeProjectId || undefined,
      });
      setSessions((prev) => [...prev, created]);
      setActiveId(created.id);
    } catch (err: any) {
      onNotify(err.message, 'err');
    }
  };

  const handleCloseSession = async (id: string) => {
    try {
      await api.deleteTerminal(id);
      const next = sessions.filter((s) => s.id !== id);
      setSessions(next);
      setBuffers((prev) => {
        const copy = { ...prev };
        delete copy[id];
        return copy;
      });
      if (activeId === id) {
        if (next.length > 0) setActiveId(next[0].id);
        else {
          const created = await api.createTerminal({ title: 'Shell 1', projectId: activeProjectId || undefined });
          setSessions([created]);
          setActiveId(created.id);
        }
      }
    } catch (err: any) {
      onNotify(err.message, 'err');
    }
  };

  const sendCommand = async (raw: string) => {
    if (!activeId) return;
    try {
      await api.terminalInput(activeId, raw + '\n');
      if (raw.trim()) {
        setHistory((prev) => [raw, ...prev.filter((h) => h !== raw)].slice(0, 60));
      }
      setCommand('');
      setHistoryIdx(-1);
    } catch (err: any) {
      onNotify(err.message, 'err');
    }
  };

  const handleInterrupt = async () => {
    if (!activeId) return;
    await api.terminalInterrupt(activeId);
    onNotify('Sent SIGINT to active shell session', 'info');
  };

  const activeText = buffers[activeId || ''] || '';
  const displayedText = useMemo(() => {
    if (!searchTerm.trim()) return activeText;
    const q = searchTerm.toLowerCase();
    return activeText
      .split('\n')
      .filter((line) => line.toLowerCase().includes(q))
      .join('\n');
  }, [activeText, searchTerm]);

  const segments = useMemo(() => parseAnsiSegments(displayedText), [displayedText]);
  const activeSession = sessions.find((s) => s.id === activeId);

  return (
    <div className="flex h-full min-h-0 flex-col bg-inset">
      {/* Terminal tab & controls bar */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line bg-surface px-3 py-1.5">
        <div className="flex min-w-0 items-center gap-1 overflow-x-auto">
          {sessions.map((s) => (
            <div
              key={s.id}
              className={`flex shrink-0 items-center gap-1.5 rounded px-2.5 py-1 text-xs transition-colors ${
                s.id === activeId ? 'bg-accent-soft text-accent' : 'text-muted hover:bg-elevated hover:text-ink'
              }`}
            >
              <button
                type="button"
                onClick={() => setActiveId(s.id)}
                className="whitespace-nowrap font-medium"
              >
                {s.title}
                {!s.alive ? ' (exited)' : ''}
              </button>
              <button
                type="button"
                onClick={() => handleCloseSession(s.id)}
                aria-label={`Close ${s.title}`}
                className="text-subtle hover:text-ink"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          ))}
          <button
            type="button"
            onClick={handleNewSession}
            title="New terminal session"
            className="flex min-h-[30px] shrink-0 items-center gap-1 rounded px-2 text-xs text-muted hover:bg-elevated hover:text-ink"
          >
            <Plus className="h-3.5 w-3.5" />
            {!compact && <span className="whitespace-nowrap">New Shell</span>}
          </button>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={() => setShowSearch((v) => !v)}
            title="Search output"
            className="flex min-h-[30px] min-w-[30px] items-center justify-center rounded text-muted hover:bg-elevated hover:text-ink"
          >
            <Search className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={async () => {
              await navigator.clipboard.writeText(activeText);
              onNotify('Terminal output copied', 'ok');
            }}
            title="Copy output"
            className="flex min-h-[30px] min-w-[30px] items-center justify-center rounded text-muted hover:bg-elevated hover:text-ink"
          >
            <Copy className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={() => activeId && setBuffers((prev) => ({ ...prev, [activeId]: '' }))}
            title="Clear output"
            className="flex min-h-[30px] min-w-[30px] items-center justify-center rounded text-muted hover:bg-elevated hover:text-ink"
          >
            <Trash2 className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={handleInterrupt}
            title="Interrupt process (Ctrl+C)"
            className="flex min-h-[30px] items-center gap-1 rounded border border-line px-2 text-xs text-muted hover:border-red-500/50 hover:text-red-400"
          >
            <Square className="h-3 w-3" />
            <span className="hidden sm:inline">Ctrl+C</span>
          </button>
        </div>
      </div>

      {showSearch && (
        <div className="flex shrink-0 items-center gap-2 border-b border-line bg-elevated px-3 py-1.5">
          <Search className="h-3.5 w-3.5 text-subtle" />
          <input
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            placeholder="Filter terminal lines..."
            className="w-full bg-transparent text-xs text-ink outline-none placeholder:text-subtle"
          />
          {searchTerm && (
            <button type="button" onClick={() => setSearchTerm('')} className="text-xs text-muted hover:text-ink">
              Clear
            </button>
          )}
        </div>
      )}

      {!compact && (
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-line bg-surface/60 px-4 py-1.5 text-xs text-subtle">
          <span className="truncate font-mono">cwd: {activeSession?.cwd || 'workspace'}</span>
          <span>
            {connState === 'reconnecting'
              ? 'Reconnecting to shell stream…'
              : connState === 'offline'
                ? 'Stream disconnected — buffer preserved'
                : activeSession?.ptyMode
                  ? 'Interactive PTY bash'
                  : 'User-space bash'}
          </span>
        </div>
      )}

      {/* Output viewport */}
      <pre
        ref={scrollRef}
        onClick={() => inputRef.current?.focus()}
        className="min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-words p-3 font-mono text-[13px] leading-relaxed text-ink"
      >
        {segments.map((seg, idx) => (
          <span
            key={idx}
            style={{
              color: seg.color,
              fontWeight: seg.bold ? 600 : undefined,
              opacity: seg.dim ? 0.72 : undefined,
            }}
          >
            {seg.text}
          </span>
        ))}
        {!displayedText && searchTerm && (
          <span className="text-subtle">No lines match "{searchTerm}".</span>
        )}
      </pre>

      {/* Quick command chips on full terminal */}
      {!compact && (
        <div className="flex shrink-0 items-center gap-1.5 overflow-x-auto border-t border-line bg-surface px-3 py-1.5">
          {['ls -la', 'pwd', 'gcc --version | head -n 1', 'python3 --version', 'node -v', 'git status'].map((cmd) => (
            <button
              key={cmd}
              type="button"
              onClick={() => sendCommand(cmd)}
              className="shrink-0 whitespace-nowrap rounded border border-line bg-elevated px-2.5 py-1 font-mono text-[11px] text-muted hover:border-accent hover:text-ink"
            >
              {cmd}
            </button>
          ))}
        </div>
      )}

      {/* Command input line */}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          sendCommand(command);
        }}
        className="flex shrink-0 items-center gap-2 border-t border-line bg-surface px-3 py-2"
      >
        <span className="font-mono text-xs font-semibold text-accent">$</span>
        <input
          ref={inputRef}
          value={command}
          onChange={(e) => setCommand(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowUp') {
              e.preventDefault();
              const next = Math.min(history.length - 1, historyIdx + 1);
              if (next >= 0 && history[next]) {
                setHistoryIdx(next);
                setCommand(history[next]);
              }
            } else if (e.key === 'ArrowDown') {
              e.preventDefault();
              const next = historyIdx - 1;
              if (next >= 0) {
                setHistoryIdx(next);
                setCommand(history[next]);
              } else {
                setHistoryIdx(-1);
                setCommand('');
              }
            }
          }}
          placeholder="Enter shell command (e.g. gcc --version, ls, make, python3 main.py)"
          className="min-w-0 flex-1 bg-transparent font-mono text-[13px] text-ink outline-none placeholder:text-subtle"
        />
        <button
          type="submit"
          className="min-h-[44px] shrink-0 rounded-md bg-accent px-4 text-sm font-semibold text-accent-ink hover:bg-accent-hover"
        >
          Run
        </button>
      </form>
    </div>
  );
}
