import { useEffect, useState } from 'react';
import { Eye, EyeOff, LockKeyhole } from '../icons';
import { api } from '../lib/api';

type Props = {
  /** '/auth' for staff, '/partner-auth' for channel partners. */
  authBase?: '/auth' | '/partner-auth';
  token?: string;
  /** Where the "sign in" button goes once the password is set. */
  onDone?: () => void;
};

/** Sets a new password from a single-use reset or account-setup link. */
export function ResetPasswordPage({ authBase = '/auth', token: given, onDone }: Props) {
  // Read once: the token is removed from the address bar right after the first render.
  const [token] = useState(() => given ?? new URLSearchParams(window.location.search).get('token') ?? '');
  const [state, setState] = useState<'checking' | 'valid' | 'invalid' | 'done'>('checking');
  const [info, setInfo] = useState<{ purpose?: string; name?: string }>({});
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [show, setShow] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    // Keep the token out of browser history and referrers once it has been read.
    if (!given && token) window.history.replaceState(null, '', window.location.pathname);
    if (!token) { setState('invalid'); return; }
    api<{ valid: boolean; purpose?: string; name?: string }>(`${authBase}/reset-password/validate?token=${encodeURIComponent(token)}`)
      .then(result => { setInfo(result); setState(result.valid ? 'valid' : 'invalid'); })
      .catch(() => setState('invalid'));
  }, [authBase, token, given]);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setError('');
    if (password !== confirm) return setError('The two passwords do not match');
    setBusy(true);
    try {
      await api(`${authBase}/reset-password`, { method: 'POST', body: JSON.stringify({ token, password }) });
      setState('done');
    } catch (caught: any) {
      setError(caught.message);
    } finally {
      setBusy(false);
    }
  };
  const goToSignIn = () => (onDone ? onDone() : window.location.assign('/login'));
  const setup = info.purpose === 'SETUP';

  return (
    <main className="login-page simple-login">
      <div className="login-shell">
        <section className="login-form-panel">
          <form className="login-card" onSubmit={submit}>
            <div className="login-module">{setup ? 'ACCOUNT SET-UP' : 'PASSWORD RESET'}</div>
            {state === 'checking' && <p>Checking your link…</p>}
            {state === 'invalid' && <>
              <h1>Link expired</h1>
              <p>This link is invalid, has already been used or has expired. Request a new one from the sign-in page or ask your administrator.</p>
              <button type="button" className="primary login-button" onClick={goToSignIn}>Back to sign in</button>
            </>}
            {state === 'done' && <>
              <h1>Password saved</h1>
              <p>Your password has been set. For your security, every other signed-in session has been ended.</p>
              <button type="button" className="primary login-button" onClick={goToSignIn}>Sign in</button>
            </>}
            {state === 'valid' && <>
              <h1>{setup ? `Welcome${info.name ? `, ${info.name}` : ''}` : 'Choose a new password'}</h1>
              <p>Use at least 10 characters with letters and numbers.</p>
              {error && <div className="form-error">{error}</div>}
              <label>New password<div className="input-icon"><LockKeyhole /><input type={show ? 'text' : 'password'} value={password} onChange={event => setPassword(event.target.value)} minLength={10} maxLength={128} required autoFocus autoComplete="new-password" /><button type="button" aria-label={show ? 'Hide password' : 'Show password'} onClick={() => setShow(!show)}>{show ? <EyeOff /> : <Eye />}</button></div></label>
              <label>Confirm password<div className="input-icon"><LockKeyhole /><input type={show ? 'text' : 'password'} value={confirm} onChange={event => setConfirm(event.target.value)} minLength={10} maxLength={128} required autoComplete="new-password" /></div></label>
              <button className="primary login-button" disabled={busy}>{busy ? 'Saving…' : 'Save password'}</button>
            </>}
            <div className="login-footer">Powered by <strong>Fortech</strong></div>
          </form>
        </section>
      </div>
    </main>
  );
}
