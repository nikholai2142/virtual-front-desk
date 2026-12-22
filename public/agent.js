'use strict';

// See kiosk.js for the same note: ICE servers now come from the server's
// /api/turn-credentials endpoint (Cloudflare TURN, minted per call) rather
// than a hardcoded array here. This is only the last-resort fallback if
// that request itself fails.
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

const screens = {};
document.querySelectorAll('.screen').forEach((el) => (screens[el.id] = el));
function showScreen(id) {
  Object.values(screens).forEach((el) => el.classList.remove('active'));
  screens[id].classList.add('active');
}

let ws = null;
let pc = null;
let localStream = null;
let remoteStream = null;
let currentCallId = null;
let currentTopic = null;
let currentKioskId = null;
let currentLanguageLabel = null;
let currentTransferredFrom = null;
let currentTransferNote = null;
let availableLanguages = [{ code: 'en', label: 'English' }]; // refreshed from the server, see refreshCallConfig()
let callStartedAt = null;
let callTimerHandle = null;
let noteDebounce = null;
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
let agentHasCamera = true; // false when this device has no camera (or it was blocked) — the call runs audio-only and the guest sees the avatar card
let myAvatar = null; // this agent's saved avatar spec, see avatar.js
let myName = '';
let chatConversations = new Map(); // conversationId -> conversation
let selectedChatId = null;
let myAgentId = null;
let kioskChats = new Map(); // id -> chat (waiting ones + the one I own)
let selectedKioskChatId = null; // active session id, only when I own it
let selectedKioskId = null;     // which kiosk's thread is open
let kchatHistoryList = [];      // closed sessions (text only)
let kchatToastDismissed = new Set();
let connectTimeoutHandle = null;
const CONNECT_TIMEOUT_MS = 15 * 1000; // see kiosk.js for why this exists
let recording = null; // active call-recording session, see startRecording() below
const uploadTokens = new Map(); // callId -> token the server requires for recording uploads

// ---- Screen wake lock ------------------------------------------------
// Keeps the device's screen from auto-locking while signed in, so the ring
// tone and queue updates aren't silently suspended the moment a phone/tablet
// times out (a locked screen freezes the whole tab — see the README's
// "Staying connected" section). This is a browser API doing what an admin
// would otherwise have to do by hand in the device's display settings, and
// it degrades silently wherever it isn't supported (older Safari, some
// in-app browsers) rather than blocking sign-in.
let wakeLock = null;
async function acquireWakeLock() {
  if (!('wakeLock' in navigator) || wakeLock) return;
  try {
    wakeLock = await navigator.wakeLock.request('screen');
    wakeLock.addEventListener('release', () => { wakeLock = null; });
    updateWakeLockIndicator();
  } catch {
    // Most commonly: the tab isn't visible right now (can't acquire one for
    // a hidden document) or the browser/OS declined it (e.g. low battery on
    // some platforms) — visibilitychange below retries once it's visible
    // again, and there's no ring-tone functionality lost either way, just
    // the extra safety net of the screen not needing to be kept on by hand.
    wakeLock = null;
    updateWakeLockIndicator();
  }
}
function releaseWakeLock() {
  if (wakeLock) wakeLock.release().catch(() => {});
  wakeLock = null;
}
function updateWakeLockIndicator() {
  const el = document.getElementById('wake-lock-indicator');
  if (!el) return;
  const supported = 'wakeLock' in navigator;
  el.classList.toggle('hidden', !supported);
  if (!supported) return;
  el.classList.toggle('wake-lock-active', Boolean(wakeLock));
  el.title = wakeLock
    ? "Keeping this screen awake so you don't miss a call"
    : "Couldn't keep the screen awake — check your device's display/lock settings";
}
// Re-request on becoming visible again: the API auto-releases whenever the
// document goes hidden (tab switched away, app backgrounded), and the spec
// gives no way to "resume" the same lock — a fresh request is the only way
// back once the tab is visible again.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && screens['screen-dashboard'].classList.contains('active')) {
    acquireWakeLock();
  }
});

// ---- Call hold -----------------------------------------------------------
let onHold = false;
let holdDeadline = null; // ms epoch — when the current hold auto-resumes
let holdCountdownHandle = null;
let configuredMaxHoldSeconds = 300; // refreshed from the server, see refreshCallConfig()

function beep() {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.frequency.value = 880;
    gain.gain.value = 0.08;
    osc.connect(gain).connect(ctx.destination);
    osc.start();
    setTimeout(() => { osc.stop(); ctx.close(); }, 180);
  } catch { /* ignore */ }
}

// ---- Call audio output device ------------------------------------------
// By default the BROWSER decides which physical output plays what — and on
// some OSes/browsers that's not one consistent choice: there's often a
// separate "default communications device" used for call audio from a plain
// "default device" used for ordinary page audio, so with both a speaker and
// a USB headset plugged in, the ring tone can come out of one while the
// call's audio comes out of the other. There's no way to ask the platform
// which default it'll pick for which; the only reliable fix is to stop
// relying on either default and explicitly pin BOTH to the SAME
// agent-chosen device, via HTMLMediaElement.setSinkId() — supported in
// Chrome/Edge/Firefox, not in Safari (no setSinkId at all), hence the
// feature-detect and the topbar picker staying hidden where it's not
// supported rather than offering something that can't work.
const SINK_ID_SUPPORTED = typeof HTMLMediaElement !== 'undefined' && typeof HTMLMediaElement.prototype.setSinkId === 'function';
const AUDIO_OUTPUT_STORAGE_KEY = 'vfd_audio_output_device';
let selectedAudioOutputId = localStorage.getItem(AUDIO_OUTPUT_STORAGE_KEY) || ''; // '' = system default

/** Applies the chosen output device to every element sound actually comes out of: the call's remote video/audio element, and the ring tone's audio sink (see playRingPulse below). Safe to call even where unsupported (no-op) or before either element has anything playing yet — each target is tried independently so one failing (e.g. a device that's since been unplugged) doesn't block the other. */
async function applyAudioOutput(deviceId) {
  if (!SINK_ID_SUPPORTED) return;
  for (const id of ['remote-video', 'ring-audio-sink']) {
    const el = document.getElementById(id);
    if (!el) continue;
    try {
      await el.setSinkId(deviceId);
    } catch (err) {
      console.warn(`Could not set audio output on #${id}:`, err.message);
    }
  }
}

/** Fills the topbar's output-device dropdown from whatever audio outputs the browser can currently see. Device labels stay blank ("Speaker 1", "Speaker 2", …) until this page has been granted a media permission at least once — answering a call does that — same limitation the browser itself has. */
async function populateAudioOutputSelect() {
  const select = document.getElementById('audio-output-select');
  if (!select || !SINK_ID_SUPPORTED || !navigator.mediaDevices?.enumerateDevices) return;
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const outputs = devices.filter((d) => d.kind === 'audiooutput');
    select.innerHTML = '<option value="">System default</option>';
    outputs.forEach((d, i) => {
      const opt = document.createElement('option');
      opt.value = d.deviceId;
      opt.textContent = d.label || `Speaker ${i + 1}`;
      select.appendChild(opt);
    });
    // The previously-picked device may have been unplugged since — fall back
    // to default rather than keep pointing setSinkId at a device that's gone.
    if (selectedAudioOutputId && !outputs.some((d) => d.deviceId === selectedAudioOutputId)) {
      selectedAudioOutputId = '';
      localStorage.removeItem(AUDIO_OUTPUT_STORAGE_KEY);
    }
    select.value = selectedAudioOutputId;
  } catch (err) {
    console.warn('Could not list audio output devices:', err.message);
  }
}

if (SINK_ID_SUPPORTED) {
  document.getElementById('audio-output-select').classList.remove('hidden');
  populateAudioOutputSelect();
  navigator.mediaDevices.addEventListener?.('devicechange', populateAudioOutputSelect);
}

document.getElementById('audio-output-select')?.addEventListener('change', (e) => {
  selectedAudioOutputId = e.target.value;
  localStorage.setItem(AUDIO_OUTPUT_STORAGE_KEY, selectedAudioOutputId);
  applyAudioOutput(selectedAudioOutputId);
});

// ---- Incoming-call ring tone ---------------------------------------------
// A single beep() on a new queue arrival is easy to miss if the agent isn't
// looking at the screen. This plays a repeating two-pulse "ring…ring…" tone
// (like a phone) for as long as a guest is waiting and this agent is free to
// take the call, and stops the moment it's answered (by this agent or
// another) or the agent goes into their own call.
const RING_MUTED_STORAGE_KEY = 'vfd_ring_muted';
let ringMuted = localStorage.getItem(RING_MUTED_STORAGE_KEY) === '1';
let ringAudioCtx = null;
let ringAudioDestination = null; // a MediaStreamAudioDestinationNode — the oscillators below render into this instead of ctx.destination, so the result is a MediaStream that #ring-audio-sink (and therefore setSinkId/applyAudioOutput) can actually control. Plain AudioContext.destination output can't be routed to a specific device this way.
let ringIntervalHandle = null;
let ringActive = false;
let lastQueueLength = 0;

/** Lazily builds the ring tone's audio graph and wires it into #ring-audio-sink — done once (not per-pulse) since recreating a MediaStreamDestination and restarting the sink element on every pulse would needlessly interrupt it. */
function ensureRingAudioGraph() {
  if (!ringAudioCtx) ringAudioCtx = new (window.AudioContext || window.webkitAudioContext)();
  if (!ringAudioDestination) {
    ringAudioDestination = ringAudioCtx.createMediaStreamDestination();
    const sinkEl = document.getElementById('ring-audio-sink');
    sinkEl.srcObject = ringAudioDestination.stream;
    sinkEl.play().catch(() => {}); // browsers that need a user gesture first will already have one by now (the agent had to click Sign In)
    applyAudioOutput(selectedAudioOutputId); // route it to the agent's chosen device, if any, from the very first ring
  }
  return ringAudioCtx;
}

function playRingPulse() {
  try {
    const ctx = ensureRingAudioGraph();
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    const now = ctx.currentTime;
    // Two short tones back-to-back, like a phone bell's double ring.
    [0, 0.28].forEach((offset) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = 950;
      gain.gain.setValueAtTime(0.0001, now + offset);
      gain.gain.linearRampToValueAtTime(0.16, now + offset + 0.02);
      gain.gain.linearRampToValueAtTime(0.0001, now + offset + 0.22);
      osc.connect(gain).connect(ringAudioDestination);
      osc.start(now + offset);
      osc.stop(now + offset + 0.24);
    });
  } catch { /* ignore */ }
}

// ---- Online / Busy status ---------------------------------------------
// An agent who's stepping away (lunch, helping someone in person) sets
// themselves to "busy": no ring tone and no floating pop-up for new calls.
// The server knows too (see 'set-status') — when EVERY agent is busy it tells
// the waiting kiosk, which asks the guest to try again later or keep waiting,
// and the moment someone goes back online the queue they already have rings
// them straight away. Remembered per browser tab (sessionStorage, like the
// sign-in itself) so a refresh doesn't silently flip a busy agent to online.
const STATUS_STORAGE_KEY = 'vfd_agent_status';
let agentStatus = 'online';
try { if (sessionStorage.getItem(STATUS_STORAGE_KEY) === 'busy') agentStatus = 'busy'; } catch { /* ignore */ }

function updateStatusButton() {
  const btn = document.getElementById('btn-status');
  if (!btn) return;
  const busy = agentStatus === 'busy';
  btn.classList.toggle('busy', busy);
  btn.querySelector('.status-label').textContent = busy ? 'Busy' : 'Online';
  btn.title = busy
    ? "You're set to Busy — no ring or pop-up for new calls. Click to go Online."
    : "You're Online and will be notified of new calls. Click to set yourself Busy.";
  btn.setAttribute('aria-pressed', busy ? 'true' : 'false');
}

function setAgentStatus(status) {
  agentStatus = status === 'busy' ? 'busy' : 'online';
  try { sessionStorage.setItem(STATUS_STORAGE_KEY, agentStatus); } catch { /* ignore */ }
  updateStatusButton();
  wsSend({ type: 'set-status', status: agentStatus });
  updateRingingState();   // going online with guests already waiting rings immediately
  updateIncomingToast();
}

function startRinging() {
  if (ringActive || ringMuted) return;
  ringActive = true;
  playRingPulse();
  ringIntervalHandle = setInterval(playRingPulse, 2200);
}

function stopRinging() {
  ringActive = false;
  clearInterval(ringIntervalHandle);
  ringIntervalHandle = null;
}

/** Call after anything that could change whether we should be ringing: a queue update, answering a call, or a call ending. */
function updateRingingState() {
  if (lastQueueLength > 0 && !currentCallId && !ringMuted && agentStatus === 'online') {
    startRinging();
  } else {
    stopRinging();
  }
}

// ---- Incoming-call floating toast ------------------------------------
// The ring tone alone is easy to miss if it's muted (shared front desk,
// a meeting) or the agent just isn't near a speaker, and the sidebar
// queue list isn't even visible from the Chats tab. This is a
// fixed-position, animated card that shows the longest-waiting call
// (queue[0] — the server and the sidebar list both order it oldest
// first) regardless of which tab is open, with its own Answer button —
// see .incoming-toast in agent.css. Unlike the ring tone, this is NOT
// silenced by ringMuted — it's the visual channel for agents who've
// muted audio but still want to see a call come in.
let lastQueueSnapshot = []; // full queue-update payload, set in renderQueue()
let toastDismissedCallId = null; // set by the ✕ button — suppresses the toast for that one call only, not the next one

function updateIncomingToast() {
  const toast = document.getElementById('incoming-call-toast');
  const head = lastQueueSnapshot[0];

  if (!head || currentCallId || agentStatus === 'busy' || head.callId === toastDismissedCallId) {
    toast.classList.add('hidden');
    return;
  }

  document.getElementById('ict-topic').textContent = head.topic;
  document.getElementById('ict-lang').textContent = head.languageLabel || '';
  document.getElementById('ict-kiosk').textContent = head.kioskId || '';
  document.getElementById('ict-kiosk-badge').classList.toggle('hidden', !head.kioskId);
  document.getElementById('ict-wait').dataset.queuedAt = head.queuedAt;
  updateIncomingToastWait();

  const noteEl = document.getElementById('ict-transfer-note');
  if (head.transferNote) {
    noteEl.textContent = `↪ from ${head.transferredFrom || 'another agent'}: "${head.transferNote}"`;
    noteEl.classList.remove('hidden');
  } else if (head.transferredFrom) {
    noteEl.textContent = `↪ transferred from ${head.transferredFrom}`;
    noteEl.classList.remove('hidden');
  } else {
    noteEl.classList.add('hidden');
  }

  const moreEl = document.getElementById('ict-more');
  const extra = lastQueueSnapshot.length - 1;
  if (extra > 0) {
    moreEl.textContent = `+${extra} more guest${extra === 1 ? '' : 's'} waiting`;
    moreEl.classList.remove('hidden');
  } else {
    moreEl.classList.add('hidden');
  }

  toast.classList.remove('hidden');
}

/** Ticks the toast's "waiting M:SS" readout — called from the same once-a-second interval that updates the sidebar's .qi-wait labels. */
function updateIncomingToastWait() {
  const el = document.getElementById('ict-wait');
  if (!el.dataset.queuedAt) return;
  const s = Math.floor((Date.now() - Number(el.dataset.queuedAt)) / 1000);
  el.textContent = `waiting ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

// sessionStorage (not localStorage): survives a page refresh, but clears
// when the tab/window closes — matches "stay signed in for this session"
// without leaving the password sitting around indefinitely on a shared
// front-desk computer.
const STORAGE_KEY = 'vfd_agent_password';

const LOGIN_TIMEOUT_MS = 20000; // Render free-tier cold starts can take ~30-60s;
                                 // this at least turns a silent hang into a visible message.
let loginInProgress = false;
let loginTimeoutHandle = null;
let lastLoginPassword = null;
let pendingChangePasswordNew = null;

function setLoginBusy(busy) {
  const btn = document.getElementById('login-submit');
  btn.disabled = busy;
  btn.textContent = busy ? 'Connecting…' : 'Sign In';
}

function showLoginError(text) {
  loginInProgress = false;
  clearTimeout(loginTimeoutHandle);
  setLoginBusy(false);
  const el = document.getElementById('login-error');
  el.textContent = text;
  el.classList.remove('hidden');
}

// ---- Reconnecting ----------------------------------------------------
// The dashboard's WebSocket has to sit open for however long an agent goes
// between calls — sometimes hours — which is exactly the situation most
// likely to hit a silent network drop: wifi blipping, a laptop sleeping and
// waking, a proxy timing out a connection it thinks is idle. Before this,
// a lost connection just turned the status dot red and sat there forever —
// nothing reconnected, so no new 'queue-update' (and the ring that comes
// with it) could ever arrive again. A call that came in after that point
// would never ring, with no sign anything was wrong beyond a small dot
// changing color. This reconnects automatically instead, with backoff, and
// also retries immediately when the tab becomes visible again (an agent is
// far more likely to check a tab right after switching back to it than to
// be staring at it when the backoff timer happens to fire).
let signedOutIntentionally = false;
let reconnecting = false;
let reconnectTimer = null;
let reconnectAttempt = 0;
const RECONNECT_BASE_MS = 2000;
const RECONNECT_MAX_MS = 30000;

function setConnectionStatus(state) {
  const dot = document.getElementById('agent-status-dot');
  if (state === 'connected') {
    dot.style.background = 'var(--good)';
    dot.title = 'Connected';
  } else if (state === 'reconnecting') {
    dot.style.background = '#f6c76a';
    dot.title = 'Reconnecting…';
  } else {
    dot.style.background = 'var(--danger)';
    dot.title = 'Disconnected';
  }
}

function scheduleReconnect() {
  if (signedOutIntentionally || reconnectTimer) return;
  setConnectionStatus('reconnecting');
  const delay = Math.min(RECONNECT_BASE_MS * 2 ** reconnectAttempt, RECONNECT_MAX_MS);
  reconnectAttempt += 1;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (signedOutIntentionally) return;
    const password = sessionStorage.getItem(STORAGE_KEY);
    if (password) connectWS(password, { isReconnect: true });
  }, delay);
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible' || signedOutIntentionally) return;
  if (!screens['screen-dashboard'].classList.contains('active')) return;
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  // Coming back to a hidden tab — don't make the agent wait out whatever
  // backoff delay happened to be in progress.
  clearTimeout(reconnectTimer);
  reconnectTimer = null;
  const password = sessionStorage.getItem(STORAGE_KEY);
  if (password) connectWS(password, { isReconnect: true });
});

function connectWS(password, { isReconnect = false } = {}) {
  loginInProgress = true;
  lastLoginPassword = password;
  reconnecting = isReconnect;
  if (!isReconnect) setLoginBusy(true);
  document.getElementById('login-error').classList.add('hidden');

  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  let socket;
  try {
    socket = new WebSocket(`${proto}://${location.host}/ws?role=agent`);
  } catch {
    loginInProgress = false;
    if (isReconnect) scheduleReconnect();
    else showLoginError('Could not start a connection. Check the URL and try again.');
    return;
  }
  ws = socket;

  clearTimeout(loginTimeoutHandle);
  loginTimeoutHandle = setTimeout(() => {
    if (loginInProgress) {
      if (!isReconnect) {
        showLoginError('No response from the server after 20s. If this app was asleep it can take up to a minute to wake up — try again.');
      }
      try { socket.close(); } catch { /* ignore */ }
    }
  }, LOGIN_TIMEOUT_MS);

  socket.addEventListener('open', () => {
    socket.send(JSON.stringify({ type: 'agent-login', password }));
  });

  socket.addEventListener('message', (evt) => {
    let msg;
    try { msg = JSON.parse(evt.data); } catch { return; }
    handleServerMessage(msg);
  });

  socket.addEventListener('error', () => {
    if (loginInProgress && !isReconnect) showLoginError('Connection error. Please try again.');
  });

  socket.addEventListener('close', () => {
    if (loginInProgress) {
      if (isReconnect) {
        loginInProgress = false;
        scheduleReconnect();
      } else {
        showLoginError('Connection closed before signing in. Please try again.');
      }
    } else if (screens['screen-dashboard'].classList.contains('active')) {
      // The connection dropped while signed in. The server's own
      // dead-connection detection (see server.js's keepalive interval) has
      // almost certainly already ended any call we were on by now, so bring
      // the local UI in line with that rather than leaving an active-call
      // screen up for a call that's already over on the server's side.
      if (currentCallId) endActiveCallUI();
      scheduleReconnect();
    }
  });
}


// ---- Call notifications (Web Push) -------------------------------------------
// Lets an agent get a notification on THIS device when a kiosk calls, even with
// the dashboard in the background. The browser subscription is made here; the
// server stores it for the signed-in agent (see push.js / sw.js).
const pushCard = document.getElementById('push-card');
let pushBusy = false;
const pushSupported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isStandalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;

function urlB64ToBytes(b64) {
  const pad = '='.repeat((4 - (b64.length % 4)) % 4);
  const raw = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

async function pushRegistration() {
  return navigator.serviceWorker.register('/sw.js');
}

function setPushCard(state, title, body, { on = false, test = false, off = false } = {}) {
  pushCard.classList.remove('hidden');
  pushCard.classList.toggle('on', state === 'on');
  pushCard.classList.toggle('blocked', state === 'blocked');
  document.getElementById('push-card-title').textContent = title;
  document.getElementById('push-card-body').textContent = body;
  document.getElementById('btn-push-on').classList.toggle('hidden', !on);
  document.getElementById('btn-push-test').classList.toggle('hidden', !test);
  document.getElementById('btn-push-off').classList.toggle('hidden', !off);
  document.getElementById('push-card-actions').classList.toggle('hidden', !(on || test || off));
}

async function refreshPushCard() {
  if (!pushSupported) {
    if (isIOS && !isStandalone) {
      setPushCard('ios', 'Call notifications on iPhone / iPad', 'Add this page to the Home Screen first (Share, then Add to Home Screen), open it from that icon, then turn notifications on.');
    } else {
      pushCard.classList.add('hidden');
    }
    return;
  }
  if (Notification.permission === 'denied') {
    setPushCard('blocked', 'Notifications are blocked in this browser', 'Click the padlock next to the address, set Notifications to Allow, then reload this page.');
    return;
  }
  let sub = null;
  try { const reg = await pushRegistration(); sub = await reg.pushManager.getSubscription(); } catch { /* ignore */ }
  if (sub && Notification.permission === 'granted') {
    setPushCard('on', 'Call notifications are on for this device', 'You will be notified when a kiosk calls and you are not already on a call.', { test: true, off: true });
  } else {
    setPushCard('off', 'Call notifications are off', 'Get a notification on this device when a kiosk starts a call, even if this page is in the background.', { on: true });
  }
}

/** After sign-in: if this device already has a subscription, attach it to this agent. */
async function pushSyncOnLogin() {
  if (!pushSupported) { refreshPushCard(); return; }
  try {
    if (Notification.permission === 'granted') {
      const reg = await pushRegistration();
      const sub = await reg.pushManager.getSubscription();
      if (sub) wsSend({ type: 'push-subscribe', subscription: sub.toJSON() });
    }
  } catch { /* ignore */ }
  refreshPushCard();
}

async function enablePush() {
  if (pushBusy) return;
  pushBusy = true;
  try {
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') { await refreshPushCard(); return; }
    const reg = await pushRegistration();
    await navigator.serviceWorker.ready;
    const keyRes = await fetch('/api/push-key', { cache: 'no-store' });
    const { publicKey } = await keyRes.json();
    let sub = await reg.pushManager.getSubscription();
    if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlB64ToBytes(publicKey) });
    wsSend({ type: 'push-subscribe', subscription: sub.toJSON() });
  } catch (err) {
    console.error('[push] could not turn on:', err);
    setPushCard('off', 'Could not turn on notifications', 'This browser would not set them up (' + (err && err.message ? err.message : 'unknown error') + '). Try again, or use a different browser.', { on: true });
    pushBusy = false;
    return;
  }
  pushBusy = false;
  refreshPushCard();
}

async function disablePush() {
  try {
    const reg = await pushRegistration();
    const sub = await reg.pushManager.getSubscription();
    if (sub) {
      wsSend({ type: 'push-unsubscribe', endpoint: sub.endpoint });
      await sub.unsubscribe();
    }
  } catch { /* ignore */ }
  refreshPushCard();
}

/** Called on sign-out: stop this device notifying until the next sign-in. */
async function pushDetachOnSignOut() {
  try {
    if (!pushSupported) return;
    const reg = await navigator.serviceWorker.getRegistration('/sw.js');
    const sub = reg && await reg.pushManager.getSubscription();
    if (sub) wsSend({ type: 'push-unsubscribe', endpoint: sub.endpoint });
  } catch { /* ignore */ }
}

document.getElementById('btn-push-on').addEventListener('click', enablePush);
document.getElementById('btn-push-off').addEventListener('click', disablePush);
document.getElementById('btn-push-test').addEventListener('click', () => wsSend({ type: 'push-test' }));
if (pushSupported) { try { pushRegistration().catch(() => {}); } catch { /* ignore */ } }

function wsSend(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
}

function handleServerMessage(msg) {
  switch (msg.type) {
    case 'agent-login-ok':
      myAgentId = msg.id || null;
      loginInProgress = false;
      clearTimeout(loginTimeoutHandle);
      setLoginBusy(false);
      reconnectAttempt = 0;
      setConnectionStatus('connected');
      sessionStorage.setItem(STORAGE_KEY, lastLoginPassword);
      document.getElementById('agent-name-label').textContent = msg.name;
      myName = msg.name;
      myAvatar = msg.avatar || null;
      renderAvatarButton();
      // The server starts every connection as online — re-assert a Busy
      // choice made before a refresh/reconnect.
      updateStatusButton();
      if (agentStatus === 'busy') wsSend({ type: 'set-status', status: 'busy' });
      showScreen('screen-dashboard');
      wsSend({ type: 'get-log' });
      wsSend({ type: 'get-chats' });
      refreshCallConfig(); // so the language list is ready before the first call, not just after answering one
      acquireWakeLock();
      pushSyncOnLogin();
      break;

    case 'agent-login-fail':
      sessionStorage.removeItem(STORAGE_KEY);
      if (reconnecting) {
        // The stored password stopped working while we were disconnected
        // (e.g. an admin reset it) — retrying it forever would never
        // succeed, so drop back to the login screen instead of silently
        // spinning on a password that's never going to work again.
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
        showScreen('screen-login');
      }
      showLoginError(msg.reason === 'too-many-attempts' ? 'Too many wrong passwords. Please wait 10 minutes and try again.' : 'Incorrect password. Try again.');
      break;

    case 'queue-update':
      renderQueue(msg.queue);
      break;

    case 'push-subscribed':
    case 'push-unsubscribed':
      refreshPushCard();
      break;

    case 'push-subscribe-failed':
      setPushCard('off', 'Could not turn on notifications', 'The server did not accept this device. Try again, or use a different browser.', { on: true });
      break;

    case 'push-test-sent':
      if (!msg.devices) setPushCard('off', 'No device is set up', 'Turn on call notifications first.', { on: true });
      break;

    case 'answer-failed':
      if (msg.reason === 'already-on-a-call') {
        alert("You're already on a call in another session (another tab, phone, or browser signed in as you) — end that one before answering here.");
      } else if (msg.reason === 'language-mismatch') {
        // Shouldn't normally happen — the queue this agent sees is already
        // filtered to calls they're tagged for — but the queue can shift
        // between render and click (e.g. someone else just answered it and
        // requeued it with a different language), so handle it gracefully.
        alert("That call needs a language you're not tagged for.");
      } else {
        alert('That call was already answered by another agent.');
      }
      updateRingingState(); // this tab didn't actually answer — resume ringing if guests are still waiting
      updateIncomingToast();
      break;

    case 'call-assigned':
      currentCallId = msg.callId;
      uploadTokens.set(msg.callId, msg.uploadToken);
      currentTopic = msg.topic;
      currentKioskId = msg.kioskId;
      currentLanguageLabel = msg.languageLabel || null;
      currentTransferredFrom = msg.transferredFrom || null;
      currentTransferNote = msg.transferNote || null;
      updateRingingState();
      updateIncomingToast();
      switchView('calls'); // a call answered from the toast on the Chats tab needs the Calls tab actually on screen to show it
      startAsAnswerer();
      break;

    case 'signal':
      handleSignal(msg.signalType, msg.data);
      break;

    case 'call-log':
      renderCallLog(msg.entries);
      break;

    case 'call-log-changed':
      // The shared "Recent calls" list changed because *some* call just
      // ended — not necessarily one this agent was on, so this can arrive
      // with no active call of our own in progress. Just re-fetch it.
      wsSend({ type: 'get-log' });
      break;

    case 'call-hold':
      handleHoldStarted(msg.maxHoldSeconds, msg.holdStartedAt);
      break;

    case 'hold-expiring-soon':
      handleHoldExpiringSoon(msg.secondsLeft);
      break;

    case 'call-resumed':
      handleHoldResumed(msg.reason);
      break;

    case 'call-ended':
      // Always clean up and refresh the log here — this message only ever
      // arrives for a call this agent was on. (Previously this was gated on
      // currentCallId still being set, which broke the log refresh
      // specifically when the agent clicked "End Call" themselves: that
      // button already clears currentCallId locally for instant UI
      // feedback, so by the time this echo arrived the check always failed.)
      endActiveCallUI();
      wsSend({ type: 'get-log' });
      break;

    case 'call-transferred':
      // Ack of this agent's own Transfer action (see the transfer-form
      // submit handler below, which sent transfer-call and is now waiting
      // to hear back before tearing down the UI — see that handler's
      // comment for why this doesn't happen optimistically like End Call).
      endActiveCallUI();
      wsSend({ type: 'get-log' });
      break;

    case 'kchat-list':
      kioskChats = new Map(msg.chats.map((c) => [c.id, c]));
      kchatRefresh();
      break;

    case 'kchat-history':
      kchatHistoryList = msg.sessions || [];
      kchatRefresh();
      break;

    case 'kchat-history-add':
      kchatHistoryList.push(msg.session);
      kchatRefresh();
      break;

    case 'kchat-new':
      kioskChats.set(msg.chat.id, msg.chat);
      kchatRefresh();
      if (!ringMuted) { try { playRingPulse(); } catch { /* audio not unlocked yet */ } }
      break;

    case 'kchat-update':
      kioskChats.set(msg.chat.id, msg.chat);
      kchatRefresh();
      break;

    case 'kchat-taken':
      // Mine stays (and opens); somebody else's disappears for me, alert included.
      if (msg.chat.agentId === myAgentId) {
        kioskChats.set(msg.chat.id, msg.chat);
        selectedKioskChatId = msg.chat.id;
        selectedKioskId = msg.chat.kioskId;
        selectedChatId = null;
        switchView('chats');
      } else {
        // Someone else has it: the alert goes away, and I never receive its content.
        kioskChats.set(msg.chat.id, msg.chat);
      }
      kchatRefresh();
      break;

    case 'kchat-closed':
      kioskChats.delete(msg.chatId);
      kchatToastDismissed.delete(msg.chatId);
      if (selectedKioskChatId === msg.chatId) {
        selectedKioskChatId = null; // thread stays open, now showing history
        kchatClearAttachment();
      }
      kchatRefresh();
      break;

    case 'kchat-image-rejected': {
      const errEl = document.getElementById('thread-send-error');
      errEl.textContent = msg.reason;
      errEl.classList.remove('hidden');
      break;
    }

    case 'kchat-take-failed':
      kioskChats.delete(msg.chatId);
      kchatRefresh();
      alert(msg.reason === 'taken' ? `${msg.by || 'Another agent'} already took this chat.` : 'This chat is no longer available.');
      break;

    case 'chat-list':
      chatConversations = new Map(msg.conversations.map((c) => [c.id, c]));
      renderChatsList();
      if (selectedChatId && chatConversations.has(selectedChatId)) renderThread(chatConversations.get(selectedChatId));
      break;

    case 'chat-update': {
      const prev = chatConversations.get(msg.conversation.id);
      const lastMsg = msg.conversation.messages[msg.conversation.messages.length - 1];
      const isNewInbound = lastMsg && lastMsg.direction === 'in' &&
        (!prev || msg.conversation.messages.length > prev.messages.length);
      chatConversations.set(msg.conversation.id, msg.conversation);
      renderChatsList();
      if (selectedChatId === msg.conversation.id) renderThread(msg.conversation);
      if (isNewInbound) beep();
      break;
    }

    case 'chat-send-failed': {
      const errEl = document.getElementById('thread-send-error');
      errEl.textContent = 'Could not send: ' + msg.error;
      errEl.classList.remove('hidden');
      break;
    }

    case 'avatar-saved':
      myAvatar = msg.avatar;
      renderAvatarButton();
      VFDAvatarEditor.saved();
      break;

    case 'avatar-save-failed':
      VFDAvatarEditor.failed();
      break;

    case 'change-password-ok': {
      const okEl = document.getElementById('change-password-success');
      okEl.textContent = (msg.persistenceConfigured && msg.persisted === false)
        ? 'Password updated, but could not reach persistent storage — this change may be lost if the server restarts.'
        : 'Password updated.';
      okEl.classList.remove('hidden');
      if (pendingChangePasswordNew) {
        lastLoginPassword = pendingChangePasswordNew;
        sessionStorage.setItem(STORAGE_KEY, pendingChangePasswordNew);
        pendingChangePasswordNew = null;
      }
      setTimeout(() => document.getElementById('change-password-modal').classList.add('hidden'), 1200);
      break;
    }

    case 'change-password-fail': {
      const errEl = document.getElementById('change-password-error');
      const messages = {
        'incorrect-current-password': 'Current password is incorrect.',
        'too-short': 'New password must be at least 8 characters.',
        'in-use': 'That password is already in use by another agent.',
      };
      errEl.textContent = messages[msg.reason] || 'Could not update password.';
      errEl.classList.remove('hidden');
      break;
    }
  }
}

function chatDisplayName(convo) {
  if (convo.contactName) return convo.contactName;
  if (convo.platform === 'whatsapp') return convo.contactId;
  return `Messenger guest •${convo.contactId.slice(-4)}`;
}

function renderChatsList() {
  const list = document.getElementById('chats-list');
  const conversations = [...chatConversations.values()].sort((a, b) => b.lastMessageAt - a.lastMessageAt);

  const waitingKiosk = [...kioskChats.values()].filter((c) => c.status === 'waiting').length;
  const unreadCount = conversations.filter((c) => c.unread).length + waitingKiosk;
  const badge = document.getElementById('chat-unread-badge');
  if (unreadCount > 0) {
    badge.textContent = unreadCount;
    badge.classList.remove('hidden');
  } else {
    badge.classList.add('hidden');
  }

  list.innerHTML = '';
  renderKioskChatItems(list);
  if (!conversations.length) {
    if (!list.children.length) list.innerHTML = '<p class="empty-note">No conversations yet. Guest chats from the kiosk and messages to WhatsApp or Facebook will show up here.</p>';
    return;
  }
  conversations.forEach((c) => {
    const last = c.messages[c.messages.length - 1];
    const div = document.createElement('div');
    div.className = 'chat-item' + (c.unread ? ' unread' : '') + (c.id === selectedChatId ? ' selected' : '');
    const icon = c.platform === 'whatsapp' ? '🟢' : '🔵';
    div.innerHTML = `
      <div class="ci-top">
        <span class="ci-name"><span class="ci-platform">${icon}</span>${escapeHtml(chatDisplayName(c))}${c.unread ? '<span class="unread-dot"></span>' : ''}</span>
        <span class="ci-time">${last ? new Date(last.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : ''}</span>
      </div>
      <div class="ci-preview">${last ? escapeHtml(last.text) : ''}</div>
    `;
    div.addEventListener('click', () => selectChat(c.id));
    list.appendChild(div);
  });
}

function selectChat(id) {
  selectedChatId = id;
  selectedKioskChatId = null;
  selectedKioskId = null;
  document.getElementById('btn-kchat-close').classList.add('hidden');
  document.getElementById('btn-kchat-attach').classList.add('hidden');
  document.getElementById('thread-reply-form').classList.remove('hidden');
  kchatClearAttachment();
  const convo = chatConversations.get(id);
  if (!convo) return;
  renderChatsList();
  renderThread(convo);
  if (convo.unread) wsSend({ type: 'chat-mark-read', conversationId: id });
}

function renderThread(convo) {
  document.getElementById('no-thread-placeholder').classList.add('hidden');
  document.getElementById('active-thread').classList.remove('hidden');
  document.getElementById('thread-send-error').classList.add('hidden');
  document.getElementById('thread-platform-icon').textContent = convo.platform === 'whatsapp' ? '🟢' : '🔵';
  const platformLabel = convo.platform === 'whatsapp' ? 'WhatsApp' : 'Messenger';
  document.getElementById('thread-contact-label').textContent = `${chatDisplayName(convo)} (${platformLabel})`;

  const box = document.getElementById('thread-messages');
  box.innerHTML = '';
  convo.messages.forEach((m) => {
    const div = document.createElement('div');
    div.className = 'msg-bubble ' + m.direction;
    const time = new Date(m.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const agentTag = m.direction === 'out' && m.agentName ? `<span class="msg-agent">${escapeHtml(m.agentName)}</span>` : '';
    div.innerHTML = `${agentTag}${escapeHtml(m.text)}<span class="msg-time">${time}</span>`;
    box.appendChild(div);
  });
  box.scrollTop = box.scrollHeight;
}

function renderQueue(queue) {
  document.getElementById('queue-count').textContent = queue.length;
  const list = document.getElementById('queue-list');

  lastQueueLength = queue.length;
  lastQueueSnapshot = queue;
  updateRingingState();
  updateIncomingToast();

  if (queue.length === 0) {
    list.innerHTML = '<p class="empty-note">No guests waiting.</p>';
    return;
  }

  list.innerHTML = '';
  queue.forEach((item) => {
    const div = document.createElement('div');
    div.className = 'queue-item';
    const transferNoteHtml = item.transferNote
      ? `<div class="qi-transfer-note">↪ from ${escapeHtml(item.transferredFrom || 'another agent')}: “${escapeHtml(item.transferNote)}”</div>`
      : (item.transferredFrom ? `<div class="qi-transfer-note">↪ transferred from ${escapeHtml(item.transferredFrom)}</div>` : '');
    div.innerHTML = `
      <div class="qi-top"><strong>${escapeHtml(item.topic)}</strong><span class="qi-lang">${escapeHtml(item.languageLabel || '')}</span><span class="qi-kiosk">${escapeHtml(item.kioskId || '')}</span></div>
      ${transferNoteHtml}
      <div class="qi-wait" data-queued-at="${item.queuedAt}">waiting…</div>
      <button data-call-id="${item.callId}">Answer</button>
    `;
    div.querySelector('button').addEventListener('click', () => {
      if (currentCallId) {
        alert('End your current call before answering another.');
        return;
      }
      stopRinging(); // instant feedback — the call-assigned/queue-update round trip is a moment away
      wsSend({ type: 'answer-call', callId: item.callId });
    });
    list.appendChild(div);
  });
}

setInterval(() => {
  document.querySelectorAll('.qi-wait').forEach((el) => {
    const started = Number(el.dataset.queuedAt);
    const s = Math.floor((Date.now() - started) / 1000);
    el.textContent = `waiting ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  });
  updateIncomingToastWait();
}, 1000);

function formatBytes(n) {
  if (!n) return '';
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function renderCallLog(entries) {
  const box = document.getElementById('call-log');
  if (!entries.length) {
    box.innerHTML = '<p class="empty-note">No calls yet.</p>';
    return;
  }
  box.innerHTML = '';
  entries.forEach((e) => {
    const dur = Math.round((e.endedAt - e.answeredAt) / 1000);
    const div = document.createElement('div');
    div.className = 'call-log-entry';
    const time = new Date(e.answeredAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const kioskPart = e.kioskId ? ` · ${escapeHtml(e.kioskId)}` : '';
    const holdPart = e.holdSeconds ? ` · on hold ${formatMMSS(e.holdSeconds)}` : '';
    const recordingPart = e.recording
      ? (e.recording.missing
          ? `<div class="log-recording log-recording-missing">Recording no longer available</div>`
          : `<div class="log-recording"><a href="${escapeHtml(e.recording.url)}" target="_blank" rel="noopener">▶ Play recording</a><span class="rec-size">${formatBytes(e.recording.bytes)}</span></div>`)
      : '';
    div.innerHTML = `<strong>${escapeHtml(e.topic)}</strong>${kioskPart} · ${e.agentName || '—'}<br>${time} · ${Math.floor(dur/60)}:${String(dur%60).padStart(2,'0')}${holdPart}${recordingPart}`;
    box.appendChild(div);
  });
}

function formatMMSS(totalSeconds) {
  const s = Math.max(0, Math.round(totalSeconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** Fetches the admin-configured max hold duration and the supported-language list (no auth needed — see server.js). Best-effort: keeps the last known values on failure. */
async function refreshCallConfig() {
  try {
    const res = await fetch('/api/call-config');
    const data = await res.json();
    if (Number.isFinite(data.maxHoldSeconds)) configuredMaxHoldSeconds = data.maxHoldSeconds;
    if (RECORDING_PRESETS[data.recordingQuality]) configuredRecordingQuality = data.recordingQuality;
    if (Array.isArray(data.languages) && data.languages.length) availableLanguages = data.languages;
  } catch { /* keep the previous values */ }
  const holdBtn = document.getElementById('btn-toggle-hold');
  if (holdBtn && !onHold) holdBtn.title = `Put call on hold (auto-resumes after ${formatMMSS(configuredMaxHoldSeconds)})`;
}

function resetHoldUI() {
  onHold = false;
  holdDeadline = null;
  clearInterval(holdCountdownHandle);
  holdCountdownHandle = null;
  document.getElementById('hold-overlay').classList.add('hidden');
  document.getElementById('hold-overlay').classList.remove('expiring');
  document.getElementById('hold-badge').classList.add('hidden');
  const holdBtn = document.getElementById('btn-toggle-hold');
  holdBtn.textContent = '⏸ Hold';
  holdBtn.classList.remove('hold-active');
  holdBtn.disabled = false;
  holdBtn.title = `Put call on hold (auto-resumes after ${formatMMSS(configuredMaxHoldSeconds)})`;
  document.getElementById('btn-toggle-mic').disabled = false;
  document.getElementById('btn-toggle-cam').disabled = !agentHasCamera;
}

function tickHoldCountdown() {
  const el = document.getElementById('hold-countdown');
  const remainingMs = holdDeadline - Date.now();
  el.textContent = remainingMs <= 0 ? 'Resuming…' : `Resumes automatically in ${formatMMSS(remainingMs / 1000)}`;
}

/** The call-hold message the server sends back once beginHold() runs — this is what actually flips the UI into "on hold", not the button click itself, so the countdown is always based on the server's authoritative start time. */
function handleHoldStarted(maxHoldSeconds, holdStartedAt) {
  onHold = true;
  holdDeadline = holdStartedAt + maxHoldSeconds * 1000;

  document.getElementById('hold-overlay').classList.remove('hidden');
  document.getElementById('hold-overlay').classList.remove('expiring');
  document.getElementById('hold-badge').classList.remove('hidden');
  const holdBtn = document.getElementById('btn-toggle-hold');
  holdBtn.textContent = '▶ Resume';
  holdBtn.classList.add('hold-active');
  holdBtn.disabled = false;
  holdBtn.title = 'Resume the call';
  document.getElementById('btn-toggle-mic').disabled = true;
  document.getElementById('btn-toggle-cam').disabled = true;

  // No SDP renegotiation — disabling the local tracks is what actually makes
  // this a "hold" for the guest (they get silence / a frozen frame from us),
  // while the on-screen overlay (both sides) makes it obvious why.
  if (localStream) {
    localStream.getAudioTracks().forEach((t) => (t.enabled = false));
    localStream.getVideoTracks().forEach((t) => (t.enabled = false));
  }

  clearInterval(holdCountdownHandle);
  tickHoldCountdown();
  holdCountdownHandle = setInterval(tickHoldCountdown, 1000);
}

function holdExpiringChime() {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const now = ctx.currentTime;
    [720, 600, 480].forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = freq;
      const t = now + i * 0.18;
      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.linearRampToValueAtTime(0.15, t + 0.02);
      gain.gain.linearRampToValueAtTime(0.0001, t + 0.16);
      osc.connect(gain).connect(ctx.destination);
      osc.start(t);
      osc.stop(t + 0.18);
    });
    setTimeout(() => { try { ctx.close(); } catch { /* ignore */ } }, 800);
  } catch { /* ignore */ }
}

function handleHoldExpiringSoon(secondsLeft) {
  if (!onHold) return;
  document.getElementById('hold-overlay').classList.add('expiring');
  holdExpiringChime();
}

function handleHoldResumed(reason) {
  resetHoldUI();
  if (localStream) {
    localStream.getAudioTracks().forEach((t) => (t.enabled = micOn));
    localStream.getVideoTracks().forEach((t) => (t.enabled = camOn));
  }
}

async function startAsAnswerer() {
  document.getElementById('call-topic-label').textContent = currentKioskId ? `${currentTopic} · ${currentKioskId}` : currentTopic;
  const langBadge = document.getElementById('call-language-badge');
  if (currentLanguageLabel) {
    langBadge.textContent = currentLanguageLabel;
    langBadge.classList.remove('hidden');
  } else {
    langBadge.classList.add('hidden');
  }
  const transferBanner = document.getElementById('transfer-context');
  if (currentTransferredFrom) {
    transferBanner.textContent = currentTransferNote
      ? `Transferred from ${currentTransferredFrom}: “${currentTransferNote}”`
      : `Transferred from ${currentTransferredFrom}`;
    transferBanner.classList.remove('hidden');
  } else {
    transferBanner.classList.add('hidden');
  }
  document.getElementById('no-call-placeholder').classList.add('hidden');
  document.getElementById('active-call').classList.remove('hidden');
  document.getElementById('call-notes').value = '';
  resetHoldUI();
  refreshCallConfig();

  try {
    agentHasCamera = true;
    try {
      localStream = await navigator.mediaDevices.getUserMedia({ video: true, audio: CALL_AUDIO_CONSTRAINTS });
    } catch (camErr) {
      // No camera (or it's blocked) — take the call audio-only; the guest's
      // kiosk shows this agent's avatar instead of video. A missing
      // microphone is still fatal, so the outer catch handles that.
      localStream = await navigator.mediaDevices.getUserMedia({ audio: CALL_AUDIO_CONSTRAINTS });
      agentHasCamera = false;
      camOn = false;
    }
    document.getElementById('local-video').srcObject = localStream;
  } catch (err) {
    alert('Microphone access is required to take calls.');
    wsSend({ type: 'end-call', callId: currentCallId });
    endActiveCallUI();
    return;
  }
  const camBtn = document.getElementById('btn-toggle-cam');
  camBtn.disabled = !agentHasCamera;
  camBtn.classList.toggle('off', !camOn);
  camBtn.title = agentHasCamera ? 'Camera on/off' : 'No camera found — guests see your avatar';
  sendCameraState();

  const iceServers = await getIceServers();
  pc = new RTCPeerConnection({ iceServers });
  localStream.getTracks().forEach((track) => pc.addTrack(track, localStream));

  pc.ontrack = (evt) => {
    remoteStream = evt.streams[0];
    document.getElementById('remote-video').srcObject = remoteStream;
    applyAudioOutput(selectedAudioOutputId); // pin the call's audio to the same device as the ring tone — see applyAudioOutput() above
  };
  pc.onicecandidate = (evt) => {
    if (evt.candidate) {
      wsSend({ type: 'signal', callId: currentCallId, signalType: 'ice', data: evt.candidate });
    }
  };
  pc.onconnectionstatechange = () => {
    if (!pc) return;
    if (pc.connectionState === 'connected') {
      clearTimeout(connectTimeoutHandle);
      startRecording(currentCallId);
    } else if (pc.connectionState === 'failed') {
      clearTimeout(connectTimeoutHandle);
      failConnection();
    }
  };
  clearTimeout(connectTimeoutHandle);
  connectTimeoutHandle = setTimeout(() => {
    if (pc && pc.connectionState !== 'connected') failConnection();
  }, CONNECT_TIMEOUT_MS);

  // pc and its handlers are ready now — process anything (the offer, and
  // any ICE candidates behind it) that arrived while we were still
  // awaiting getUserMedia()/getIceServers() above.
  await flushPendingSignals();

  callStartedAt = Date.now();
  callTimerHandle = setInterval(() => {
    const s = Math.floor((Date.now() - callStartedAt) / 1000);
    document.getElementById('call-timer-label').textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  }, 1000);
}

// ---- Call recording -----------------------------------------------------
// The server never sees a call's live audio/video (it's peer-to-peer, or
// TURN-relayed without touching the server — see turn.js), so recording
// happens here, client-side: draw the remote + local video onto a canvas
// (remote full-frame, local as a small picture-in-picture, matching what's
// on screen), mix both audio tracks through a Web Audio destination, and
// feed the combined stream into MediaRecorder. Chunks are uploaded to the
// server every couple of seconds as the call happens, so a crashed tab
// loses at most a couple of seconds rather than the whole recording.
//
// These four constants are the whole size/quality trade-off. Left at their
// defaults, the video+audio bitrate is capped at ~382 kbps combined, which
// works out to a ceiling of ~2.8 MB/minute — a real talking-head call (not
// much motion) typically lands somewhat under that, closer to 1.5-2.5
// MB/minute. Turn any of these down for smaller files, up for a sharper
// picture:
//   - RECORDING_WIDTH/HEIGHT: the canvas being recorded (not the on-screen
//     video, which stays full quality for the live call itself).
//   - RECORDING_FPS: frames captured per second. Talking heads don't need
//     much — 15 still looks smooth for this kind of call.
//   - RECORDING_VIDEO/AUDIO_BITRATE: hard caps passed to MediaRecorder. This
//     is the single biggest lever — without it, the browser picks its own
//     (often much higher) bitrate and file size is a lot less predictable.
// Quality presets, chosen by the admin (Configuration → Recordings) to control
// file size: 'high' is the original setting; 'audio' skips the video entirely.
// Approximate size per minute: high ~2.9 MB, standard ~1.8 MB, low ~1.2 MB, audio ~0.25 MB.
const RECORDING_PRESETS = {
  high:     { width: 640, height: 360, fps: 15, videoBps: 350_000, audioBps: 32_000, video: true },
  standard: { width: 640, height: 360, fps: 15, videoBps: 220_000, audioBps: 24_000, video: true },
  low:      { width: 480, height: 270, fps: 10, videoBps: 140_000, audioBps: 20_000, video: true },
  audio:    { width: 0,   height: 0,   fps: 0,  videoBps: 0,       audioBps: 32_000, video: false },
};
let configuredRecordingQuality = 'standard'; // refreshed from the server, see refreshCallConfig()

/** Draws `videoEl` into the (x, y, w, h) box, letterboxed to preserve its aspect ratio. */
function drawContain(ctx, videoEl, x, y, w, h) {
  const vw = videoEl.videoWidth;
  const vh = videoEl.videoHeight;
  if (!vw || !vh) return;
  const scale = Math.min(w / vw, h / vh);
  const dw = vw * scale;
  const dh = vh * scale;
  ctx.drawImage(videoEl, x + (w - dw) / 2, y + (h - dh) / 2, dw, dh);
}

function startRecording(callId) {
  if (recording) return; // already recording this call
  if (typeof MediaRecorder === 'undefined') {
    console.warn('MediaRecorder is not supported in this browser — call will not be recorded.');
    return;
  }

  try {
    const remoteVideoEl = document.getElementById('remote-video');
    const localVideoEl = document.getElementById('local-video');
    const preset = RECORDING_PRESETS[configuredRecordingQuality] || RECORDING_PRESETS.standard;
    const canvas = document.createElement('canvas');
    canvas.width = preset.width || 2;
    canvas.height = preset.height || 2;
    const ctx = canvas.getContext('2d');

    const rec = { callId, token: uploadTokens.get(callId), rafId: null, uploadChain: Promise.resolve(), seq: 0, mediaRecorder: null, audioCtx: null };
    recording = rec;

    const draw = () => {
      ctx.fillStyle = '#111318';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      drawContain(ctx, remoteVideoEl, 0, 0, canvas.width, canvas.height);
      const pipW = Math.round(canvas.width * 0.24);
      const pipH = Math.round(pipW * 0.75);
      drawContain(ctx, localVideoEl, canvas.width - pipW - 16, canvas.height - pipH - 16, pipW, pipH);
      rec.rafId = requestAnimationFrame(draw);
    };
    if (preset.video) draw();

    const canvasStream = preset.video ? canvas.captureStream(preset.fps) : null;

    const audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    rec.audioCtx = audioCtx;
    const dest = audioCtx.createMediaStreamDestination();
    if (localStream && localStream.getAudioTracks().length) {
      audioCtx.createMediaStreamSource(new MediaStream(localStream.getAudioTracks())).connect(dest);
    }
    if (remoteStream && remoteStream.getAudioTracks().length) {
      audioCtx.createMediaStreamSource(new MediaStream(remoteStream.getAudioTracks())).connect(dest);
    }

    const mixedStream = new MediaStream([...(canvasStream ? canvasStream.getVideoTracks() : []), ...dest.stream.getAudioTracks()]);
    // VP9 first: noticeably smaller than VP8 at the same visual quality, and
    // every browser that supports MediaRecorder well enough for this feature
    // (Chrome/Edge/Firefox) also decodes VP9 fine. VP8 stays as a fallback
    // for the rare browser that supports recording but not VP9.
    const mimeType = (preset.video
      ? ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm']
      : ['audio/webm;codecs=opus', 'audio/webm'])
      .find((t) => MediaRecorder.isTypeSupported(t));
    const mediaRecorder = new MediaRecorder(mixedStream, {
      ...(mimeType ? { mimeType } : {}),
      ...(preset.video ? { videoBitsPerSecond: preset.videoBps } : {}),
      audioBitsPerSecond: preset.audioBps,
    });
    rec.mediaRecorder = mediaRecorder;
    rec.mimeType = mediaRecorder.mimeType || mimeType || (preset.video ? 'video/webm' : 'audio/webm');

    mediaRecorder.ondataavailable = (evt) => {
      if (!evt.data || evt.data.size === 0) return;
      const mySeq = rec.seq++;
      const blob = evt.data;
      rec.uploadChain = rec.uploadChain
        .then(() => uploadRecordingChunk(rec.callId, mySeq, blob, rec.mimeType, rec.token))
        .catch((e) => console.warn('Recording chunk upload failed:', e));
    };
    mediaRecorder.start(2000); // 2s chunks — bounds memory and limits data lost to a crash mid-call

    document.getElementById('recording-indicator')?.classList.remove('hidden');
  } catch (err) {
    console.warn('Could not start call recording (continuing without one):', err);
    if (recording && recording.callId === callId) {
      if (recording.rafId) cancelAnimationFrame(recording.rafId);
      recording = null;
    }
  }
}

async function uploadRecordingChunk(callId, seq, blob, mimeType, token) {
  const res = await fetch(`/api/recordings/chunk?callId=${encodeURIComponent(callId)}&seq=${seq}`, {
    method: 'POST',
    headers: { 'Content-Type': mimeType || 'video/webm', 'X-Upload-Token': token || '' },
    body: blob,
  });
  if (!res.ok && !recordingUploadWarned.has(callId)) {
    recordingUploadWarned.add(callId);
    const note = document.createElement('div');
    note.setAttribute('role', 'alert');
    note.textContent = 'This call is not being recorded: the server refused the upload. Reload this page before the next call. (click to close)';
    note.style.cssText = 'position:fixed;top:16px;left:50%;transform:translateX(-50%);z-index:9999;max-width:90%;padding:12px 18px;border-radius:8px;background:#b91c1c;color:#fff;cursor:pointer;';
    note.onclick = () => note.remove();
    document.body.appendChild(note);
  }
}
const recordingUploadWarned = new Set();

/** Stops the active recording (if any) and uploads/finalizes it — fire-and-forget, called from endActiveCallUI(). */
function stopRecording() {
  if (!recording) return;
  const rec = recording;
  recording = null;
  document.getElementById('recording-indicator')?.classList.add('hidden');
  if (rec.rafId) cancelAnimationFrame(rec.rafId);

  (async () => {
    if (rec.mediaRecorder && rec.mediaRecorder.state !== 'inactive') {
      await new Promise((resolve) => {
        rec.mediaRecorder.addEventListener('stop', resolve, { once: true });
        try { rec.mediaRecorder.stop(); } catch { resolve(); }
      });
    }
    try { await rec.uploadChain; } catch { /* best-effort — a dropped chunk just means a shorter recording */ }
    try { rec.audioCtx.close(); } catch { /* ignore */ }
    try {
      await fetch('/api/recordings/finish', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Upload-Token': rec.token || '' },
        body: JSON.stringify({ callId: rec.callId }),
      });
      // The recording usually finishes uploading a moment after the call
      // log entry itself was created, so refresh the log now that it's
      // actually available to show a playback link for it.
      wsSend({ type: 'get-log' });
    } catch (err) {
      console.warn('Could not finalize the call recording upload:', err);
    }
  })();
}

// See kiosk.js's handleSignal for why this buffer exists: the 'signal' WS
// message handler above does not wait for each async handleSignal() call
// to finish before dispatching the next message, so an ICE candidate can
// arrive while setRemoteDescription() for the offer is still pending.
// addIceCandidate() then throws (no remote description yet) and that was
// being silently swallowed — dropping candidates the connection needed,
// which made calls fail to connect and get killed by the connect timeout
// a few seconds after the agent answered. Buffering until the remote
// description is set, then flushing, is the standard fix.
let pendingIceCandidates = [];

// This is the bigger, related race: the guest sends its offer the moment
// it gets 'call-accepted', but startAsAnswerer() above still has to await
// getUserMedia() (camera/mic prompt) and getIceServers() (a network fetch)
// before `pc` exists here. If the offer — and the ICE candidates right
// behind it — arrive before that finishes, `if (!pc) return;` used to
// silently drop the offer entirely, so no answer was ever sent back.
// That's what "rings, then dies a few seconds later" actually was: not a
// slow network, but the answer never being sent. Queue any signal that
// arrives before `pc` exists, and flush it in order once startAsAnswerer()
// finishes setting up the peer connection.
let pendingSignals = [];

async function flushPendingSignals() {
  const queued = pendingSignals;
  pendingSignals = [];
  for (const { signalType, data } of queued) {
    await handleSignal(signalType, data);
  }
}

async function handleSignal(signalType, data) {
  if (!pc) {
    pendingSignals.push({ signalType, data });
    return;
  }
  if (signalType === 'offer') {
    await pc.setRemoteDescription(new RTCSessionDescription(data));
    const queued = pendingIceCandidates;
    pendingIceCandidates = [];
    for (const candidate of queued) {
      try { await pc.addIceCandidate(candidate); } catch (e) { console.warn('ICE add failed', e); }
    }
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    wsSend({ type: 'signal', callId: currentCallId, signalType: 'answer', data: answer });
  } else if (signalType === 'ice') {
    if (pc.remoteDescription) {
      try { await pc.addIceCandidate(data); } catch (e) { console.warn('ICE add failed', e); }
    } else {
      pendingIceCandidates.push(data);
    }
  }
}

function endActiveCallUI() {
  stopRecording(); // captures what it needs before pc/localStream are torn down below
  resetHoldUI();
  clearTimeout(connectTimeoutHandle);
  pendingIceCandidates = [];
  pendingSignals = [];
  if (pc) { pc.close(); pc = null; }
  if (localStream) { localStream.getTracks().forEach((t) => t.stop()); localStream = null; }
  remoteStream = null;
  clearInterval(callTimerHandle);
  callTimerHandle = null;
  currentCallId = null;
  currentTopic = null;
  currentKioskId = null;
  currentLanguageLabel = null;
  currentTransferredFrom = null;
  currentTransferNote = null;
  micOn = true; camOn = true;
  document.getElementById('active-call').classList.add('hidden');
  document.getElementById('no-call-placeholder').classList.remove('hidden');
  updateRingingState(); // resume ringing if another guest is still waiting
  updateIncomingToast();
}

function failConnection() {
  if (currentCallId) wsSend({ type: 'end-call', callId: currentCallId });
  endActiveCallUI();
  alert('Could not establish a stable video connection with the guest. This usually means the network is blocking a direct connection between devices — a TURN server needs to be configured (see README).');
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ---- UI wiring ----
document.getElementById('login-form').addEventListener('submit', (e) => {
  e.preventDefault();
  document.getElementById('login-error').classList.add('hidden');
  const password = document.getElementById('login-password').value.trim();
  if (!password) return;
  connectWS(password);
});

document.getElementById('btn-end-call').addEventListener('click', () => {
  if (currentCallId) wsSend({ type: 'end-call', callId: currentCallId });
  endActiveCallUI();
});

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
  sendCameraState();
});

/** Tells the server (and through it the guest's kiosk) whether the guest can currently see this agent's video. */
function sendCameraState() {
  if (currentCallId) wsSend({ type: 'camera-state', callId: currentCallId, on: !!(camOn && agentHasCamera) });
}

// ---- Avatar (shown on the kiosk when the camera is off) ----

function renderAvatarButton() {
  const btn = document.getElementById('btn-open-avatar');
  if (btn && window.VFDAvatar) btn.innerHTML = VFDAvatar.html(myAvatar, { size: 28, animate: false, name: myName });
}

document.getElementById('btn-open-avatar').addEventListener('click', () => {
  VFDAvatarEditor.open({
    spec: myAvatar,
    name: myName,
    onSave: (spec) => wsSend({ type: 'set-avatar', avatar: spec }),
  });
});

document.getElementById('btn-toggle-hold').addEventListener('click', (e) => {
  if (!currentCallId) return;
  e.currentTarget.disabled = true; // re-enabled once the server's call-hold/call-resumed echo arrives
  if (onHold) {
    wsSend({ type: 'resume-call', callId: currentCallId });
  } else {
    wsSend({ type: 'hold-call', callId: currentCallId });
  }
});

// ---- Transfer call ----

document.getElementById('btn-open-transfer').addEventListener('click', () => {
  if (!currentCallId) return;
  const select = document.getElementById('transfer-language');
  select.innerHTML = availableLanguages.map((l) => `<option value="${escapeHtml(l.code)}">${escapeHtml(l.label)}</option>`).join('');
  // Default to whatever language this call is currently tagged with, if it's
  // in the list — the common case is transferring for a REASON OTHER than
  // language (e.g. the guest needs a manager), where the language shouldn't
  // change at all.
  const currentCode = availableLanguages.find((l) => l.label === currentLanguageLabel);
  if (currentCode) select.value = currentCode.code;
  document.getElementById('transfer-note').value = '';
  document.getElementById('transfer-error').classList.add('hidden');
  document.getElementById('transfer-modal').classList.remove('hidden');
});

document.getElementById('btn-cancel-transfer').addEventListener('click', () => {
  document.getElementById('transfer-modal').classList.add('hidden');
});

document.getElementById('transfer-form').addEventListener('submit', (e) => {
  e.preventDefault();
  if (!currentCallId) return;
  const language = document.getElementById('transfer-language').value;
  const note = document.getElementById('transfer-note').value.trim();
  // Optimistic UI (like End Call) would leave this agent's screen showing
  // "no active call" even if the transfer somehow didn't go through server
  // side — instead this waits for the server's 'call-transferred' ack (see
  // handleServerMessage) to actually tear the UI down, so a failure just
  // leaves the call as-is rather than silently losing it from this agent's
  // screen while it's still theirs.
  wsSend({ type: 'transfer-call', callId: currentCallId, language, note });
  document.getElementById('transfer-modal').classList.add('hidden');
});

function updateRingToggleButton() {
  const btn = document.getElementById('btn-toggle-ring');
  if (!btn) return;
  btn.textContent = ringMuted ? '🔕' : '🔔';
  btn.title = ringMuted ? 'Unmute ring tone' : 'Mute ring tone';
  btn.classList.toggle('muted', ringMuted);
}
updateRingToggleButton();

document.getElementById('btn-status').addEventListener('click', () => {
  setAgentStatus(agentStatus === 'busy' ? 'online' : 'busy');
});

document.getElementById('btn-toggle-ring').addEventListener('click', () => {
  ringMuted = !ringMuted;
  localStorage.setItem(RING_MUTED_STORAGE_KEY, ringMuted ? '1' : '0');
  updateRingToggleButton();
  updateRingingState();
});

document.getElementById('btn-ict-answer').addEventListener('click', () => {
  const head = lastQueueSnapshot[0];
  if (!head) return;
  if (currentCallId) {
    alert('End your current call before answering another.');
    return;
  }
  stopRinging(); // instant feedback — the call-assigned/queue-update round trip is a moment away
  wsSend({ type: 'answer-call', callId: head.callId });
});

document.getElementById('btn-ict-dismiss').addEventListener('click', () => {
  const head = lastQueueSnapshot[0];
  if (head) toastDismissedCallId = head.callId;
  updateIncomingToast();
});

document.getElementById('call-notes').addEventListener('input', (e) => {
  clearTimeout(noteDebounce);
  const text = e.target.value;
  noteDebounce = setTimeout(() => {
    if (currentCallId) wsSend({ type: 'note', callId: currentCallId, text });
  }, 500);
});

window.addEventListener('beforeunload', () => {
  if (currentCallId) wsSend({ type: 'end-call', callId: currentCallId });
});

/** Switches the Calls/Chats tab — factored out of the tab click handler below so call-assigned can also jump the agent to the Calls tab (answering a call from the floating toast on the Chats tab would otherwise land them on a connected call they can't see — see call-assigned above). */
function switchView(name) {
  document.querySelectorAll('.view-tab').forEach((b) => b.classList.toggle('active', b.dataset.view === name));
  document.querySelectorAll('.layout.view').forEach((v) => v.classList.toggle('active', v.id === `view-${name}`));
}

document.querySelectorAll('.view-tab').forEach((btn) => {
  btn.addEventListener('click', () => switchView(btn.dataset.view));
});

// Chat reply box: Enter sends, Shift+Enter adds a new line (not while an IME is composing).
document.getElementById('thread-reply-text').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' || e.shiftKey || e.isComposing || e.keyCode === 229) return;
  e.preventDefault();
  document.getElementById('thread-reply-form').requestSubmit();
});

document.getElementById('thread-reply-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const textEl = document.getElementById('thread-reply-text');
  const text = textEl.value.trim();
  if (!text && !(selectedKioskChatId && kchatPendingImage)) return;
  document.getElementById('thread-send-error').classList.add('hidden');
  if (selectedKioskChatId) {
    if (!text && !kchatPendingImage) return;
    wsSend({ type: 'kchat-reply', chatId: selectedKioskChatId, text, image: kchatPendingImage || undefined });
    kchatClearAttachment();
  }
  else if (selectedChatId) wsSend({ type: 'send-chat-reply', conversationId: selectedChatId, text });
  else return;
  textEl.value = '';
});

// ---- Forgot password (from the login screen, before signing in) ----

document.getElementById('btn-forgot-password').addEventListener('click', () => {
  document.getElementById('login-form').classList.add('hidden');
  document.getElementById('forgot-password-form').classList.remove('hidden');
  document.getElementById('forgot-password-status').classList.add('hidden');
  document.getElementById('forgot-password-name').value = '';
});

document.getElementById('btn-back-to-login').addEventListener('click', () => {
  document.getElementById('forgot-password-form').classList.add('hidden');
  document.getElementById('login-form').classList.remove('hidden');
});

document.getElementById('forgot-password-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const statusEl = document.getElementById('forgot-password-status');
  const btn = document.getElementById('forgot-password-submit');
  const name = document.getElementById('forgot-password-name').value.trim();
  if (!name) return;
  btn.disabled = true;
  try {
    await fetch('/api/agent/request-password-reset', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    });
    statusEl.textContent = 'Request sent. An admin will set you a new password shortly.';
    statusEl.classList.remove('hidden');
    document.getElementById('forgot-password-name').value = '';
  } catch {
    statusEl.textContent = 'Could not reach the server. Please try again.';
    statusEl.classList.remove('hidden');
  } finally {
    btn.disabled = false;
  }
});

// ---- Change password (from the dashboard, while signed in) ----

document.getElementById('btn-open-change-password').addEventListener('click', () => {
  document.getElementById('cp-current').value = '';
  document.getElementById('cp-new').value = '';
  document.getElementById('cp-confirm').value = '';
  document.getElementById('change-password-error').classList.add('hidden');
  document.getElementById('change-password-success').classList.add('hidden');
  document.getElementById('change-password-modal').classList.remove('hidden');
});

document.getElementById('btn-cancel-change-password').addEventListener('click', () => {
  document.getElementById('change-password-modal').classList.add('hidden');
});

document.getElementById('change-password-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const errEl = document.getElementById('change-password-error');
  const okEl = document.getElementById('change-password-success');
  errEl.classList.add('hidden');
  okEl.classList.add('hidden');
  const currentPassword = document.getElementById('cp-current').value;
  const newPassword = document.getElementById('cp-new').value;
  const confirmPassword = document.getElementById('cp-confirm').value;
  if (!currentPassword || !newPassword) {
    errEl.textContent = 'Both fields are required.';
    errEl.classList.remove('hidden');
    return;
  }
  if (newPassword !== confirmPassword) {
    errEl.textContent = 'New passwords do not match.';
    errEl.classList.remove('hidden');
    return;
  }
  if (newPassword.length < 8) {
    errEl.textContent = 'New password must be at least 8 characters.';
    errEl.classList.remove('hidden');
    return;
  }
  pendingChangePasswordNew = newPassword;
  wsSend({ type: 'change-password', currentPassword, newPassword });
});

document.getElementById('btn-sign-out').addEventListener('click', async () => {
  if (currentCallId) wsSend({ type: 'end-call', callId: currentCallId });
  signedOutIntentionally = true;
  clearTimeout(reconnectTimer);
  sessionStorage.removeItem(STORAGE_KEY);
  releaseWakeLock();
  // Tell the server to stop notifying this device (wait briefly so it is sent before the socket closes).
  await Promise.race([pushDetachOnSignOut(), new Promise((r) => setTimeout(r, 800))]);
  try { if (ws) ws.close(); } catch { /* ignore */ }
  location.replace('/login');
});

// ---- Restore a session after a page refresh, if one was saved ----

const storedAgentPassword = sessionStorage.getItem(STORAGE_KEY);
if (storedAgentPassword) {
  connectWS(storedAgentPassword);
}


// ---- Kiosk chats (live guest chat from a kiosk) ----

function kchatMine() { return [...kioskChats.values()].find((c) => c.agentId === myAgentId && myAgentId); }

/** "Lobby (Sarah)": kiosk name with the guest's name in brackets, when the guest gave one. */
function kchatLabel(o) { return o.guestName ? `${o.kioskName} (${o.guestName})` : o.kioskName; }

function kchatKioskGroups() {
  // One entry per kiosk that has a live chat or any saved history.
  const groups = new Map();
  const ensure = (id, name) => { if (!groups.has(id)) groups.set(id, { kioskId: id, kioskName: name, waiting: null, mine: null, foreign: null, last: null, lastAt: 0 }); return groups.get(id); };
  kchatHistoryList.forEach((h) => { const g = ensure(h.kioskId, h.kioskName); if (h.closedAt >= g.lastAt) { g.lastAt = h.closedAt; g.last = h; g.guestName = h.guestName || null; } });
  kioskChats.forEach((c) => {
    const g = ensure(c.kioskId, c.kioskName);
    g.guestName = c.guestName || null;
    if (c.status === 'waiting') g.waiting = c;
    else if (c.agentId === myAgentId && myAgentId) g.mine = c;
    else g.foreign = c;
  });
  return [...groups.values()].sort((a, b) => ((b.mine || b.waiting) ? 1 : 0) - ((a.mine || a.waiting) ? 1 : 0) || b.lastAt - a.lastAt);
}

function renderKioskChatItems(list) {
  const groups = kchatKioskGroups();
  if (!groups.length) return;
  const waiting = groups.filter((g) => g.waiting);
  if (waiting.length) {
    const t = document.createElement('div');
    t.className = 'kchat-section-title';
    t.textContent = 'New chats';
    list.appendChild(t);
    waiting.forEach((g) => {
      const c = g.waiting;
      const last = c.messages[c.messages.length - 1];
      const div = document.createElement('div');
      div.className = 'chat-item kchat-item waiting';
      div.innerHTML = `
        <div class="ci-top"><span class="ci-name"><span class="unread-dot"></span>${escapeHtml(kchatLabel(c))}</span><span class="ci-time">new</span></div>
        <div class="ci-preview">${last ? escapeHtml(last.text) : ''}</div>
        <button type="button" class="btn btn-primary kchat-take">Take this chat</button>`;
      div.querySelector('.kchat-take').addEventListener('click', () => wsSend({ type: 'kchat-take', chatId: c.id }));
      list.appendChild(div);
    });
  }
  const t2 = document.createElement('div');
  t2.className = 'kchat-section-title';
  t2.textContent = 'Kiosk chats';
  list.appendChild(t2);
  groups.forEach((g) => {
    let chip = 'Closed', cls = 'closed', preview = '', meta = '';
    if (g.mine) { chip = 'Active'; cls = 'active'; const l = [...g.mine.messages].reverse().find((m) => m.from !== 'system'); preview = l ? l.text : ''; meta = 'you are in this chat'; }
    else if (g.waiting) { chip = 'New chat waiting'; cls = 'waiting'; const l = g.waiting.messages[g.waiting.messages.length - 1]; preview = l ? l.text : ''; meta = 'waiting for an agent'; }
    else if (g.foreign) { chip = `With ${g.foreign.agentName || 'another agent'}`; cls = 'foreign'; preview = 'Chat in progress'; meta = ''; }
    if (g.last && !g.mine && !g.waiting && !g.foreign) {
      const l = g.last.messages[g.last.messages.length - 1];
      preview = l ? (l.text || 'Picture') : '';
      meta = `${new Date(g.last.closedAt).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })} · closed by ${g.last.closedBy || 'the system'}`;
    } else if (g.last && meta) {
      meta += ` · last session closed ${new Date(g.last.closedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`;
    }
    const div = document.createElement('div');
    div.className = 'chat-item kchat-item' + (g.kioskId === selectedKioskId ? ' selected' : '');
    div.innerHTML = `
      <div class="ci-top"><span class="ci-name">${escapeHtml(kchatLabel(g))}</span><span class="kchat-chip ${cls}">${escapeHtml(chip)}</span></div>
      <div class="ci-preview">${escapeHtml(preview)}</div>
      <div class="ci-time">${escapeHtml(meta)}</div>`;
    div.addEventListener('click', () => {
      selectedKioskId = g.kioskId;
      selectedChatId = null;
      selectedKioskChatId = g.mine ? g.mine.id : null;
      kchatClearAttachment();
      kchatRefresh();
    });
    list.appendChild(div);
  });
}

function kchatBubbleHtml(m, dim) {
  const time = new Date(m.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (m.from === 'system') return `<div class="msg-system${dim ? ' dim' : ''}">${escapeHtml(m.text)}</div>`;
  const tag = m.from === 'agent' && m.agentName ? `<span class="msg-agent">${escapeHtml(m.agentName)}</span>` : '';
  const img = m.image ? '<img class="msg-image" alt="Picture sent in chat" />' : '';
  const gone = m.hadImage ? '<span class="msg-image-gone">Picture removed when the session closed</span>' : '';
  return `<div class="msg-bubble ${m.from === 'guest' ? 'in' : 'out'}${dim ? ' dim' : ''}">${tag}${img}${gone}${m.text ? escapeHtml(m.text) : ''}<span class="msg-time">${time}</span></div>`;
}

function renderKioskThread(kioskId) {
  const groups = kchatKioskGroups();
  const g = groups.find((x) => x.kioskId === kioskId);
  if (!g) return;
  document.getElementById('no-thread-placeholder').classList.add('hidden');
  document.getElementById('active-thread').classList.remove('hidden');
  document.getElementById('thread-send-error').classList.add('hidden');
  document.getElementById('thread-platform-icon').textContent = '🟢';
  const mine = g.mine;
  document.getElementById('thread-contact-label').textContent = `${kchatLabel(g)} (kiosk guest chat)`;
  document.getElementById('btn-kchat-close').classList.toggle('hidden', !mine);
  document.getElementById('btn-kchat-attach').classList.toggle('hidden', !mine);
  document.getElementById('thread-reply-form').classList.toggle('hidden', !mine);

  const fmt = (t) => new Date(t).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const box = document.getElementById('thread-messages');
  const sessions = kchatHistoryList.filter((h) => h.kioskId === kioskId).sort((a, b) => a.closedAt - b.closedAt);
  let html = '';
  sessions.forEach((h) => {
    html += `<div class="kchat-divider old"><span>Previous session${h.guestName ? ' · ' + escapeHtml(h.guestName) : ''} · ${escapeHtml(fmt(h.startedAt))} to ${escapeHtml(new Date(h.closedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }))}</span></div>`;
    html += h.messages.map((m) => kchatBubbleHtml(m, true)).join('');
    html += `<div class="kchat-closed-marker"><strong>Session closed</strong> ${h.closedBy ? 'by ' + escapeHtml(h.closedBy) : '(' + escapeHtml(h.reason || 'ended') + ')'} at ${escapeHtml(new Date(h.closedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }))}. The kiosk was cleared for the next guest.</div>`;
  });
  if (mine) {
    html += `<div class="kchat-divider new"><span>New session${mine.guestName ? ' · ' + escapeHtml(mine.guestName) : ''} · ${escapeHtml(fmt(mine.createdAt))}</span></div>`;
    html += mine.messages.map((m) => kchatBubbleHtml(m, false)).join('');
  } else if (g.waiting) {
    html += '<div class="kchat-notice">A guest has started a new chat. Take it from the list to reply. You can still read earlier sessions above.</div>';
  } else if (g.foreign) {
    html += `<div class="kchat-notice">${escapeHtml(g.foreign.agentName || 'Another agent')} is chatting with this kiosk right now.</div>`;
  } else {
    html += '<div class="kchat-notice">No active session. When a guest starts a new chat it appears here under a new divider.</div>';
  }
  box.innerHTML = html;
  // pictures in the live session (kept in the DOM only while the session is open)
  if (mine) {
    const imgs = box.querySelectorAll('.kchat-divider.new ~ .msg-bubble .msg-image');
    const withImg = mine.messages.filter((m) => m.image);
    imgs.forEach((el, i) => { if (withImg[i]) el.src = withImg[i].image; });
  }
  box.scrollTop = box.scrollHeight;
}

function kchatRefresh() {
  renderChatsList();
  if (selectedKioskId) renderKioskThread(selectedKioskId);
  updateKchatToast();
}

function updateKchatToast() {
  const toast = document.getElementById('kchat-toast');
  const next = [...kioskChats.values()].filter((c) => c.status === 'waiting' && !kchatToastDismissed.has(c.id)).sort((a, b) => a.createdAt - b.createdAt)[0];
  if (!next) { toast.classList.add('hidden'); toast.dataset.chatId = ''; return; }
  toast.dataset.chatId = next.id;
  const last = next.messages[next.messages.length - 1];
  document.getElementById('kchat-toast-title').textContent = `New chat from ${kchatLabel(next)}`;
  document.getElementById('kchat-toast-preview').textContent = last ? `"${last.text}"` : '';
  toast.classList.remove('hidden');
}

document.getElementById('kchat-toast-take').addEventListener('click', () => {
  const id = document.getElementById('kchat-toast').dataset.chatId;
  if (id) wsSend({ type: 'kchat-take', chatId: id });
});
document.getElementById('kchat-toast-later').addEventListener('click', () => {
  const id = document.getElementById('kchat-toast').dataset.chatId;
  if (id) kchatToastDismissed.add(id);
  updateKchatToast();
});
document.getElementById('btn-kchat-close').addEventListener('click', () => {
  document.getElementById('kchat-close-modal').classList.remove('hidden');
});
document.getElementById('kchat-close-cancel').addEventListener('click', () => {
  document.getElementById('kchat-close-modal').classList.add('hidden');
});
document.getElementById('kchat-close-confirm').addEventListener('click', () => {
  document.getElementById('kchat-close-modal').classList.add('hidden');
  if (selectedKioskChatId) wsSend({ type: 'kchat-close', chatId: selectedKioskChatId });
});


// ---- Kiosk chat: picture attachments ----
// The picture is shrunk to a JPEG here before sending, goes to the guest's kiosk
// through the server's memory only, and is gone when the session is closed.
let kchatPendingImage = null;

function kchatClearAttachment() {
  kchatPendingImage = null;
  document.getElementById('kchat-attach-preview').classList.add('hidden');
  document.getElementById('kchat-attach-input').value = '';
}

function kchatShrinkImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const MAX = 1280;
      const scale = Math.min(1, MAX / Math.max(img.width, img.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(img.width * scale));
      canvas.height = Math.max(1, Math.round(img.height * scale));
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      URL.revokeObjectURL(url);
      let q = 0.82, out = canvas.toDataURL('image/jpeg', q);
      while (out.length > 600000 && q > 0.4) { q -= 0.12; out = canvas.toDataURL('image/jpeg', q); }
      resolve(out);
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('not an image')); };
    img.src = url;
  });
}

document.getElementById('btn-kchat-attach').addEventListener('click', () => document.getElementById('kchat-attach-input').click());
document.getElementById('kchat-attach-remove').addEventListener('click', kchatClearAttachment);
document.getElementById('kchat-attach-input').addEventListener('change', async (e) => {
  const file = e.target.files && e.target.files[0];
  if (!file) return;
  const errEl = document.getElementById('thread-send-error');
  errEl.classList.add('hidden');
  try {
    kchatPendingImage = await kchatShrinkImage(file);
    document.getElementById('kchat-attach-img').src = kchatPendingImage;
    document.getElementById('kchat-attach-preview').classList.remove('hidden');
  } catch {
    errEl.textContent = 'That file could not be read as a picture.';
    errEl.classList.remove('hidden');
  }
});
