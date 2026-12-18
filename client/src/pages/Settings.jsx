import { useEffect, useState } from 'react';
import { api } from '../api.js';
import { useI18n } from '../i18n.jsx';
import { claudeNeedsSignIn } from '../TopIcons.jsx';

const LOGIN_ACTIVE = ['requested', 'running'];

/**
 * Claude Code sign-in on the user's computer. "Sign in" asks the agent to run `claude auth login`:
 * the sign-in page opens in the computer's browser; its link and a code field are shown here too.
 */
function ClaudeSignIn({ me, reload }) {
  const { t, tError, lang } = useI18n();
  const [code, setCode] = useState('');
  const [sent, setSent] = useState(false);
  const [error, setError] = useState('');
  const login = me.claude_login;
  const active = LOGIN_ACTIVE.includes(login?.state);
  const locale = lang === 'ru' ? 'ru-RU' : 'en-GB';

  const post = async (path, body) => {
    setError('');
    try {
      await api(path, { method: 'POST', body });
      return true;
    } catch (e) {
      setError(tError(e));
      return false;
    } finally {
      reload();
    }
  };
  const start = () => { setSent(false); setCode(''); post('/me/claude-login'); };
  const cancel = () => post('/me/claude-login/cancel');
  const sendCode = async (e) => {
    e.preventDefault();
    if (!code.trim()) return;
    if (await post('/me/claude-login/code', { code: code.trim() })) { setCode(''); setSent(true); }
  };

  let status;
  if (me.claude_logged_in == null) status = <span className="muted">{t('claude.unknown')}</span>;
  else if (!me.claude_logged_in) status = <strong className="warn">{t('claude.signedOut')}</strong>;
  else if (me.claude_login_expires_at) {
    const until = new Date(me.claude_login_expires_at).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' });
    status = <strong className={claudeNeedsSignIn(me) ? 'warn' : 'ok'}>{t('claude.signedInUntil', { date: until })}</strong>;
  } else status = <strong className="ok">{t('claude.signedIn')}</strong>;

  return (
    <div className="claude-auth">
      <p>{status}</p>
      {active ? (
        <>
          <p>{t(login.state === 'requested' ? 'claude.waitingAgent' : 'claude.pageOpened')}</p>
          {login.url && (
            <p className="small">
              {t('claude.linkHint')}{' '}
              <a href={login.url} target="_blank" rel="noreferrer noopener">{t('claude.link')}</a>
            </p>
          )}
          {login.state === 'running' && (
            <form className="code-row" onSubmit={sendCode}>
              <input
                value={code}
                onChange={(e) => { setCode(e.target.value); setSent(false); }}
                placeholder={t('claude.codePlaceholder')}
                autoComplete="off"
                spellCheck={false}
              />
              <button type="submit" disabled={!code.trim()}>{t('claude.sendCode')}</button>
            </form>
          )}
          {sent && <p className="muted small">{t('claude.codeSent')}</p>}
          <button onClick={cancel}>{t('claude.cancel')}</button>
        </>
      ) : (
        <>
          {login?.state === 'succeeded' && <p className="ok small">{t('claude.done')}</p>}
          {login?.state === 'failed' && <p className="error small">{t(`claude.err.${login.error || 'failed'}`)}</p>}
          {!me.agent_online && <p className="muted small">{t('claude.agentOffline')}</p>}
          <button className={claudeNeedsSignIn(me) ? 'primary' : ''} onClick={start}>{t('claude.signIn')}</button>
        </>
      )}
      {error && <p className="error">{error}</p>}
    </div>
  );
}

/** Local agent settings, shown as a popup from the agent icon. */
export default function Settings({ me, reload, onClose }) {
  const { t, tError, lang } = useI18n();
  const [token, setToken] = useState('');
  const [error, setError] = useState('');
  const loginActive = LOGIN_ACTIVE.includes(me.claude_login?.state);

  // Keep the agent status fresh; faster while a Claude sign-in is in progress
  useEffect(() => {
    const id = setInterval(reload, loginActive ? 2000 : 10000);
    return () => clearInterval(id);
  }, [reload, loginActive]);

  const generate = async () => {
    if (me.has_agent_token && !confirm(t('settings.confirmReissue'))) return;
    try {
      const { token } = await api('/me/agent-token', { method: 'POST' });
      setToken(token);
      reload();
    } catch (e) {
      setError(tError(e));
    }
  };

  const server = window.location.origin;
  const locale = lang === 'ru' ? 'ru-RU' : 'en-GB';

  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="card modal">
        <div className="modal-head">
          <h3>{t('settings.title')}</h3>
          <button className="icon" onClick={onClose} aria-label={t('menu.close')}>✕</button>
        </div>
        <p>{t('settings.intro')}</p>
        <p>
          {t('settings.status')}{' '}
          {me.agent_online
            ? <strong className="ok">{t('agent.online')}</strong>
            : <strong className="muted">{t('agent.offline')}</strong>}
          {me.agent_last_seen && (
            <span className="muted small">
              {' '}{t('settings.lastSeen', { time: new Date(me.agent_last_seen).toLocaleString(locale) })}
            </span>
          )}
        </p>
        {me.has_agent_token && <ClaudeSignIn me={me} reload={reload} />}
        <button onClick={generate}>{t(me.has_agent_token ? 'settings.reissue' : 'settings.issue')}</button>
        {token && (
          <div className="token">
            <p>{t('settings.tokenOnce')}</p>
            <pre>{`npm run agent -- --server ${server} --token ${token}`}</pre>
            <p className="muted small">{t('settings.tokenSaved')}</p>
          </div>
        )}
        {error && <p className="error">{error}</p>}
      </div>
    </div>
  );
}
