import { useState } from 'react';
import { Download, MessageSquare, Shield, Trash2, X } from 'lucide-react';
import { api, downloadWithAuth } from '../lib/api';

interface LegalModalProps {
  tab: 'privacy' | 'terms' | 'delete' | 'feedback';
  onClose: () => void;
  onAccountDeleted?: () => void;
  onNotify?: (msg: string, tone?: 'ok' | 'err' | 'info') => void;
}

export function LegalAndLaunchModal({ tab: initialTab, onClose, onAccountDeleted, onNotify }: LegalModalProps) {
  const [tab, setTab] = useState(initialTab);
  const [confirmText, setConfirmText] = useState('');
  const [deleting, setDeleting] = useState(false);
  const [fbCategory, setFbCategory] = useState<'bug' | 'feature' | 'performance' | 'other'>('bug');
  const [fbMessage, setFbMessage] = useState('');
  const [sendingFb, setSendingFb] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleDelete = async () => {
    setError(null);
    if (confirmText.trim() !== 'DELETE') {
      setError('Type DELETE in capitals to confirm permanent removal.');
      return;
    }
    setDeleting(true);
    try {
      await api.deleteAccount('DELETE');
      onNotify?.('Workspace data removed.', 'ok');
      onAccountDeleted?.();
      onClose();
    } catch (err: any) {
      setError(err.message || 'Could not remove account data.');
    } finally {
      setDeleting(false);
    }
  };

  const handleFeedback = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSendingFb(true);
    try {
      await api.submitFeedback({ category: fbCategory, message: fbMessage, route: window.location.pathname });
      setFbMessage('');
      onNotify?.('Feedback received. Thank you!', 'ok');
      onClose();
    } catch (err: any) {
      setError(err.message || 'Failed to send feedback.');
    } finally {
      setSendingFb(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Legal, privacy, and account tools"
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 p-0 sm:items-center sm:p-4"
    >
      <div className="flex max-h-[90dvh] w-full max-w-lg flex-col overflow-hidden rounded-t-2xl border border-line bg-surface text-ink sm:rounded-2xl">
        <div className="flex shrink-0 items-center justify-between border-b border-line px-4 py-3">
          <div className="flex items-center gap-2 overflow-x-auto">
            {(
              [
                { id: 'privacy', label: 'Privacy' },
                { id: 'terms', label: 'Terms' },
                { id: 'feedback', label: 'Feedback' },
                { id: 'delete', label: 'Delete Account' },
              ] as const
            ).map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() => {
                  setTab(t.id);
                  setError(null);
                }}
                className={`min-h-[40px] shrink-0 whitespace-nowrap rounded-lg px-3 text-sm font-medium ${
                  tab === t.id ? 'bg-accent-soft text-accent-text' : 'text-muted hover:text-ink'
                }`}
              >
                {t.label}
              </button>
            ))}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close dialog"
            className="flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-lg text-muted hover:bg-elevated hover:text-ink"
          >
            <X className="h-5 w-5" aria-hidden="true" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-5 text-sm leading-relaxed text-muted">
          {tab === 'privacy' && (
            <div className="space-y-4">
              <div className="flex items-center gap-2 text-ink">
                <Shield className="h-4 w-4 text-accent-text" aria-hidden="true" />
                <h2 className="text-base font-semibold">Privacy Policy</h2>
              </div>
              <p>
                UADE stores your account profile in Firebase Authentication and Firestore, and stores your project files
                inside your isolated per-user workspace directory. We do not sell personal data or run third-party ad
                trackers.
              </p>
              <p>
                Data collected: email address, display name, optional profile photo URL (from Google Sign-In), project
                source code you create or import, and optional feedback messages you submit.
              </p>
              <p>
                Retention &amp; control: You can export your workspace data or permanently delete your workspace data at
                any time from Settings or this dialog.
              </p>
              <button
                type="button"
                onClick={() =>
                  downloadWithAuth('/api/account/export', 'uade-account-export.json').catch((e) =>
                    onNotify?.(e.message, 'err')
                  )
                }
                className="inline-flex min-h-[48px] items-center gap-2 rounded-lg border border-line bg-elevated px-4 text-sm font-medium text-ink hover:border-accent"
              >
                <Download className="h-4 w-4" aria-hidden="true" />
                Export my data (JSON)
              </button>
            </div>
          )}

          {tab === 'terms' && (
            <div className="space-y-4">
              <h2 className="text-base font-semibold text-ink">Terms of Service</h2>
              <p>
                UADE is provided as a mobile-first development workspace. Free accounts include 50 MB workspace storage,
                up to 3 concurrent executions, and 2 active terminal sessions.
              </p>
              <p>
                Acceptable use: Do not run cryptocurrency miners, network scanners, denial-of-service scripts, reverse
                shells, or attempts to escape the sandbox or access other users&apos; files. Automated abuse checks may
                terminate violating runs.
              </p>
              <p>
                Warranty &amp; backups: Always keep copies of critical code outside any free-tier cloud workspace using
                ZIP export or Git push.
              </p>
            </div>
          )}

          {tab === 'feedback' && (
            <form onSubmit={handleFeedback} className="space-y-4">
              <div className="flex items-center gap-2 text-ink">
                <MessageSquare className="h-4 w-4 text-accent-text" aria-hidden="true" />
                <h2 className="text-base font-semibold">Report a bug or share feedback</h2>
              </div>
              <label className="flex flex-col gap-1.5 text-xs font-medium text-muted">
                Category
                <select
                  value={fbCategory}
                  onChange={(e) => setFbCategory(e.target.value as any)}
                  className="min-h-[48px] rounded-lg border border-line bg-inset px-3 text-sm text-ink"
                >
                  <option value="bug">Bug report</option>
                  <option value="performance">Speed / performance</option>
                  <option value="feature">Feature request</option>
                  <option value="other">Other</option>
                </select>
              </label>
              <label className="flex flex-col gap-1.5 text-xs font-medium text-muted">
                Details (what happened, where, and what you expected)
                <textarea
                  required
                  minLength={5}
                  maxLength={2000}
                  rows={4}
                  value={fbMessage}
                  onChange={(e) => setFbMessage(e.target.value)}
                  placeholder="Describe the issue or idea…"
                  className="rounded-lg border border-line bg-inset p-3 text-sm text-ink placeholder:text-subtle"
                />
              </label>
              {error && (
                <div role="alert" className="rounded-lg border border-err/40 bg-err/10 px-3 py-2 text-sm text-err">
                  {error}
                </div>
              )}
              <button
                type="submit"
                disabled={sendingFb}
                className="flex min-h-[48px] w-full items-center justify-center rounded-lg bg-accent px-4 text-sm font-semibold text-accent-ink hover:bg-accent-hover disabled:opacity-50"
              >
                {sendingFb ? 'Sending…' : 'Send feedback'}
              </button>
            </form>
          )}

          {tab === 'delete' && (
            <div className="space-y-4">
              <div className="flex items-center gap-2 text-err">
                <Trash2 className="h-4 w-4" aria-hidden="true" />
                <h2 className="text-base font-semibold text-ink">Delete Account Data</h2>
              </div>
              <p>
                This permanently deletes all projects, build artifacts, and feedback stored under your UADE account on
                this server, then signs you out. This action cannot be undone.
              </p>
              <label className="flex flex-col gap-1.5 text-xs font-medium text-muted">
                Type DELETE to confirm
                <input
                  type="text"
                  value={confirmText}
                  onChange={(e) => setConfirmText(e.target.value)}
                  placeholder="DELETE"
                  className="min-h-[48px] rounded-lg border border-line bg-inset px-3 font-mono text-sm text-ink"
                />
              </label>
              {error && (
                <div role="alert" className="rounded-lg border border-err/40 bg-err/10 px-3 py-2 text-sm text-err">
                  {error}
                </div>
              )}
              <button
                type="button"
                disabled={deleting || confirmText.trim() !== 'DELETE'}
                onClick={handleDelete}
                className="flex min-h-[48px] w-full items-center justify-center rounded-lg bg-err px-4 text-sm font-semibold text-white disabled:opacity-40"
              >
                {deleting ? 'Deleting…' : 'Permanently delete my workspace'}
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
