import { useEffect, useState } from 'react';
import { Check, Copy, Download, ExternalLink, Smartphone, WifiOff, X } from 'lucide-react';

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
}

// Capture beforeinstallprompt immediately at module load so React never misses an early event.
let cachedDeferredPrompt: BeforeInstallPromptEvent | null = null;
const promptListeners = new Set<(ev: BeforeInstallPromptEvent | null) => void>();

if (typeof window !== 'undefined') {
  window.addEventListener('beforeinstallprompt', (e: Event) => {
    e.preventDefault();
    cachedDeferredPrompt = e as BeforeInstallPromptEvent;
    promptListeners.forEach((fn) => fn(cachedDeferredPrompt));
  });
  window.addEventListener('appinstalled', () => {
    cachedDeferredPrompt = null;
    promptListeners.forEach((fn) => fn(null));
  });
}

export function useOnlineStatus(): boolean {
  const [isOnline, setIsOnline] = useState(typeof navigator !== 'undefined' ? navigator.onLine : true);
  useEffect(() => {
    const on = () => setIsOnline(true);
    const off = () => setIsOnline(false);
    window.addEventListener('online', on);
    window.addEventListener('offline', off);
    return () => {
      window.removeEventListener('online', on);
      window.removeEventListener('offline', off);
    };
  }, []);
  return isOnline;
}

export function usePWAInstallState() {
  const [deferred, setDeferred] = useState<BeforeInstallPromptEvent | null>(cachedDeferredPrompt);
  const [isInstalled, setIsInstalled] = useState(false);
  const [isIOS, setIsIOS] = useState(false);
  const [isAndroid, setIsAndroid] = useState(false);
  const [inIframe, setInIframe] = useState(false);

  useEffect(() => {
    const standalone =
      window.matchMedia('(display-mode: standalone)').matches ||
      (window.navigator as unknown as { standalone?: boolean }).standalone === true;
    setIsInstalled(standalone);

    const ua = window.navigator.userAgent.toLowerCase();
    setIsIOS(/iphone|ipad|ipod/.test(ua));
    setIsAndroid(/android/.test(ua));
    try {
      setInIframe(window.self !== window.top);
    } catch {
      setInIframe(true);
    }

    const onChange = (ev: BeforeInstallPromptEvent | null) => {
      setDeferred(ev);
    };
    const onInstalled = () => {
      setIsInstalled(true);
      setDeferred(null);
    };
    promptListeners.add(onChange);
    window.addEventListener('appinstalled', onInstalled);
    return () => {
      promptListeners.delete(onChange);
      window.removeEventListener('appinstalled', onInstalled);
    };
  }, []);

  const promptInstall = async (): Promise<boolean> => {
    if (!deferred) return false;
    await deferred.prompt();
    const { outcome } = await deferred.userChoice;
    if (outcome === 'accepted') {
      setIsInstalled(true);
      cachedDeferredPrompt = null;
      setDeferred(null);
      return true;
    }
    return false;
  };

  return { deferred, isInstalled, isIOS, isAndroid, inIframe, promptInstall };
}

export function PWAInstallButton({ variant = 'header' }: { variant?: 'header' | 'panel' }) {
  const { deferred, isInstalled, isIOS, isAndroid, inIframe, promptInstall } = usePWAInstallState();
  const [showGuide, setShowGuide] = useState(false);
  const [copied, setCopied] = useState(false);

  if (isInstalled) {
    if (variant === 'panel') {
      return (
        <div className="inline-flex items-center gap-1.5 rounded border border-emerald-500/30 bg-emerald-500/10 px-3 py-1.5 text-xs font-medium text-emerald-500">
          <Check className="h-3.5 w-3.5" />
          Installed as standalone app
        </div>
      );
    }
    return null;
  }

  const appUrl = typeof window !== 'undefined' ? window.location.origin : '';

  const handleCopyUrl = async () => {
    try {
      await navigator.clipboard.writeText(appUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard may be restricted in some embedded contexts
    }
  };

  const handleClick = async () => {
    if (deferred) {
      await promptInstall();
      return;
    }
    setShowGuide(true);
  };

  return (
    <>
      <button
        type="button"
        onClick={handleClick}
        className={
          variant === 'panel'
            ? 'inline-flex min-h-[38px] items-center gap-2 rounded bg-accent px-4 text-xs font-medium text-white hover:bg-accent-hover'
            : deferred
              ? 'flex min-h-[34px] shrink-0 items-center gap-1.5 rounded bg-accent px-3 text-xs font-medium text-white hover:bg-accent-hover'
              : 'flex min-h-[34px] shrink-0 items-center gap-1.5 rounded border border-line bg-elevated px-2.5 text-xs font-medium text-ink hover:bg-surface'
        }
      >
        {deferred ? <Download className="h-3.5 w-3.5" /> : <Smartphone className="h-3.5 w-3.5" />}
        {variant === 'panel' ? (
          <span className="whitespace-nowrap">{deferred ? 'Install App' : 'Install on Phone'}</span>
        ) : (
          <>
            <span className="whitespace-nowrap sm:hidden">Install</span>
            <span className="hidden whitespace-nowrap sm:inline">{deferred ? 'Install App' : 'Install on Phone'}</span>
          </>
        )}
      </button>

      {showGuide && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
          onClick={() => setShowGuide(false)}
        >
          <div
            className="w-full max-w-md rounded-lg border border-line bg-surface p-5 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3 className="text-base font-semibold text-ink">Install UADE on Your Phone</h3>
                <p className="mt-1 text-xs text-muted">
                  Run full-screen from your home screen with offline IntelliSense, cached files, and mobile touch controls.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowGuide(false)}
                aria-label="Close"
                className="rounded p-1 text-muted hover:bg-elevated hover:text-ink"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {inIframe && (
              <div className="mt-3 rounded border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-400">
                Browsers hide the automatic install prompt inside preview frames. Open the published app URL directly in your phone browser first.
              </div>
            )}

            <div className="mt-4 space-y-3 text-xs leading-relaxed text-muted">
              <div className={isAndroid || !isIOS ? 'rounded border border-line bg-elevated/60 p-3' : 'rounded border border-line/60 p-3'}>
                <div className="font-semibold text-ink">Android (Chrome / Edge / Samsung Internet)</div>
                <ol className="mt-1.5 list-decimal space-y-1 pl-4">
                  <li>Open the app URL directly in Chrome or Edge (not inside a preview frame).</li>
                  <li>Tap the browser menu <strong>⋮</strong> in the top-right corner.</li>
                  <li>Tap <strong>Install app</strong> (or <strong>Add to Home screen</strong>) and confirm.</li>
                </ol>
              </div>

              <div className={isIOS ? 'rounded border border-line bg-elevated/60 p-3' : 'rounded border border-line/60 p-3'}>
                <div className="font-semibold text-ink">iPhone / iPad (Safari)</div>
                <ol className="mt-1.5 list-decimal space-y-1 pl-4">
                  <li>Open the app URL in <strong>Safari</strong>.</li>
                  <li>Tap the <strong>Share</strong> icon in the toolbar.</li>
                  <li>Scroll down and tap <strong>Add to Home Screen</strong>, then <strong>Add</strong>.</li>
                </ol>
              </div>
            </div>

            {appUrl && (
              <div className="mt-4 flex items-center gap-2">
                <input
                  readOnly
                  value={appUrl}
                  className="min-w-0 flex-1 rounded border border-line bg-inset px-2.5 py-2 font-mono text-[11px] text-ink"
                />
                <button
                  type="button"
                  onClick={handleCopyUrl}
                  className="inline-flex min-h-[34px] shrink-0 items-center gap-1 rounded border border-line bg-elevated px-2.5 text-xs font-medium text-ink hover:bg-surface"
                >
                  {copied ? <Check className="h-3.5 w-3.5 text-emerald-500" /> : <Copy className="h-3.5 w-3.5" />}
                  {copied ? 'Copied' : 'Copy'}
                </button>
                <a
                  href={appUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex min-h-[34px] shrink-0 items-center gap-1 rounded bg-accent px-2.5 text-xs font-medium text-white hover:bg-accent-hover"
                >
                  <ExternalLink className="h-3.5 w-3.5" />
                  Open
                </a>
              </div>
            )}

            <button
              type="button"
              onClick={() => setShowGuide(false)}
              className="mt-4 min-h-[38px] w-full rounded border border-line bg-elevated text-xs font-medium text-ink hover:bg-surface"
            >
              Close
            </button>
          </div>
        </div>
      )}
    </>
  );
}

export function OfflineBanner() {
  const isOnline = useOnlineStatus();
  if (isOnline) return null;
  return (
    <div className="fixed bottom-16 left-4 z-50 flex items-center gap-2 rounded-md border border-amber-500/40 bg-surface px-3 py-1.5 text-xs font-medium text-amber-500 shadow-lg lg:bottom-4">
      <WifiOff className="h-3.5 w-3.5" />
      <span>Offline mode — IntelliSense, formatting, and cached files remain active</span>
    </div>
  );
}
