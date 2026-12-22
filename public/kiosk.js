'use strict';

// Used only if the server can't be reached at all for /api/turn-credentials
// (a network hiccup) — the server is the real source of ICE servers now,
// since Cloudflare's TURN credentials are short-lived and minted per call
// rather than hardcoded here. See turn.js / server.js.
const FALLBACK_ICE_SERVERS = [{ urls: 'stun:stun.l.google.com:19302' }];

async function getIceServers() {
  try {
    const res = await fetch('/api/turn-credentials');
    const data = await res.json();
    if (Array.isArray(data.iceServers) && data.iceServers.length) return data.iceServers;
  } catch (err) {
    console.warn('Could not fetch TURN credentials, falling back to STUN-only:', err);
  }
  return FALLBACK_ICE_SERVERS;
}

const WAIT_WARNING_MS = 60 * 1000;
const IDLE_RESET_MS = 4000;
const CONSENT_IDLE_MS = 90 * 1000; // an unattended consent screen returns to the welcome screen
let consentIdleHandle = null;
let footerConfig = null; // from /api/call-config (Admin > Configuration > Kiosk footer)
let consentConfig = null; // from /api/call-config; null = use the text already in kiosk.html

/** Paragraphs are separated by a blank line; **bold** is the only formatting. Built with DOM nodes, never innerHTML. */
function fillConsentText(box, text) {
  box.textContent = '';
  if (window.RichText && RichText.looksLikeHtml(text)) { box.innerHTML = RichText.sanitize(text); return; } // formatted text from the admin editor, filtered again here
  String(text || '').split(/\n\s*\n/).forEach((para) => {
    const p = document.createElement('p');
    para.trim().split(/(\*\*[^*]+\*\*)/).forEach((part) => {
      if (/^\*\*[^*]+\*\*$/.test(part)) { const b = document.createElement('strong'); b.textContent = part.slice(2, -2); p.appendChild(b); }
      else if (part) p.appendChild(document.createTextNode(part));
    });
    if (p.childNodes.length) box.appendChild(p);
  });
}

function renderKioskFooter() {
  const f = footerConfig;
  const el = document.getElementById('kiosk-footer');
  if (!f || !f.enabled) { el.classList.add('hidden'); el.dataset.off = '1'; return; }
  delete el.dataset.off;
  const tag = document.getElementById('kiosk-footer-tagline');
  tag.textContent = f.tagline || '';
  tag.classList.toggle('hidden', !f.tagline);
  const showP = !!f.privacyBody, showT = !!f.termsBody;
  const pBtn = document.getElementById('kf-privacy'), tBtn = document.getElementById('kf-terms');
  pBtn.textContent = f.privacyLabel; pBtn.classList.toggle('hidden', !showP);
  tBtn.textContent = f.termsLabel; tBtn.classList.toggle('hidden', !showT);
  document.getElementById('kf-sep').classList.toggle('hidden', !(showP && showT));
  document.querySelector('.kf-links').classList.toggle('hidden', !(showP || showT));
  const copy = document.getElementById('kiosk-footer-copy');
  copy.textContent = String(f.copyright || '').replace(/\{year\}/g, String(new Date().getFullYear()));
  copy.classList.toggle('hidden', !f.copyright);
  updateKioskFooterVisibility();
}

function updateKioskFooterVisibility() {
  const el = document.getElementById('kiosk-footer');
  if (!el) return;
  const onScreen = !!kioskName && !!screens['screen-idle'] && (screens['screen-idle'].classList.contains('active') || screens['screen-ended'].classList.contains('active'));
  const hasContent = !!footerConfig && footerConfig.enabled && (footerConfig.tagline || footerConfig.copyright || footerConfig.privacyBody || footerConfig.termsBody);
  el.classList.toggle('hidden', !(onScreen && hasContent));
  setFooterHeightVar();
}

/** Tells the CSS how tall the footer is, so screens leave room for it instead of sitting underneath. */
function setFooterHeightVar() {
  const el = document.getElementById('kiosk-footer');
  const h = el && !el.classList.contains('hidden') ? el.offsetHeight : 0;
  document.documentElement.style.setProperty('--footer-h', h + 'px');
}
window.addEventListener('resize', setFooterHeightVar);
if (window.ResizeObserver) new ResizeObserver(setFooterHeightVar).observe(document.getElementById('kiosk-footer'));

let kfModalTimer = null;
function openKioskFooterDoc(title, body) {
  document.getElementById('kf-modal-title').textContent = title;
  fillConsentText(document.getElementById('kf-modal-body'), body);
  document.getElementById('kf-modal').classList.remove('hidden');
  document.getElementById('kf-modal-body').scrollTop = 0;
  clearTimeout(kfModalTimer);
  kfModalTimer = setTimeout(closeKioskFooterDoc, 120 * 1000); // an unattended kiosk goes back to normal
}
function closeKioskFooterDoc() {
  clearTimeout(kfModalTimer);
  document.getElementById('kf-modal').classList.add('hidden');
}
document.getElementById('kf-privacy').addEventListener('click', () => footerConfig && openKioskFooterDoc(footerConfig.privacyLabel, footerConfig.privacyBody));
document.getElementById('kf-terms').addEventListener('click', () => footerConfig && openKioskFooterDoc(footerConfig.termsLabel, footerConfig.termsBody));
document.getElementById('kf-modal-close').addEventListener('click', closeKioskFooterDoc);

function renderConsentScreen() {
  const c = consentConfig;
  if (!c || !c.enabled) return;
  document.getElementById('consent-title').textContent = c.title;
  const intro = document.getElementById('consent-intro');
  intro.textContent = c.intro || '';
  intro.classList.toggle('hidden', !c.intro);
  fillConsentText(document.getElementById('consent-text'), c.body);
  document.getElementById('btn-consent-agree').textContent = c.agreeLabel;
  document.getElementById('btn-consent-decline').textContent = c.declineLabel;
}
// The rating prompt gets much longer than a plain "call ended" screen, since
// a guest needs time to tap stars and type optional remarks. If they never
// interact, this is the fallback that still returns the kiosk to idle.
const RATING_AUTO_RESET_MS = 45 * 1000;
const RATING_THANKS_RESET_MS = 3000;
const CONNECT_TIMEOUT_MS = 15 * 1000; // if WebRTC never reaches "connected" in this window
                                        // (most commonly: no TURN server and the network
                                        // blocks direct peer-to-peer), fail loudly instead
                                        // of leaving the guest staring at a blank screen.
const CONNECTED_TOAST_MS = 3200; // how long the center-screen "You're connected
                                   // with <agent>" spotlight stays up before it
                                   // shrinks into the small corner badge — see
                                   // showConnectedNotice() below.

// ---- Kiosk identity / login ---------------------------------------------
// Each kiosk device signs in with its own kiosk account (name + password,
// managed in the admin dashboard) instead of a free-text label. The server
// enforces exactly one active session per kiosk account (see server.js's
// kioskSessions map), so a second device signing in with the same password
// is rejected with reason:'already-active' until the first signs out — or
// its connection drops and the server's own heartbeat notices (typically
// within ~20-40s).
//
// sessionStorage (not localStorage), matching agent.js's convention:
// survives a page refresh but clears when the browser/tab fully closes, so
// a kiosk that reboots has to sign in again — which also frees up the
// session slot if the device lost power without signing out cleanly.
const KIOSK_PASSWORD_STORAGE_KEY = 'vfd_kiosk_password';
// Handed back by the server on kiosk-login-ok and replayed on every
// relogin attempt (manual retype or the automatic isReconnect kind). It's
// how the server tells a page-refresh reconnect (same session, brand-new
// WebSocket) apart from a genuinely different device signing in with the
// same password — see the isSameSessionReconnect comment in server.js's
// kiosk-login handler for why that distinction needs a token rather than
// just noticing the old connection is still registered.
const KIOSK_SESSION_TOKEN_STORAGE_KEY = 'vfd_kiosk_session_token';
const KIOSK_LOGIN_TIMEOUT_MS = 20000; // Render free-tier cold starts can take ~30-60s;
                                       // this at least turns a silent hang into a visible message.
const KIOSK_RECONNECT_MS = 4000; // fixed interval — simpler than agent.js's exponential
                                  // backoff, appropriate for an unattended device that
                                  // should just keep trying until the server is back.

let kioskName = null;
let kioskLoginInProgress = false;
let lastKioskLoginPassword = null;
let kioskLoginTimeoutHandle = null;
let kioskReconnectTimer = null;

function setKioskLoginBusy(busy) {
  const btn = document.querySelector('#kiosk-login-form button[type="submit"]');
  if (btn) { btn.disabled = busy; btn.textContent = busy ? 'Signing in…' : 'Sign In'; }
}

function setKioskLoginMessage(text, { error = true } = {}) {
  const el = document.getElementById('kiosk-login-error');
  if (!text) { el.classList.add('hidden'); return; }
  el.textContent = text;
  el.style.color = error ? '' : 'var(--sub)';
  el.classList.remove('hidden');
}

function showKioskLoginError(text) {
  kioskLoginInProgress = false;
  clearTimeout(kioskLoginTimeoutHandle);
  setKioskLoginBusy(false);
  setKioskLoginMessage(text, { error: true });
}

// ---- Sign-out confirmation modal (guards the idle screen's "Sign out"
// link — see kiosk.html's comment on #kiosk-signout-modal) ----
function setKioskSignoutBusy(busy) {
  const btn = document.querySelector('#kiosk-signout-form button[type="submit"]');
  if (btn) { btn.disabled = busy; btn.textContent = busy ? 'Signing out…' : 'Sign Out'; }
}

function setKioskSignoutMessage(text) {
  const el = document.getElementById('kiosk-signout-error');
  if (!text) { el.classList.add('hidden'); return; }
  el.textContent = text;
  el.classList.remove('hidden');
}

function openKioskSignoutModal() {
  document.getElementById('kiosk-signout-input').value = '';
  setKioskSignoutMessage(null);
  setKioskSignoutBusy(false);
  document.getElementById('kiosk-signout-modal').classList.remove('hidden');
  document.getElementById('kiosk-signout-input').focus();
}

function closeKioskSignoutModal() {
  document.getElementById('kiosk-signout-modal').classList.add('hidden');
  document.getElementById('kiosk-signout-input').value = '';
  setKioskSignoutMessage(null);
}

function scheduleKioskReconnect() {
  clearTimeout(kioskReconnectTimer);
  kioskReconnectTimer = setTimeout(() => {
    kioskReconnectTimer = null;
    const password = sessionStorage.getItem(KIOSK_PASSWORD_STORAGE_KEY);
    if (password) loginKiosk(password, { isReconnect: true });
  }, KIOSK_RECONNECT_MS);
}

function loginKiosk(password, { isReconnect = false } = {}) {
  kioskLoginInProgress = true;
  lastKioskLoginPassword = password;
  if (!isReconnect) {
    setKioskLoginBusy(true);
    setKioskLoginMessage(null);
  }

  connectWS()
    .then(() => {
      const sessionToken = sessionStorage.getItem(KIOSK_SESSION_TOKEN_STORAGE_KEY);
      wsSend({ type: 'kiosk-login', password, sessionToken: sessionToken || undefined });
      clearTimeout(kioskLoginTimeoutHandle);
      kioskLoginTimeoutHandle = setTimeout(() => {
        if (kioskLoginInProgress) {
          if (!isReconnect) {
            showKioskLoginError('No response from the server after 20s. If this app was asleep it can take up to a minute to wake up — try again.');
          }
          try { ws.close(); } catch { /* ignore */ }
        }
      }, KIOSK_LOGIN_TIMEOUT_MS);
    })
    .catch(() => {
      kioskLoginInProgress = false;
      if (isReconnect) {
        scheduleKioskReconnect();
      } else {
        showKioskLoginError('Could not reach the front desk. Please try again.');
      }
    });
}

// Kiosk chat provider state (see applyKioskChatProvider below) — declared up here because showScreen() runs early.
let kioskChatProvider = 'builtin';
let externalChatLoaded = false;
const externalChatEls = new Set(); // elements the external script added directly to <body>
let externalChatObserver = null;
let lastCallConfigAt = Date.now();

const screens = {};
document.querySelectorAll('.screen').forEach((el) => (screens[el.id] = el));
function showScreen(id) {
  Object.values(screens).forEach((el) => el.classList.remove('active'));
  screens[id].classList.add('active');
  updateKchatVisibility();
  updateKioskFooterVisibility();
  if (!screens['screen-idle'].classList.contains('active') && !screens['screen-ended'].classList.contains('active')) closeKioskFooterDoc();
}

// ---- Per-kiosk branding --------------------------------------------------
// Overrides the global kiosk.css look (accent color, logo, background
// photo) for whichever kiosk account this device is signed in as — set
// from the admin dashboard's Kiosk Accounts panel. Any field a kiosk
// account doesn't override just falls back to the site-wide default
// (kiosk.css's :root values and public/branding/logo.svg /
// background.jpg), so a kiosk with no branding configured looks exactly
// like it did before this feature existed.
const DEFAULT_LOGO_SRC = 'branding/logo.svg';

/** Darkens a #rrggbb hex color by `amount` (0-1) — used to derive --accent-2
 *  (the pressed/hover shade) from a single admin-supplied accent color,
 *  the same relationship the default theme's --accent/--accent-2 have. */
function darkenHex(hex, amount = 0.18) {
  const m = /^#([0-9a-fA-F]{6})$/.exec(hex || '');
  if (!m) return hex;
  const num = parseInt(m[1], 16);
  const channel = (shift) => {
    const v = Math.round(((num >> shift) & 0xff) * (1 - amount));
    return v.toString(16).padStart(2, '0');
  };
  return `#${channel(16)}${channel(8)}${channel(0)}`;
}

function applyKioskBranding(branding) {
  branding = branding || {};
  const root = document.documentElement.style;

  if (branding.accentColor && /^#[0-9a-fA-F]{6}$/.test(branding.accentColor)) {
    root.setProperty('--accent', branding.accentColor);
    root.setProperty('--accent-2', darkenHex(branding.accentColor));
  } else {
    root.removeProperty('--accent');
    root.removeProperty('--accent-2');
  }

  document.querySelectorAll('.brand-mark').forEach((img) => {
    img.src = branding.logoUrl || DEFAULT_LOGO_SRC;
  });

  if (branding.backgroundUrl) {
    // Same layered wash + fallback gradient as kiosk.css's default
    // background-image, just with the kiosk-specific photo swapped in —
    // an inline style here simply wins the cascade over the stylesheet
    // rule, no !important needed.
    document.body.style.backgroundImage =
      `linear-gradient(180deg, rgba(255, 255, 255, 0.9), rgba(255, 255, 255, 0.96)), ` +
      `url('${branding.backgroundUrl}'), ` +
      `linear-gradient(160deg, #ffffff 0%, #eef4f9 100%)`;
  } else {
    document.body.style.backgroundImage = ''; // falls back to kiosk.css's default
  }
}

let ws = null;
let pc = null;
let localStream = null;
let currentTopic = null;
let waitStartedAt = null;
let waitTimerHandle = null;
let callStartedAt = null;
let callTimerHandle = null;
// Mic settings for calls. Echo cancellation matters most on the kiosk: its
// speaker plays the agent's voice and its mic would otherwise send it back,
// so the agent hears themselves. Explicit (rather than the browser default)
// so it can't silently be off; the goog* flags are Chrome's stricter
// echo-cancellation / high-pass filter and are ignored elsewhere.
const CALL_AUDIO_CONSTRAINTS = {
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
  googEchoCancellation: true,
  googHighpassFilter: true,
};

let micOn = true;
let camOn = true;
let connectTimeoutHandle = null;
// Whether the "connected to <agent>" spotlight has already played for the
// CURRENT peer connection — reset in startPeerConnection() so a transfer
// (teardownPeerConnectionOnly() + a fresh pc to the next agent) plays it
// again for the new agent, rather than only ever once per call.
let connectedNoticeShown = false;
let connectedNoticeTimer = null;

// ---- Language picker -----------------------------------------------------
// Scoped to CURRENTLY SIGNED-IN agents (server's `activeLanguages`, not the
// full-roster `languages`) — a guest standing at the kiosk right now only
// cares who can actually pick up, not who's tagged for a language but off
// shift. Fetched once at boot, then re-fetched right before the picker is
// shown (see maybeShowLanguageScreen()) so it reflects who's online at the
// moment that matters, not just whoever was on shift when the kiosk booted.
// Falls back to English only if the request fails, so the kiosk still works
// through a hiccup.
let availableLanguages = [{ code: 'en', label: 'English' }];
let currentLanguage = 'en';
let pendingTopic = null;

async function loadCallConfig() {
  try {
    const res = await fetch('/api/call-config');
    const data = await res.json();
    const languages = Array.isArray(data.activeLanguages) && data.activeLanguages.length
      ? data.activeLanguages
      : data.languages; // older server / unexpected shape — fall back to the roster-based list rather than nothing
    if (Array.isArray(languages) && languages.length) availableLanguages = languages;
    // Admin-configurable logo size (Configuration > Kiosk appearance) — a
    // CSS custom property so .brand-mark (kiosk.css) picks it up for both
    // the login and idle screens' logos in one place. Falls back to
    // kiosk.css's own 72px default if this is missing/invalid.
    applyKioskChatProvider(data.kioskChatProvider, data.kioskChatScriptUrl);
    if (data.consent) consentConfig = data.consent;
    if (Array.isArray(data.kioskChatPresets)) renderKchatPresets(data.kioskChatPresets);
    if (data.footer) { footerConfig = data.footer; renderKioskFooter(); }
    const logoSize = Number(data.logoSizePx);
    if (Number.isFinite(logoSize) && logoSize > 0) {
      document.documentElement.style.setProperty('--logo-size', `${logoSize}px`);
    }
  } catch (err) {
    console.warn('Could not fetch call config, defaulting to English only / 72px logo:', err);
  }
}
loadCallConfig();

// ---- Post-call rating ----
let currentCallId = null;
let currentAgentName = null;
let currentAgentAvatar = null; // the agent's avatar spec (see avatar.js), shown on the call card while their camera is off
let agentCameraOn = true;
let selectedStars = 0;
let endedResetHandle = null;

let wsOpenPromise = null;

function connectWS() {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return wsOpenPromise;
  }
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  ws = new WebSocket(`${proto}://${location.host}/ws?role=guest`);

  ws.addEventListener('message', (evt) => {
    let msg;
    try { msg = JSON.parse(evt.data); } catch { return; }
    handleServerMessage(msg);
  });

  ws.addEventListener('close', onWsClose);

  wsOpenPromise = new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  return wsOpenPromise;
}

function onWsClose() {
  // A sign-out confirmation in flight when the connection drops would
  // otherwise be stuck on "Signing out…" forever (the kiosk reconnects
  // and relogs in below, but that ack for the logout attempt is never
  // coming) — reset it rather than leaving a dead button behind.
  if (!document.getElementById('kiosk-signout-modal').classList.contains('hidden')) {
    setKioskSignoutBusy(false);
    setKioskSignoutMessage('Lost connection — try again.');
  }

  // Includes screen-language and screen-connecting now too — the camera/mic
  // can already be running on either of those (see startLanguagePreview()),
  // so a dropped connection there needs the same cleanupCall() as a dropped
  // call, not just screen-call/screen-waiting.
  const wasOnCall = screens['screen-call'].classList.contains('active') ||
                     screens['screen-waiting'].classList.contains('active') ||
                     screens['screen-language'].classList.contains('active') ||
                     screens['screen-connecting'].classList.contains('active');
  if (kioskName) {
    // We were signed in and the connection dropped unexpectedly (network
    // blip, server restart) rather than via an explicit sign-out. Clean up
    // any in-progress call silently and try to resume the same kiosk
    // session automatically, rather than stranding an unattended device on
    // a dead-end error screen.
    kioskName = null;
    if (wasOnCall) cleanupCall();
    showScreen('screen-kiosk-setup');
    const password = sessionStorage.getItem(KIOSK_PASSWORD_STORAGE_KEY);
    if (password) {
      setKioskLoginMessage('Reconnecting…', { error: false });
      setKioskLoginBusy(true);
      loginKiosk(password, { isReconnect: true });
    }
    return;
  }
  if (wasOnCall) {
    showError('Connection lost', 'We lost the connection to the front desk. Please try again.');
    cleanupCall();
  }
}

function wsSend(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
}

async function handleServerMessage(msg) {
  switch (msg.type) {
    case 'kiosk-login-ok':
      kioskLoginInProgress = false;
      clearTimeout(kioskLoginTimeoutHandle);
      clearTimeout(kioskReconnectTimer);
      kioskReconnectTimer = null;
      setKioskLoginBusy(false);
      setKioskLoginMessage(null);
      kioskName = msg.name;
      sessionStorage.setItem(KIOSK_PASSWORD_STORAGE_KEY, lastKioskLoginPassword);
      if (msg.sessionToken) sessionStorage.setItem(KIOSK_SESSION_TOKEN_STORAGE_KEY, msg.sessionToken);
      document.getElementById('kiosk-id-label').textContent = kioskName;
      applyKioskBranding(msg.branding);
      showScreen('screen-idle');
      wsSend({ type: 'kchat-sync' }); // resume a chat that was in progress before a refresh / reconnect
      break;

    case 'kiosk-login-fail':
      kioskLoginInProgress = false;
      clearTimeout(kioskLoginTimeoutHandle);
      sessionStorage.removeItem(KIOSK_PASSWORD_STORAGE_KEY);
      sessionStorage.removeItem(KIOSK_SESSION_TOKEN_STORAGE_KEY);
      applyKioskBranding(null); // back to the site-wide default look
      showScreen('screen-kiosk-setup');
      if (msg.reason === 'already-active') {
        showKioskLoginError('This kiosk is already signed in on another device. Sign it out there first, or ask an admin to force a sign-out.');
      } else {
        showKioskLoginError(msg.reason === 'too-many-attempts' ? 'Too many wrong passwords. Please wait 10 minutes and try again.' : 'Incorrect kiosk password. Try again.');
      }
      break;

    case 'kiosk-logout-ok':
      kioskName = null;
      sessionStorage.removeItem(KIOSK_PASSWORD_STORAGE_KEY);
      sessionStorage.removeItem(KIOSK_SESSION_TOKEN_STORAGE_KEY);
      document.getElementById('kiosk-login-input').value = '';
      setKioskLoginMessage(null);
      closeKioskSignoutModal();
      applyKioskBranding(null); // back to the site-wide default look
      showScreen('screen-kiosk-setup');
      break;

    case 'kiosk-logout-fail':
      // Wrong password on the sign-out confirmation — stay signed in and
      // keep the modal open rather than treating this like a real sign-out.
      setKioskSignoutBusy(false);
      setKioskSignoutMessage(msg.reason === 'too-many-attempts' ? 'Too many wrong passwords. Please wait 10 minutes and try again.' : 'Incorrect password.');
      document.getElementById('kiosk-signout-input').value = '';
      document.getElementById('kiosk-signout-input').focus();
      break;

    case 'kiosk-forced-logout':
      kioskName = null;
      sessionStorage.removeItem(KIOSK_PASSWORD_STORAGE_KEY);
      sessionStorage.removeItem(KIOSK_SESSION_TOKEN_STORAGE_KEY);
      cleanupCall();
      applyKioskBranding(null); // back to the site-wide default look
      showScreen('screen-kiosk-setup');
      showKioskLoginError(
        msg.reason === 'account-removed'
          ? 'This kiosk account was removed by an admin. Contact your administrator.'
          : 'This kiosk was signed out by an admin.'
      );
      break;

    // An admin changed this kiosk's branding while it's signed in (see the
    // admin dashboard's Kiosk Accounts panel) — applied live so a change
    // shows up immediately rather than needing a sign-out/back-in.
    case 'kiosk-branding-updated':
      applyKioskBranding(msg.branding);
      break;

    case 'queued':
      swallowNextCallEnded = false;
      currentCallId = msg.callId;
      document.getElementById('waiting-title').textContent = 'Connecting you to the next available agent…';
      hideBusyPrompt();
      showScreen('screen-waiting');
      document.getElementById('waiting-topic').textContent = currentTopic;
      waitStartedAt = Date.now();
      startWaitTimer();
      break;

    case 'agents-busy':
      showBusyPrompt();
      break;

    case 'agents-available':
      hideBusyPrompt();
      break;

    case 'kchat-state':
      kchatOnState(msg.chat);
      break;

    case 'kchat-name-required':
      kc.guestName = ''; renderKchat();
      break;
    case 'kchat-ended':
      kchatOnEnded();
      break;

    case 'call-accepted':
      hideBusyPrompt();
      currentAgentName = msg.agentName;
      currentAgentAvatar = msg.avatar || null;
      agentCameraOn = msg.cameraOn !== false;
      updateAgentCard();
      document.getElementById('call-agent-name').textContent = `${msg.agentName} · ${currentTopic}`;
      stopWaitTimer();
      await startPeerConnection();
      showScreen('screen-call');
      callStartedAt = Date.now();
      startCallTimer();
      break;

    // The agent turned their camera off/on, or changed their avatar mid-call.
    case 'agent-camera':
      agentCameraOn = !!msg.on;
      updateAgentCard();
      break;

    case 'agent-avatar':
      currentAgentAvatar = msg.avatar || null;
      updateAgentCard();
      break;

    case 'signal':
      await handleSignal(msg.signalType, msg.data);
      break;

    case 'call-hold':
      document.getElementById('hold-overlay').classList.remove('hidden');
      break;

    case 'call-resumed':
      document.getElementById('hold-overlay').classList.add('hidden');
      break;

    // The agent on the call just handed it back into the queue for someone
    // else to pick up (see agent.js's Transfer button) — the guest never
    // hung up, so this tears down the peer connection to the outgoing
    // agent (without touching the camera/mic, which stay live) and shows
    // the same waiting UI as the original wait, just reworded, until the
    // next agent answers and a fresh 'call-accepted' arrives.
    case 'call-transferring':
      stopCallTimer();
      teardownPeerConnectionOnly();
      hideBusyPrompt();
      document.getElementById('waiting-title').textContent = 'Connecting you to another agent…';
      document.getElementById('waiting-topic').textContent = currentTopic;
      waitStartedAt = Date.now();
      showScreen('screen-waiting');
      startWaitTimer();
      break;

    case 'call-ended':
      if (swallowNextCallEnded) { swallowNextCallEnded = false; break; }
      const reasonText = {
        'agent-ended': 'The agent ended the call.',
        'agent-disconnected': 'The agent lost connection. Please try again.',
      }[msg.reason] || 'We hope we could help. Have a great stay.';
      document.getElementById('ended-message').textContent = reasonText;
      cleanupCall();
      showEndedScreen();
      break;
  }
}

// ---- Post-call rating -----------------------------------------------------
// Shown on the "ended" screen whenever this call actually connected (we have
// a callId from the 'queued' message). A guest who cancels before connecting
// never sees it — there's no completed call to rate.
function showEndedScreen() {
  clearTimeout(endedResetHandle);
  showScreen('screen-ended');
  if (currentCallId) {
    showRatingPrompt();
    endedResetHandle = setTimeout(finishEndedScreen, RATING_AUTO_RESET_MS);
  } else {
    document.getElementById('rating-prompt').classList.add('hidden');
    document.getElementById('rating-thanks').classList.add('hidden');
    endedResetHandle = setTimeout(finishEndedScreen, IDLE_RESET_MS);
  }
}

function finishEndedScreen() {
  clearTimeout(endedResetHandle);
  endedResetHandle = null;
  currentCallId = null;
  currentAgentName = null;
  resetToIdle();
}

function showRatingPrompt() {
  selectedStars = 0;
  document.getElementById('rating-prompt').classList.remove('hidden');
  document.getElementById('rating-thanks').classList.add('hidden');
  document.getElementById('rating-details').classList.add('hidden');
  document.getElementById('rating-name').value = '';
  document.getElementById('rating-remarks').value = '';
  document.getElementById('rating-question').textContent = currentAgentName
    ? `How was your call with ${currentAgentName}?`
    : 'How was your call?';
  updateStarDisplay(0);
}

function updateStarDisplay(stars) {
  document.querySelectorAll('.star-btn').forEach((btn) => {
    btn.classList.toggle('selected', Number(btn.dataset.star) <= stars);
  });
}

async function submitRating() {
  const callId = currentCallId;
  const btn = document.getElementById('btn-submit-rating');
  btn.disabled = true;
  try {
    await fetch('/api/ratings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        callId,
        stars: selectedStars,
        guestName: document.getElementById('rating-name').value,
        remarks: document.getElementById('rating-remarks').value,
      }),
    });
  } catch (err) {
    console.warn('Could not submit rating:', err);
  }
  document.getElementById('rating-prompt').classList.add('hidden');
  document.getElementById('rating-thanks').classList.remove('hidden');
  clearTimeout(endedResetHandle);
  endedResetHandle = setTimeout(finishEndedScreen, RATING_THANKS_RESET_MS);
}

// ICE candidates can arrive (via the 'signal' WS message handler above,
// which does not wait for each async handleSignal() call to finish before
// the next message is dispatched) before setRemoteDescription() for the
// answer has resolved. Calling addIceCandidate() with no remote
// description yet throws, and that failure was previously being silently
// swallowed — dropping candidates the connection needed, which was
// causing calls to fail to connect and get killed by the connect timeout.
// Buffering until the remote description is set (then flushing) is the
// standard fix.
let pendingIceCandidates = [];

async function handleSignal(signalType, data) {
  if (!pc) return;
  if (signalType === 'answer') {
    await pc.setRemoteDescription(new RTCSessionDescription(data));
    const queued = pendingIceCandidates;
    pendingIceCandidates = [];
    for (const candidate of queued) {
      try { await pc.addIceCandidate(candidate); } catch (e) { console.warn('ICE add failed', e); }
    }
  } else if (signalType === 'ice') {
    if (pc.remoteDescription) {
      try { await pc.addIceCandidate(data); } catch (e) { console.warn('ICE add failed', e); }
    } else {
      pendingIceCandidates.push(data);
    }
  }
}

/**
 * Shows the "You're connected with <agent>" spotlight (center-screen,
 * pulsing-ring avatar — mirrors the agent dashboard's own incoming-call
 * toast) and, after CONNECTED_TOAST_MS, swaps it for a small persistent
 * corner badge that stays up for the rest of the call. Called once per
 * peer connection, the moment it actually reaches 'connected' — see
 * pc.onconnectionstatechange below.
 */
/**
 * Shows the branded call card (agent avatar + name + "voice only") over the
 * video while the agent's camera is off, and hides it when it's back on or
 * there's no agent (call ended / transferring).
 */
function updateAgentCard() {
  const wrap = document.getElementById('agent-card-wrap');
  const show = !!currentAgentName && !agentCameraOn;
  wrap.classList.toggle('hidden', !show);
  if (!show) return;
  const name = currentAgentName;
  document.getElementById('agent-card-avatar').innerHTML = VFDAvatar.html(currentAgentAvatar, { size: 220, talking: true, name });
  document.getElementById('agent-card-name').textContent = name;
  document.getElementById('agent-card-voice-text').textContent = `Voice only — ${name}'s camera is off`;
}

function showConnectedNotice(agentName, topic) {
  const name = agentName || 'your agent';
  const initial = name.trim().charAt(0).toUpperCase() || '?';

  document.getElementById('connected-toast-avatar').textContent = initial;
  document.getElementById('connected-toast-name').textContent = name;
  document.getElementById('connected-toast-sub').textContent = topic || '';
  document.getElementById('connected-badge-avatar').textContent = initial;
  document.getElementById('connected-badge-text').textContent = `Connected · ${name}`;

  const dim = document.getElementById('connected-dim');
  const toast = document.getElementById('connected-toast');
  const badge = document.getElementById('connected-badge');

  badge.classList.add('hidden');
  dim.classList.remove('hidden');
  toast.classList.remove('hidden');

  clearTimeout(connectedNoticeTimer);
  connectedNoticeTimer = setTimeout(() => {
    dim.classList.add('hidden');
    toast.classList.add('hidden');
    // Only on the call screen is there anywhere for the badge to sit — a
    // guest who already hung up (or got transferred, see
    // teardownPeerConnectionOnly()) shouldn't see it pop in behind them.
    if (screens['screen-call'].classList.contains('active')) badge.classList.remove('hidden');
  }, CONNECTED_TOAST_MS);
}

/** Clears both stages of the notice and cancels its timer — called whenever
 *  the call screen is torn down (hangup, transfer, error) so nothing lingers
 *  or pops in for the next call. */
function hideConnectedNotice() {
  clearTimeout(connectedNoticeTimer);
  document.getElementById('connected-dim').classList.add('hidden');
  document.getElementById('connected-toast').classList.add('hidden');
  document.getElementById('connected-badge').classList.add('hidden');
}

async function startPeerConnection() {
  if (pc) { pc.close(); pc = null; } // defensive — should already be null (see teardownPeerConnectionOnly)
  connectedNoticeShown = false;
  hideConnectedNotice();
  const iceServers = await getIceServers();
  pc = new RTCPeerConnection({ iceServers });

  localStream.getTracks().forEach((track) => pc.addTrack(track, localStream));

  pc.ontrack = (evt) => {
    document.getElementById('remote-video').srcObject = evt.streams[0];
  };

  pc.onicecandidate = (evt) => {
    if (evt.candidate) wsSend({ type: 'signal', signalType: 'ice', data: evt.candidate });
  };

  pc.onconnectionstatechange = () => {
    if (!pc) return;
    console.warn('Peer connection state:', pc.connectionState);
    if (pc.connectionState === 'connected') {
      clearTimeout(connectTimeoutHandle);
      if (!connectedNoticeShown) {
        connectedNoticeShown = true;
        showConnectedNotice(currentAgentName, currentTopic);
      }
    } else if (pc.connectionState === 'failed') {
      clearTimeout(connectTimeoutHandle);
      failConnection();
    }
  };

  clearTimeout(connectTimeoutHandle);
  connectTimeoutHandle = setTimeout(() => {
    if (pc && pc.connectionState !== 'connected') failConnection();
  }, CONNECT_TIMEOUT_MS);

  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  wsSend({ type: 'signal', signalType: 'offer', data: offer });
}

function failConnection() {
  wsSend({ type: 'hangup' });
  cleanupCall();
  showError(
    'Could not connect',
    'We could not establish a stable video connection. This usually means the network is blocking a direct connection between devices — please try again, or dial 0 from a house phone.'
  );
}

// Shown after "Start Video Call", before the guest is actually in the
// queue — lets them pick a language so the queue can route (or later
// transfer) them to an agent who speaks it. Skipped automatically when
// only one language is configured, so a single-language property sees no
// extra tap (and in that case camera/mic permission is only requested
// once they'd land on screen-connecting below, same as before).
function maybeShowLanguageScreen(topic) {
  pendingTopic = topic;
  if (availableLanguages.length <= 1) {
    requestMediaAndJoin(topic, availableLanguages[0] ? availableLanguages[0].code : 'en');
    return;
  }
  const list = document.getElementById('language-list');
  list.innerHTML = '';
  availableLanguages.forEach((lang) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'language-btn';
    btn.textContent = lang.label;
    btn.addEventListener('click', () => requestMediaAndJoin(topic, lang.code));
    list.appendChild(btn);
  });
  showScreen('screen-language');
  startLanguagePreview();
}

/**
 * Best-effort early camera/mic request, kicked off as soon as the language
 * screen shows, so the guest can see a live self-preview (and we can
 * surface a permission problem) while they're picking a language instead
 * of only after. Not the authoritative success/failure path — if this
 * fails or is skipped (a single-language kiosk never calls it),
 * requestMediaAndJoin() below still tries again once a language is
 * actually picked; that's unchanged. If it succeeds, requestMediaAndJoin()
 * reuses this same stream rather than requesting a second one.
 */
async function startLanguagePreview() {
  const video = document.getElementById('language-preview-video');
  const note = document.getElementById('language-preview-note');
  note.classList.add('hidden');
  video.classList.remove('hidden');

  if (localStream && localStream.active) {
    video.srcObject = localStream;
    return;
  }

  try {
    const stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: CALL_AUDIO_CONSTRAINTS });
    localStream = stream;
    // The guest may have already cancelled (or this kiosk moved on some
    // other way) by the time permission resolves — still keep the stream
    // on `localStream` so cleanupCall() stops it properly rather than
    // leaving the camera/mic running with nothing showing it, just don't
    // attach it to a preview element that's no longer on screen.
    if (screens['screen-language'].classList.contains('active')) {
      video.srcObject = stream;
    }
  } catch (err) {
    video.classList.add('hidden');
    note.textContent = "Can't show a preview — camera/microphone access was blocked. You can still pick a language; we'll ask again once you connect.";
    note.classList.remove('hidden');
  }
}

async function requestMediaAndJoin(topic, language) {
  currentTopic = topic;
  currentLanguage = language || 'en';
  showScreen('screen-connecting');
  if (!localStream || !localStream.active) {
    try {
      localStream = await navigator.mediaDevices.getUserMedia({ video: true, audio: CALL_AUDIO_CONSTRAINTS });
    } catch (err) {
      showError('Camera access needed', 'Please allow camera and microphone access, then try again.');
      return;
    }
  }
  document.getElementById('local-video').srcObject = localStream;

  document.getElementById('connecting-title').textContent = 'Finding an available agent…';
  document.getElementById('connecting-sub').textContent = '';

  if (!kioskName || !ws || ws.readyState !== WebSocket.OPEN) {
    // The session dropped between the idle screen and tapping "Start" (a
    // brief network blip) — onWsClose() already kicked off a relogin, but
    // it hasn't landed yet. Sending an unauthenticated join-queue would
    // just be ignored by the server, so send the guest back instead of
    // leaving them stuck on the connecting screen.
    if (localStream) { localStream.getTracks().forEach((t) => t.stop()); localStream = null; }
    showError('Connection lost', 'We lost the connection to the front desk. Please try again.');
    return;
  }
  wsSend({ type: 'join-queue', topic, language: currentLanguage });
}

function startWaitTimer() {
  document.getElementById('waiting-warning').classList.add('hidden');
  waitTimerHandle = setInterval(() => {
    const elapsed = Date.now() - waitStartedAt;
    document.getElementById('waiting-time').textContent = formatTime(elapsed);
    if (elapsed > WAIT_WARNING_MS) {
      document.getElementById('waiting-warning').classList.remove('hidden');
    }
  }, 1000);
}
function stopWaitTimer() {
  clearInterval(waitTimerHandle);
  waitTimerHandle = null;
}

function startCallTimer() {
  callTimerHandle = setInterval(() => {
    document.getElementById('call-timer').textContent = formatTime(Date.now() - callStartedAt);
  }, 1000);
}
function stopCallTimer() {
  clearInterval(callTimerHandle);
  callTimerHandle = null;
}

function formatTime(ms) {
  const s = Math.floor(ms / 1000);
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${String(r).padStart(2, '0')}`;
}

// ---- "All agents are busy" prompt -----------------------------------------
// The server sends 'agents-busy' when no signed-in agent is set to Online
// for this guest's call, and 'agents-available' when one is again. The
// prompt swaps in for the normal waiting content; "Keep waiting" just puts
// that content back (the call stays queued and keeps ringing for agents),
// "End call" cancels like the normal Cancel button. If it becomes available
// while the prompt is still up, it clears itself — the agent already got
// the ring, so the guest shouldn't sit looking at a stale "busy" message.
function showBusyPrompt() {
  if (!screens['screen-waiting'].classList.contains('active')) return;
  document.getElementById('waiting-main').classList.add('hidden');
  document.getElementById('waiting-busy').classList.remove('hidden');
}
function hideBusyPrompt() {
  document.getElementById('waiting-busy').classList.add('hidden');
  document.getElementById('waiting-main').classList.remove('hidden');
}

function cleanupCall() {
  hideBusyPrompt();
  stopWaitTimer();
  stopCallTimer();
  clearTimeout(connectTimeoutHandle);
  pendingIceCandidates = [];
  if (pc) { pc.close(); pc = null; }
  if (localStream) { localStream.getTracks().forEach((t) => t.stop()); localStream = null; }
  micOn = true; camOn = true;
  currentAgentAvatar = null; agentCameraOn = true; // (currentAgentName stays — the rating prompt names the agent)
  document.getElementById('agent-card-wrap').classList.add('hidden');
  document.getElementById('hold-overlay').classList.add('hidden');
  hideConnectedNotice();
}

/**
 * Closes just the WebRTC peer connection to the current agent, leaving the
 * camera/mic (localStream) running — used for a transfer, where the guest
 * is about to be connected to a DIFFERENT agent and shouldn't have to
 * re-grant camera/mic permission (or see the picture flicker off) for a
 * call they never actually ended. startPeerConnection() builds a fresh
 * `pc` from the same localStream once the next agent answers.
 */
function teardownPeerConnectionOnly() {
  clearTimeout(connectTimeoutHandle);
  pendingIceCandidates = [];
  if (pc) { pc.close(); pc = null; }
  document.getElementById('hold-overlay').classList.add('hidden');
  currentAgentAvatar = null; agentCameraOn = true; // (currentAgentName stays — the rating prompt names the agent)
  document.getElementById('agent-card-wrap').classList.add('hidden');
  hideConnectedNotice(); // the outgoing agent's notice shouldn't linger into the transfer wait
}

function showError(title, message) {
  document.getElementById('error-title').textContent = title;
  document.getElementById('error-message').textContent = message;
  showScreen('screen-error');
  cleanupCall();
}

function resetToIdle() {
  showScreen('screen-idle');
}

// ---- UI wiring ----
document.getElementById('btn-start-call').addEventListener('click', async (e) => {
  const topic = e.currentTarget.dataset.topic;
  // Re-fetch which languages are usable right now (who's actually signed in
  // at this exact moment), rather than relying on whatever was current when
  // the kiosk booted — a quick call, and this is the moment that matters:
  // it decides both which languages the picker offers and whether the
  // picker even shows at all (maybeShowLanguageScreen skips it for a
  // single-language result).
  await loadCallConfig();
  // Privacy Notice & Consent comes first; the language screen (or, with a
  // single language, the connection) only follows once the guest agrees.
  pendingTopic = topic;
  if (consentConfig && consentConfig.enabled === false) { maybeShowLanguageScreen(topic); return; } // admin turned the notice off
  renderConsentScreen();
  showScreen('screen-consent');
  document.getElementById('consent-text').scrollTop = 0;
  clearTimeout(consentIdleHandle);
  consentIdleHandle = setTimeout(() => {
    if (screens['screen-consent'].classList.contains('active')) { pendingTopic = null; resetToIdle(); }
  }, CONSENT_IDLE_MS);
});

document.getElementById('btn-consent-agree').addEventListener('click', () => {
  clearTimeout(consentIdleHandle);
  maybeShowLanguageScreen(pendingTopic || 'Front Desk');
});

document.getElementById('btn-consent-decline').addEventListener('click', () => {
  clearTimeout(consentIdleHandle);
  pendingTopic = null;
  resetToIdle();
});

document.getElementById('btn-cancel-language').addEventListener('click', () => {
  pendingTopic = null;
  cleanupCall(); // stop the preview camera/mic started by startLanguagePreview() — a cancelled guest shouldn't leave it running
  resetToIdle();
});

document.getElementById('kiosk-login-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const value = document.getElementById('kiosk-login-input').value;
  if (!value) return;
  loginKiosk(value, { isReconnect: false });
});

document.getElementById('btn-kiosk-sign-out').addEventListener('click', () => {
  openKioskSignoutModal();
});

document.getElementById('btn-cancel-signout').addEventListener('click', () => {
  closeKioskSignoutModal();
});

document.getElementById('kiosk-signout-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const value = document.getElementById('kiosk-signout-input').value;
  if (!value) return;
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    setKioskSignoutMessage('Not connected right now — try again in a moment.');
    return;
  }
  setKioskSignoutBusy(true);
  setKioskSignoutMessage(null);
  wsSend({ type: 'kiosk-logout', password: value });
});

document.getElementById('btn-cancel-connecting').addEventListener('click', () => {
  cleanupCall();
  resetToIdle();
});

document.getElementById('btn-cancel-waiting').addEventListener('click', () => {
  wsSend({ type: 'cancel-wait' });
  cleanupCall();
  resetToIdle();
});

// Ending the call from the busy prompt goes straight back to idle. The server
// answers a cancelled wait with a 'call-ended', which would otherwise land the
// guest on the "We hope we could help" / rate-your-call screen for a call that
// never connected — so that one reply is swallowed (flag cleared on the next
// 'queued' too, so it can never eat a later call's real ending).
let swallowNextCallEnded = false;
document.getElementById('btn-busy-end').addEventListener('click', () => {
  swallowNextCallEnded = true;
  wsSend({ type: 'cancel-wait' });
  cleanupCall();
  currentCallId = null;
  resetToIdle();
});

document.getElementById('btn-busy-wait').addEventListener('click', hideBusyPrompt);

document.getElementById('btn-hangup').addEventListener('click', () => {
  // The guest hung up on a call that had actually connected (this button
  // only exists on the in-call screen) — that's still a completed call
  // worth rating, so route through the same ended/rating flow as a call
  // the agent ended, instead of jumping straight back to idle.
  wsSend({ type: 'hangup' });
  cleanupCall();
  document.getElementById('ended-message').textContent = 'We hope we could help. Have a great stay.';
  showEndedScreen();
});

document.getElementById('btn-error-retry').addEventListener('click', resetToIdle);

document.getElementById('btn-toggle-mic').addEventListener('click', (e) => {
  micOn = !micOn;
  if (localStream) localStream.getAudioTracks().forEach((t) => (t.enabled = micOn));
  e.currentTarget.classList.toggle('off', !micOn);
  e.currentTarget.textContent = micOn ? '🎤' : '🔇';
});

document.getElementById('btn-toggle-cam').addEventListener('click', (e) => {
  camOn = !camOn;
  if (localStream) localStream.getVideoTracks().forEach((t) => (t.enabled = camOn));
  e.currentTarget.classList.toggle('off', !camOn);
});

document.querySelectorAll('.star-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    selectedStars = Number(btn.dataset.star);
    updateStarDisplay(selectedStars);
    document.getElementById('rating-details').classList.remove('hidden');
  });
});

document.getElementById('btn-submit-rating').addEventListener('click', () => {
  if (selectedStars < 1) return;
  submitRating();
});

document.getElementById('btn-skip-rating').addEventListener('click', () => {
  finishEndedScreen();
});

showScreen('screen-kiosk-setup');
const storedKioskPassword = sessionStorage.getItem(KIOSK_PASSWORD_STORAGE_KEY);
if (storedKioskPassword) {
  setKioskLoginMessage('Signing in…', { error: false });
  setKioskLoginBusy(true);
  loginKiosk(storedKioskPassword, { isReconnect: true });
} else {
  connectWS().catch(() => {}); // pre-connect so signing in is instant once a password is entered
}


// ---- Kiosk chat -----------------------------------------------------------
// A live text chat with one agent (see server.js "Kiosk chat"). The launcher
// and panel only show on the idle / thank-you screens, never over a video
// call. When the agent closes the session the server tells us and we drop
// every message — the next guest never sees the previous conversation.
let kchatPresets = ['I have a question', 'I need something for my room']; // replaced by the admin's list (see renderKchatPresets)
const kc = { open: false, status: null, guestName: '', agentName: null, messages: [], ended: false, unread: 0 };
const kcEl = (id) => document.getElementById(id);

function kchatPhase() {
  if (kc.ended) return 'ended';
  if (kc.status === 'active') return 'live';
  if (kc.status === 'waiting') return 'waiting';
  if (!kc.guestName) return 'name';
  return 'greet';
}

// ---- Kiosk chat provider (Admin > Configuration > Kiosk chat) ----------
// 'builtin' = our own chat above. 'external' = a third-party widget loaded
// from an admin-supplied https script address. Only one is ever shown. An
// external script can't be unloaded, so switching back just hides whatever
// it added to the page.

function applyKioskChatProvider(provider, scriptUrl) {
  kioskChatProvider = provider === 'external' && scriptUrl ? 'external' : 'builtin';
  if (kioskChatProvider === 'external' && !externalChatLoaded) {
    externalChatLoaded = true;
    const baseline = new Set(Array.from(document.body.children));
    externalChatObserver = new MutationObserver((muts) => {
      for (const m of muts) m.addedNodes.forEach((n) => {
        if (n.nodeType === 1 && !baseline.has(n) && n.tagName !== 'SCRIPT') externalChatEls.add(n);
      });
      updateKchatVisibility();
    });
    externalChatObserver.observe(document.body, { childList: true });
    const s = document.createElement('script');
    s.src = scriptUrl;
    s.async = true;
    s.onerror = () => console.warn('External chat script could not be loaded:', scriptUrl);
    document.body.appendChild(s);
  }
  updateKchatVisibility();
}


function updateKchatVisibility() {
  const root = document.getElementById('kchat');
  const onChatScreen = !!kioskName && !!screens['screen-idle'] && (screens['screen-idle'].classList.contains('active') || screens['screen-ended'].classList.contains('active'));
  if (root) root.classList.toggle('hidden', !(onChatScreen && kioskChatProvider === 'builtin'));
  const showExternal = onChatScreen && kioskChatProvider === 'external';
  externalChatEls.forEach((el) => { el.style.display = showExternal ? '' : 'none'; });
  // Pick up an admin change without a page reload: re-read the setting when the idle screen comes back, at most once a minute.
  if (onChatScreen && Date.now() - lastCallConfigAt > 60000) { lastCallConfigAt = Date.now(); loadCallConfig(); }
}

function kchatOnState(chat) {
  const prevCount = kc.messages.length;
  kc.status = chat.status;
  if (chat.guestName) kc.guestName = chat.guestName;
  kc.agentName = chat.agentName || null;
  kc.messages = chat.messages || [];
  kc.ended = false;
  if (!kc.open && kc.messages.length > prevCount && kc.messages[kc.messages.length - 1].from !== 'guest') kc.unread += 1;
  renderKchat();
}

function kchatOnEnded() {
  const hadChat = kc.status !== null || kc.messages.length > 0;
  kc.status = null; kc.agentName = null; kc.messages = []; kc.unread = 0;
  if (hadChat) { kc.guestName = ''; kcEl('kchat-name-input').value = ''; } // next guest is asked for a name again
  kcEl('kchat-lightbox').classList.add('hidden'); kcEl('kchat-lightbox-img').removeAttribute('src');
  kc.ended = hadChat && kc.open;
  if (!kc.open) kc.ended = false;
  renderKchat();
}

function renderKchat() {
  const phase = kchatPhase();
  kcEl('kchat-launcher').classList.toggle('hidden', kc.open);
  kcEl('kchat-panel').classList.toggle('hidden', !kc.open);
  const badge = kcEl('kchat-unread');
  badge.classList.toggle('hidden', kc.unread === 0);
  badge.textContent = String(kc.unread);
  kcEl('kchat-title').textContent = phase === 'live' ? `Chat with ${kc.agentName || 'our team'}` : 'Chat with Customer Service';
  kcEl('kchat-sub').textContent = phase === 'live' ? 'Customer Service · Online' : phase === 'waiting' ? 'Connecting…' : phase === 'ended' ? 'Chat ended' : phase === 'name' ? 'Please tell us your name' : kc.guestName ? `Chatting as ${kc.guestName}` : 'We usually reply in a minute';
  kcEl('kchat-name-form').classList.toggle('hidden', phase !== 'name');

  const box = kcEl('kchat-messages');
  box.textContent = '';
  const add = (cls, text, meta, image) => {
    const row = document.createElement('div');
    row.className = 'kchat-row ' + cls;
    const b = document.createElement('div');
    b.className = 'kchat-bubble';
    if (image) {
      const im = document.createElement('img');
      im.className = 'kchat-img';
      im.alt = 'Picture from our team — tap to enlarge';
      im.src = image;
      im.addEventListener('click', () => { kcEl('kchat-lightbox-img').src = image; kcEl('kchat-lightbox').classList.remove('hidden'); });
      b.appendChild(im);
    }
    if (text) b.appendChild(document.createTextNode(text));
    row.appendChild(b);
    if (meta) { const m = document.createElement('div'); m.className = 'kchat-meta'; m.textContent = meta; row.appendChild(m); }
    box.appendChild(row);
  };
  const time = (at) => new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (phase === 'greet') add('agent', 'Hi! How can we help?', 'Customer Service');
  else if (phase !== 'ended') {
    kc.messages.forEach((m) => {
      if (m.from === 'guest') add('guest', m.text, `You · ${time(m.at)}`);
      else if (m.from === 'agent') add('agent', m.text, `${m.agentName || 'Agent'} · ${time(m.at)}`, m.image);
      else add('system', m.text, '');
    });
  }
  kcEl('kchat-quick').classList.toggle('hidden', phase !== 'greet' || kchatPresets.length === 0);
  kcEl('kchat-waiting').classList.toggle('hidden', phase !== 'waiting');
  kcEl('kchat-ended').classList.toggle('hidden', phase !== 'ended');
  kcEl('kchat-form').classList.toggle('hidden', phase === 'ended' || phase === 'name');
  box.scrollTop = box.scrollHeight;
}

function kchatSend(text) {
  text = String(text || '').trim();
  if (!text) return;
  wsSend({ type: 'kchat-send', text, guestName: kc.guestName });
}

kcEl('kchat-launcher-btn').addEventListener('click', () => { kc.open = true; kc.unread = 0; renderKchat(); });
kcEl('kchat-lightbox').addEventListener('click', () => { kcEl('kchat-lightbox').classList.add('hidden'); kcEl('kchat-lightbox-img').removeAttribute('src'); });
kcEl('kchat-min').addEventListener('click', () => { kc.open = false; if (kc.ended) kc.ended = false; renderKchat(); });
kcEl('kchat-new').addEventListener('click', () => { kc.ended = false; renderKchat(); });
// Preset messages come from Admin > Configuration > Kiosk chat. Buttons are rebuilt whenever the settings are read.
function renderKchatPresets(list) {
  kchatPresets = list.slice(0, 6);
  const box = kcEl('kchat-quick');
  box.textContent = '';
  kchatPresets.forEach((text) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = text;
    box.appendChild(b);
  });
  if (typeof renderKchat === 'function' && kc) renderKchat();
}
kcEl('kchat-quick').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (b) kchatSend(b.textContent);
});
kcEl('kchat-name-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const input = kcEl('kchat-name-input');
  const name = input.value.replace(/\s+/g, ' ').trim().slice(0, 40);
  const bad = !name;
  input.classList.toggle('invalid', bad);
  kcEl('kchat-name-error').classList.toggle('hidden', !bad);
  if (bad) { input.focus(); return; }
  kc.guestName = name;
  renderKchat();
  kcEl('kchat-input').focus();
});
kcEl('kchat-name-input').addEventListener('input', () => { kcEl('kchat-name-input').classList.remove('invalid'); kcEl('kchat-name-error').classList.add('hidden'); });
kcEl('kchat-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const input = kcEl('kchat-input');
  kchatSend(input.value);
  input.value = '';
});
renderKchat();
