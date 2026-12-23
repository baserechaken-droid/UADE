import { useEffect, useState } from 'react';
import { Code2, Mail, RefreshCw, ShieldCheck, WifiOff } from 'lucide-react';
import {
  mapFirebaseAuthError,
  resendVerificationEmail,
  signInWithEmail,
  signInWithGoogle,
  signOutAccount,
  signUpWithEmail,
} from '../lib/firebase';
import type { User } from 'firebase/auth';

interface AuthGateProps {
  authReady: boolean;
  user: User | null;
  onVerifiedRefresh?: () => Promise<void>;
  children: React.ReactNode;
}

export function AuthGate({ authReady, user, onVerifiedRefresh, children }: AuthGateProps) {
  const [mode, setMode] = useState<'signin' | 'signup'>('signin');
  const [displayName, setDisplayName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [isOffline, setIsOffline] = useState(typeof navigator !== 'undefined' ? !navigator.onLine : false);

  useEffect(() => {
    const goOnline = () => setIsOffline(false);
    const goOffline = () => setIsOffline(true);
    window.addEventListener('online', goOnline);
    window.addEventListener('offline', goOffline);
    return () => {
      window.removeEventListener('online', goOnline);
      window.removeEventListener('offline', goOffline);
    };
  }, []);

  if (!authReady) {
    return (
      <div className="flex min-h-dvh flex-col items-center justify-center bg-[#14181F] px-6 text-[#E8EBF0]">
        <div className="flex items-center gap-3">
          <RefreshCw className="h-5 w-5 animate-spin text-[#F2B544]" aria-hidden="true" />
          <span className="text-sm font-medium">Checking session…</span>
        </div>
      </div>
    );
  }

  // Signed in but email not verified yet (required by Firestore security rules)
  if (user && !user.emailVerified) {
    return (
      <div className="flex min-h-dvh flex-col items-center justify-center bg-[#14181F] px-4 py-8 text-[#E8EBF0]">
        <div className="w-full max-w-sm rounded-lg border border-[#2A3240] bg-[#1C222C] p-6">
          <div className="flex items-center gap-2 text-[#F2B544]">
            <Mail className="h-5 w-5" aria-hidden="true" />
            <h1 className="text-lg font-semibold text-[#E8EBF0]">Verify your email</h1>
          </div>
          <p className="mt-3 text-sm leading-relaxed text-[#9AA5B5]">
            We sent a verification link to <strong className="text-[#E8EBF0]">{user.email}</strong>. Open it, then tap
            the button below to access your isolated workspace.
          </p>

          {error && (
            <div role="alert" className="mt-4 rounded border border-[#F0716A]/40 bg-[#F0716A]/10 px-3 py-2 text-sm text-[#F0716A]">
              {error}
            </div>
          )}
          {notice && (
            <div className="mt-4 rounded border border-[#5CC49A]/40 bg-[#5CC49A]/10 px-3 py-2 text-sm text-[#5CC49A]">
              {notice}
            </div>
          )}

          <div className="mt-5 flex flex-col gap-2.5">
            <button
              type="button"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                setError(null);
                try {
                  await user.reload();
                  if (user.emailVerified) {
                    await onVerifiedRefresh?.();
                  } else {
                    setError('Email is not verified yet. Open the link from your inbox and retry.');
                  }
                } catch (e) {
                  setError(mapFirebaseAuthError(e));
                } finally {
                  setBusy(false);
                }
              }}
              className="flex min-h-[48px] w-full items-center justify-center rounded-md bg-[#F2B544] px-4 text-sm font-semibold text-[#14181F] hover:brightness-105 disabled:opacity-60"
            >
              I verified my email
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                setError(null);
                setNotice(null);
                try {
                  await resendVerificationEmail();
                  setNotice('Verification email sent again.');
                } catch (e) {
                  setError(mapFirebaseAuthError(e));
                } finally {
                  setBusy(false);
                }
              }}
              className="flex min-h-[48px] w-full items-center justify-center rounded-md border border-[#2A3240] bg-transparent px-4 text-sm font-medium text-[#E8EBF0] hover:bg-[#232A36] disabled:opacity-60"
            >
              Resend link
            </button>
            <button
              type="button"
              onClick={() => signOutAccount()}
              className="flex min-h-[48px] w-full items-center justify-center rounded-md px-4 text-sm font-medium text-[#9AA5B5] hover:text-[#E8EBF0]"
            >
              Sign out
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (user) {
    return <>{children}</>;
  }

  const handleGoogle = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await signInWithGoogle();
    } catch (e) {
      setError(mapFirebaseAuthError(e));
    } finally {
      setBusy(false);
    }
  };

  const handleEmailSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    if (!email.trim() || !password) {
      setError('Enter both your email address and password.');
      return;
    }
    if (mode === 'signup' && password.length < 8) {
      setError('Password must be at least 8 characters long.');
      return;
    }
    setBusy(true);
    try {
      if (mode === 'signin') {
        await signInWithEmail(email, password);
      } else {
        await signUpWithEmail(email, password, displayName);
        setNotice('Account created. Check your inbox to verify your email address.');
      }
    } catch (err) {
      setError(mapFirebaseAuthError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex min-h-dvh flex-col items-center justify-center bg-[#14181F] px-4 py-8 text-[#E8EBF0]">
      <div className="w-full max-w-sm rounded-lg border border-[#2A3240] bg-[#1C222C] p-6">
        <div className="flex items-center gap-2.5">
          <div className="flex h-10 w-10 items-center justify-center rounded-md bg-[#F2B544] text-[#14181F]">
            <Code2 className="h-5 w-5" aria-hidden="true" />
          </div>
          <div>
            <h1 className="text-lg font-semibold leading-tight text-[#E8EBF0]">UADE</h1>
            <p className="text-xs text-[#9AA5B5]">Mobile Code Workspace</p>
          </div>
        </div>

        {isOffline && (
          <div
            role="status"
            className="mt-4 flex items-center gap-2 rounded border border-[#F2B544]/40 bg-[#F2B544]/10 px-3 py-2 text-sm text-[#F2B544]"
          >
            <WifiOff className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>You are offline. Reconnect to sign in.</span>
          </div>
        )}

        <button
          type="button"
          disabled={busy || isOffline}
          onClick={handleGoogle}
          className="mt-5 flex min-h-[48px] w-full items-center justify-center gap-2.5 rounded-md bg-[#F2B544] px-4 text-sm font-semibold text-[#14181F] hover:brightness-105 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#F2B544] disabled:opacity-50"
        >
          {busy ? <RefreshCw className="h-4 w-4 animate-spin" aria-hidden="true" /> : <ShieldCheck className="h-4 w-4" aria-hidden="true" />}
          <span>Continue with Google</span>
        </button>

        <div className="my-5 flex items-center gap-3 text-xs text-[#9AA5B5]">
          <span className="h-px flex-1 bg-[#2A3240]" />
          <span>or email</span>
          <span className="h-px flex-1 bg-[#2A3240]" />
        </div>

        <div role="tablist" aria-label="Email authentication mode" className="mb-4 grid grid-cols-2 rounded-md bg-[#14181F] p-1">
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'signin'}
            onClick={() => {
              setMode('signin');
              setError(null);
            }}
            className={`min-h-[40px] rounded text-sm font-medium ${
              mode === 'signin' ? 'bg-[#1C222C] text-[#E8EBF0]' : 'text-[#9AA5B5]'
            }`}
          >
            Sign in
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'signup'}
            onClick={() => {
              setMode('signup');
              setError(null);
            }}
            className={`min-h-[40px] rounded text-sm font-medium ${
              mode === 'signup' ? 'bg-[#1C222C] text-[#E8EBF0]' : 'text-[#9AA5B5]'
            }`}
          >
            Create account
          </button>
        </div>

        <form onSubmit={handleEmailSubmit} className="flex flex-col gap-3">
          {mode === 'signup' && (
            <label className="flex flex-col gap-1 text-xs font-medium text-[#9AA5B5]">
              Display name
              <input
                type="text"
                autoComplete="name"
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                maxLength={80}
                placeholder="Ada Lovelace"
                className="min-h-[48px] rounded-md border border-[#2A3240] bg-[#14181F] px-3 text-sm text-[#E8EBF0] outline-none placeholder:text-[#667085] focus:border-[#F2B544]"
              />
            </label>
          )}
          <label className="flex flex-col gap-1 text-xs font-medium text-[#9AA5B5]">
            Email
            <input
              type="email"
              required
              autoComplete="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="you@example.com"
              className="min-h-[48px] rounded-md border border-[#2A3240] bg-[#14181F] px-3 text-sm text-[#E8EBF0] outline-none placeholder:text-[#667085] focus:border-[#F2B544]"
            />
          </label>
          <label className="flex flex-col gap-1 text-xs font-medium text-[#9AA5B5]">
            Password
            <input
              type="password"
              required
              minLength={mode === 'signup' ? 8 : 1}
              autoComplete={mode === 'signin' ? 'current-password' : 'new-password'}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder={mode === 'signup' ? 'At least 8 characters' : 'Your password'}
              className="min-h-[48px] rounded-md border border-[#2A3240] bg-[#14181F] px-3 text-sm text-[#E8EBF0] outline-none placeholder:text-[#667085] focus:border-[#F2B544]"
            />
          </label>

          {error && (
            <div
              role="alert"
              className="rounded border border-[#F0716A]/40 bg-[#F0716A]/10 px-3 py-2 text-sm text-[#F0716A]"
            >
              {error}
            </div>
          )}
          {notice && (
            <div className="rounded border border-[#5CC49A]/40 bg-[#5CC49A]/10 px-3 py-2 text-sm text-[#5CC49A]">
              {notice}
            </div>
          )}

          <button
            type="submit"
            disabled={busy || isOffline}
            className="mt-1 flex min-h-[48px] w-full items-center justify-center rounded-md border border-[#2A3240] bg-[#232A36] px-4 text-sm font-medium text-[#E8EBF0] hover:border-[#F2B544] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#F2B544] disabled:opacity-50"
          >
            {mode === 'signin' ? 'Sign in with email' : 'Create account'}
          </button>
        </form>

        <p className="mt-5 text-xs leading-relaxed text-[#9AA5B5]">
          Your projects live in your own private workspace. Free tier includes 50 MB storage, up to 3 concurrent runs,
          and 2 shell sessions.
        </p>
      </div>
    </div>
  );
}
