'use strict';

const REFRESH_INTERVAL_MS = 60000;
// sessionStorage (not localStorage): survives a page refresh, but clears
// when the tab/window closes — matches "stay signed in for this session"
// without leaving the password sitting around indefinitely on a shared
// front-desk computer. This is a plaintext admin password either way,
// consistent with how it's already handled elsewhere in this demo-grade app.
const STORAGE_KEY = 'vfd_admin_password';

let adminPassword = null;
let refreshHandle = null;
// The signed-in admin account's id, from the last /api/admin/admins fetch
// — used to mark "(you)" in the Admin accounts list and to keep this
// session's adminPassword in sync if that account's password is reset
// from there rather than via "Change my password" in the topbar.
let currentAdminId = null;

// ---- Agent Performance exports (CSV / PDF) ----
// Both export flows work off whatever's already on screen — the last data
// loadPerformanceStats()/renderAgentDetail() fetched — rather than
// re-querying the server, so "export" always matches exactly what the admin
// is currently looking at (same date-range filter, same rows).
let lastPerfStats = []; // every agent row currently shown on the Agent Performance page
let lastPerfRangeLabel = 'All time';
let lastAgentDetailData = null; // the agent-detail-modal's last-loaded { agent, totals, calls }

// The FULL supported-language list — fetched once at load (no auth needed,
// same endpoint the kiosk and agent dashboard use). This admin page
// deliberately uses `allLanguages`, not the `languages` field those other
// two read: they're scoped down to languages some agent is already tagged
// for (so a guest/transfer never gets offered a dead end), but the admin
// dashboard is exactly where a property tags its FIRST agent for a new
// language, so it needs to see every language regardless of who's tagged
// for what yet.
let availableLanguages = [{ code: 'en', label: 'English' }];
(async () => {
  try {
    const res = await fetch('/api/call-config');
    const data = await res.json();
    if (Array.isArray(data.allLanguages) && data.allLanguages.length) availableLanguages = data.allLanguages;
    renderAddAgentLanguageOptions();
  } catch { /* keep the English-only fallback */ }
})();

const screens = {};
document.querySelectorAll('.screen').forEach((el) => (screens[el.id] = el));
function showScreen(id) {
  Object.values(screens).forEach((el) => el.classList.remove('active'));
  screens[id].classList.add('active');
}

// ---- Admin page navigation (Dashboard / Agent Performance / User Management / Configuration) ----
// Sign-in and the dashboard shell (topbar + nav) stay as they were; what
// used to be one long scrolling page is now four, switched by the nav bar
// below the topbar. Dashboard is the default landing page after sign-in.
const adminPages = {};
document.querySelectorAll('.admin-page').forEach((el) => (adminPages[el.id] = el));
let currentAdminPage = 'page-overview';

function showAdminPage(pageId) {
  if (!adminPages[pageId]) return;
  currentAdminPage = pageId;
  Object.values(adminPages).forEach((el) => el.classList.remove('active'));
  adminPages[pageId].classList.add('active');
  document.querySelectorAll('.nav-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.page === pageId);
  });
  // The dashboard's chart/stats only need loading when the page is actually
  // shown — everything else is already kept fresh by refreshAll()'s poll.
  if (pageId === 'page-overview' && adminPassword) loadOverview();
  if (pageId === 'page-performance' && adminPassword) loadPerformanceStats();
  if ((pageId === 'page-overview' || pageId === 'page-performance') && adminPassword) loadLiveStatus();
  if (pageId === 'page-config' && adminPassword) { loadStorage(); loadLanguageCatalog(); }
}

document.querySelectorAll('.nav-btn').forEach((btn) => {
  btn.addEventListener('click', () => showAdminPage(btn.dataset.page));
});

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/** Renders a 1-5 star rating as filled/empty star glyphs, e.g. "★★★★☆". */
function starGlyphs(stars) {
  const n = Math.max(0, Math.min(5, Math.round(stars)));
  return '★'.repeat(n) + '☆'.repeat(5 - n);
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: {
      'X-Admin-Password': adminPassword,
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...options.headers,
    },
  });
  let body = null;
  try { body = await res.json(); } catch { /* no body */ }
  if (!res.ok) {
    const err = new Error((body && body.error) || `request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return body;
}

// ---- Login ----

function setLoginBusy(busy) {
  const btn = document.getElementById('login-submit');
  btn.disabled = busy;
  btn.textContent = busy ? 'Signing in…' : 'Sign In';
}

function showLoginError(text) {
  setLoginBusy(false);
  const el = document.getElementById('login-error');
  el.textContent = text;
  el.classList.remove('hidden');
}

/**
 * Tries to sign in with the given password (validated against the server,
 * same as before). Used both for the login form and to silently restore a
 * session on page load. Returns true/false so callers can react.
 */
async function attemptLogin(password, { silent = false } = {}) {
  adminPassword = password;
  try {
    await api('/api/admin/agents'); // just to validate the password
    sessionStorage.setItem(STORAGE_KEY, password);
    setLoginBusy(false);
    showScreen('screen-dashboard');
    startDashboard();
    return true;
  } catch (err) {
    adminPassword = null;
    sessionStorage.removeItem(STORAGE_KEY);
    if (!silent) {
      if (err.status === 401) showLoginError('Incorrect password.');
      else if (err.status === 429) showLoginError('Too many wrong passwords. Please wait 10 minutes and try again.');
      else showLoginError('Could not reach the server. Please try again.');
    } else {
      setLoginBusy(false);
    }
    return false;
  }
}

document.getElementById('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  document.getElementById('login-error').classList.add('hidden');
  const password = document.getElementById('login-password').value;
  if (!password) return;
  setLoginBusy(true);
  await attemptLogin(password);
});

document.getElementById('btn-sign-out').addEventListener('click', () => {
  sessionStorage.removeItem(STORAGE_KEY);
  location.replace('/login');
});

// ---- Dashboard ----

function startDashboard() {
  showAdminPage('page-overview'); // also triggers the first loadOverview()
  refreshAll();
  loadHoldConfig();
  loadLogoSizeConfig();
  loadRecordingConfig();
  clearInterval(refreshHandle);
  // Skip polling while the tab is hidden (saves bandwidth); catch up as soon as it is shown again.
  refreshHandle = setInterval(() => { if (!document.hidden) refreshAll(); }, REFRESH_INTERVAL_MS);
  document.addEventListener('visibilitychange', () => { if (!document.hidden && adminPassword) refreshAll(); });
}

document.getElementById('btn-refresh').addEventListener('click', refreshAll);

async function refreshAll() {
  try {
    const [agentsData, statsData, resetData, kiosksData, kioskGroupsData, adminsData] = await Promise.all([
      api('/api/admin/agents'),
      api('/api/admin/stats'),
      api('/api/admin/password-reset-requests'),
      api('/api/admin/kiosks'),
      api('/api/admin/kiosk-groups'),
      api('/api/admin/admins'),
    ]);
    renderAgents(agentsData.agents);
    renderTopbarStats(statsData);
    renderResetRequests(resetData.requests);
    brandingPersistenceInfo = { persist: kioskGroupsData.brandingImagesPersist, note: kioskGroupsData.brandingPersistenceNote };
    renderKioskGroups(kioskGroupsData.groups, kiosksData.kiosks);
    renderKiosks(kiosksData.kiosks, kioskGroupsData.groups);
    currentAdminId = adminsData.meId;
    renderAdmins(adminsData.admins, adminsData.meId);
    // Both filtered views (Dashboard's tiles/chart and Agent Performance's
    // charts/table) only need refreshing while actually visible — no point
    // re-fetching and re-drawing something nobody's looking at every 10
    // seconds, and doing it unconditionally would also fight with whatever
    // date-range filter the admin has picked on that page (see
    // loadPerformanceStats()).
    if (currentAdminPage === 'page-overview') loadOverview();
    if (currentAdminPage === 'page-performance') loadPerformanceStats();
    loadLiveStatus();
  } catch (err) {
    if (err.status === 401) {
      clearInterval(refreshHandle);
      adminPassword = null;
      sessionStorage.removeItem(STORAGE_KEY);
      showScreen('screen-login');
      showLoginError('Session ended. Please sign in again.');
    }
    // Other errors (e.g. a transient network blip) are left to the next
    // scheduled refresh rather than interrupting the admin with an alert.
  }
}

function renderAgents(agents) {
  const list = document.getElementById('agents-list');
  if (!agents.length) {
    list.innerHTML = '<p class="empty-note">No agents configured.</p>';
    return;
  }
  list.innerHTML = '';
  agents.forEach((a) => {
    const row = document.createElement('div');
    row.className = 'agent-row';
    const agentLanguages = Array.isArray(a.languages) && a.languages.length ? a.languages : ['en'];
    const chipsHtml = availableLanguages.map((l) => {
      const active = agentLanguages.includes(l.code);
      return `<button type="button" class="lang-chip${active ? ' active' : ''}" data-code="${escapeHtml(l.code)}">${escapeHtml(l.label)}</button>`;
    }).join('');
    row.innerHTML = `
      <div class="agent-row-top">
        <div><span class="agent-name">${escapeHtml(a.name)}</span></div>
        <div class="agent-row-actions">
          <button type="button" class="btn-small btn-change-password">Change password</button>
          <button class="agent-remove-btn" data-id="${escapeHtml(a.id)}">Remove</button>
        </div>
      </div>
      <div class="agent-row-langs">${chipsHtml}</div>
    `;
    row.querySelector('.agent-remove-btn').addEventListener('click', async () => {
      if (!confirm(`Remove agent "${a.name}"?`)) return;
      try {
        const result = await api(`/api/admin/agents/${encodeURIComponent(a.id)}`, { method: 'DELETE' });
        warnIfNotPersisted(result);
        refreshAll();
      } catch (err) {
        alert('Could not remove agent: ' + err.message);
      }
    });
    row.querySelector('.btn-change-password').addEventListener('click', () => {
      openChangeUserPassword('agent', a);
    });
    // Each chip toggles that language for this agent and saves immediately
    // — no separate "edit" mode or save button, same immediacy as the rest
    // of this panel (remove, config changes, etc).
    row.querySelectorAll('.lang-chip').forEach((chip) => {
      chip.addEventListener('click', async () => {
        const code = chip.dataset.code;
        const next = new Set(agentLanguages);
        if (next.has(code)) next.delete(code); else next.add(code);
        if (next.size === 0) {
          alert('An agent needs at least one language.');
          return;
        }
        chip.disabled = true;
        try {
          const result = await api(`/api/admin/agents/${encodeURIComponent(a.id)}/languages`, {
            method: 'POST',
            body: JSON.stringify({ languages: [...next] }),
          });
          warnIfNotPersisted(result);
          refreshAll();
        } catch (err) {
          alert('Could not update languages: ' + err.message);
          chip.disabled = false;
        }
      });
    });
    list.appendChild(row);
  });
}

function renderKiosks(kiosks, groups) {
  const list = document.getElementById('kiosks-list');
  if (!kiosks.length) {
    list.innerHTML = '<p class="empty-note">No kiosk accounts configured.</p>';
    return;
  }
  list.innerHTML = '';
  kiosks.forEach((k) => {
    const row = document.createElement('div');
    row.className = 'agent-row';
    const statusHtml = k.sessionActive
      ? '<span class="lang-chip active" style="cursor:default">Signed in</span>'
      : '<span class="lang-chip" style="cursor:default">Not signed in</span>';
    const groupOptionsHtml = ['<option value="">No group (default look)</option>']
      .concat(groups.map((g) => `<option value="${escapeHtml(g.id)}"${g.id === k.groupId ? ' selected' : ''}>${escapeHtml(g.name)}</option>`))
      .join('');
    row.innerHTML = `
      <div class="agent-row-top">
        <div><span class="agent-name">${escapeHtml(k.name)}</span></div>
        <div class="agent-row-actions">
          <button type="button" class="btn-small btn-change-password">Change password</button>
          <button class="agent-remove-btn" data-id="${escapeHtml(k.id)}">Remove</button>
        </div>
      </div>
      <div class="agent-row-langs">
        ${statusHtml}
        <button type="button" class="btn-small btn-force-logout" ${k.sessionActive ? '' : 'disabled'}>Force sign out</button>
        <label class="kiosk-group-label">Group
          <select class="kiosk-group-select">${groupOptionsHtml}</select>
        </label>
      </div>
    `;
    row.querySelector('.agent-remove-btn').addEventListener('click', async () => {
      if (!confirm(`Remove kiosk account "${k.name}"? Any device currently signed in will be signed out immediately.`)) return;
      try {
        const result = await api(`/api/admin/kiosks/${encodeURIComponent(k.id)}`, { method: 'DELETE' });
        warnIfNotPersisted(result);
        refreshAll();
      } catch (err) {
        alert('Could not remove kiosk account: ' + err.message);
      }
    });
    row.querySelector('.btn-change-password').addEventListener('click', () => {
      openChangeUserPassword('kiosk', k);
    });
    row.querySelector('.btn-force-logout').addEventListener('click', async () => {
      if (!confirm(`Force sign out "${k.name}" from its current device?`)) return;
      try {
        await api(`/api/admin/kiosks/${encodeURIComponent(k.id)}/force-logout`, { method: 'POST' });
        refreshAll();
      } catch (err) {
        alert('Could not force sign out: ' + err.message);
      }
    });
    const groupSelect = row.querySelector('.kiosk-group-select');
    groupSelect.addEventListener('change', async () => {
      const groupId = groupSelect.value || null;
      groupSelect.disabled = true;
      try {
        const result = await api(`/api/admin/kiosks/${encodeURIComponent(k.id)}/group`, {
          method: 'POST',
          body: JSON.stringify({ groupId }),
        });
        warnIfNotPersisted(result);
        refreshAll();
      } catch (err) {
        alert('Could not update this kiosk\'s group: ' + err.message);
        groupSelect.disabled = false;
        groupSelect.value = k.groupId || '';
      }
    });
    list.appendChild(row);
  });
}

function renderKioskGroups(groups, kiosks) {
  const list = document.getElementById('kiosk-groups-list');
  if (!groups.length) {
    list.innerHTML = '<p class="empty-note">No kiosk groups yet — add one below, then assign kiosks to it in Kiosk accounts.</p>';
    return;
  }
  list.innerHTML = '';
  groups.forEach((g) => {
    const row = document.createElement('div');
    row.className = 'agent-row';
    const memberCount = kiosks.filter((k) => k.groupId === g.id).length;
    const hasBranding = g.branding && Object.keys(g.branding).length > 0;
    const brandingBadge = hasBranding
      ? `<span class="lang-chip active" style="cursor:default">${g.branding.accentColor ? `<span class="branding-swatch" style="background:${escapeHtml(g.branding.accentColor)}"></span>` : ''}Custom branding</span>`
      : '<span class="lang-chip" style="cursor:default">Site-wide default look</span>';
    row.innerHTML = `
      <div class="agent-row-top">
        <div><span class="agent-name">${escapeHtml(g.name)}</span><span class="agent-secret">${memberCount} kiosk${memberCount === 1 ? '' : 's'}</span></div>
        <div class="agent-row-actions">
          <button type="button" class="btn-small btn-rename-group">Rename</button>
          <button class="agent-remove-btn" data-id="${escapeHtml(g.id)}">Remove</button>
        </div>
      </div>
      <div class="agent-row-langs">
        ${brandingBadge}
        <button type="button" class="btn-small btn-edit-branding">Branding…</button>
      </div>
    `;
    row.querySelector('.btn-rename-group').addEventListener('click', async () => {
      const name = prompt('Rename this kiosk group:', g.name);
      if (name === null) return;
      const trimmed = name.trim();
      if (!trimmed) { alert('Group name cannot be empty.'); return; }
      try {
        const result = await api(`/api/admin/kiosk-groups/${encodeURIComponent(g.id)}/rename`, {
          method: 'POST',
          body: JSON.stringify({ name: trimmed }),
        });
        warnIfNotPersisted(result);
        refreshAll();
      } catch (err) {
        alert('Could not rename this group: ' + err.message);
      }
    });
    row.querySelector('.agent-remove-btn').addEventListener('click', async () => {
      const warning = memberCount
        ? `Remove kiosk group "${g.name}"? ${memberCount} kiosk${memberCount === 1 ? '' : 's'} assigned to it will fall back to the site-wide default look.`
        : `Remove kiosk group "${g.name}"?`;
      if (!confirm(warning)) return;
      try {
        const result = await api(`/api/admin/kiosk-groups/${encodeURIComponent(g.id)}`, { method: 'DELETE' });
        warnIfNotPersisted(result);
        refreshAll();
      } catch (err) {
        alert('Could not remove this group: ' + err.message);
      }
    });
    row.querySelector('.btn-edit-branding').addEventListener('click', () => openKioskBranding(g));
    list.appendChild(row);
  });
}

function renderAdmins(admins, meId) {
  const list = document.getElementById('admins-list');
  list.innerHTML = '';
  admins.forEach((a) => {
    const isMe = a.id === meId;
    const row = document.createElement('div');
    row.className = 'agent-row';
    // Every admin has full access — no separate roles — so the only
    // guardrails are the ones that stop someone locking everyone (or just
    // themselves) out: you can't remove your own account, and the last
    // remaining account can't be removed at all. Both are enforced
    // server-side too; disabling here is just to explain why up front
    // rather than round-tripping to find out.
    const removeDisabled = isMe || admins.length <= 1;
    const removeTitle = isMe
      ? "You can't remove your own admin account — sign in as a different admin to remove this one."
      : admins.length <= 1
        ? 'Cannot remove the last admin account.'
        : '';
    row.innerHTML = `
      <div class="agent-row-top">
        <div><span class="agent-name">${escapeHtml(a.name)}${isMe ? ' <span class="lang-chip active" style="cursor:default">you</span>' : ''}</span></div>
        <div class="agent-row-actions">
          <button type="button" class="btn-small btn-change-password">Change password</button>
          <button class="agent-remove-btn" data-id="${escapeHtml(a.id)}" ${removeDisabled ? 'disabled' : ''} title="${escapeHtml(removeTitle)}">Remove</button>
        </div>
      </div>
    `;
    row.querySelector('.btn-change-password').addEventListener('click', () => {
      openChangeUserPassword('admin', a);
    });
    row.querySelector('.agent-remove-btn').addEventListener('click', async () => {
      if (removeDisabled) return;
      if (!confirm(`Remove admin account "${a.name}"?`)) return;
      try {
        const result = await api(`/api/admin/admins/${encodeURIComponent(a.id)}`, { method: 'DELETE' });
        warnIfNotPersisted(result);
        refreshAll();
      } catch (err) {
        alert('Could not remove this admin account: ' + err.message);
      }
    });
    list.appendChild(row);
  });
}

function renderResetRequests(requests) {
  const badge = document.getElementById('reset-requests-badge');
  const navBadge = document.getElementById('nav-users-badge');
  if (requests.length > 0) {
    badge.textContent = requests.length;
    badge.classList.remove('hidden');
    navBadge.textContent = requests.length;
    navBadge.classList.remove('hidden');
  } else {
    badge.classList.add('hidden');
    navBadge.classList.add('hidden');
  }

  const list = document.getElementById('reset-requests-list');
  if (!requests.length) {
    list.innerHTML = '<p class="empty-note">No pending requests.</p>';
    return;
  }
  list.innerHTML = '';
  requests.forEach((r) => {
    const row = document.createElement('div');
    row.className = 'reset-request-row';
    const when = new Date(r.requestedAt).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' });

    if (r.agentId) {
      row.innerHTML = `
        <div><span class="agent-name">${escapeHtml(r.name)}</span><span class="agent-secret">requested ${when}</span></div>
        <div class="reset-request-actions">
          <input type="text" class="reset-new-password" placeholder="New password" maxlength="60" />
          <button type="button" class="btn-small btn-set">Set</button>
          <button type="button" class="btn-dismiss">Dismiss</button>
        </div>
      `;
      row.querySelector('.btn-set').addEventListener('click', async () => {
        const input = row.querySelector('.reset-new-password');
        const newPassword = input.value.trim();
        if (!newPassword || newPassword.length < 8) {
          alert('Enter a new password of at least 8 characters.');
          return;
        }
        try {
          const result = await api(`/api/admin/password-reset-requests/${encodeURIComponent(r.id)}/resolve`, {
            method: 'POST',
            body: JSON.stringify({ newPassword }),
          });
          warnIfNotPersisted(result);
          refreshAll();
        } catch (err) {
          alert('Could not set the new password: ' + err.message);
        }
      });
    } else {
      row.innerHTML = `
        <div><span class="agent-name">${escapeHtml(r.name)}</span><span class="agent-secret">requested ${when} · no matching agent on file</span></div>
        <div class="reset-request-actions">
          <button type="button" class="btn-dismiss">Dismiss</button>
        </div>
      `;
    }

    row.querySelector('.btn-dismiss').addEventListener('click', async () => {
      if (!confirm(`Dismiss the password reset request from "${r.name}"?`)) return;
      try {
        await api(`/api/admin/password-reset-requests/${encodeURIComponent(r.id)}`, { method: 'DELETE' });
        refreshAll();
      } catch (err) {
        alert('Could not dismiss the request: ' + err.message);
      }
    });

    list.appendChild(row);
  });
}

// `totals-summary` (top bar: "X online · Y waiting · Z on a call") is
// always live, current-moment state — it isn't affected by the Agent
// Performance page's date-range filter, so it's kept on the plain 10s poll
// in refreshAll() rather than the filtered fetch below. `stats-note` lives
// on the Agent Performance page but its text is the same persistence
// explanation either way, so it's fine to have either fetch keep it fresh.
function renderTopbarStats(data) {
  const totals = data.totals;
  document.getElementById('totals-summary').textContent =
    `${totals.agentsOnline} online · ${totals.guestsWaiting} waiting · ${totals.activeCalls} on a call`;
  document.getElementById('stats-note').textContent = data.note;
}

function renderStatsTable(stats) {
  const table = document.getElementById('stats-table');
  if (!stats.length) {
    table.innerHTML = '<p class="empty-note">No agents yet.</p>';
    return;
  }
  const maxCalls = Math.max(1, ...stats.map((s) => s.calls));
  table.innerHTML = '';
  stats.forEach((s) => {
    const pct = Math.round((s.calls / maxCalls) * 100);
    const row = document.createElement('div');
    row.className = 'stats-row';
    const lastCall = s.lastCallAt ? new Date(s.lastCallAt).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' }) : 'never';
    const holdPart = s.totalHoldCount
      ? ` · <span class="stats-hold">on hold ${formatDuration(s.totalHoldSeconds)} (${s.totalHoldCount}×)</span>`
      : '';
    const ratingPart = s.ratingCount
      ? ` · <span class="stats-rating">${starGlyphs(s.avgRating)} ${s.avgRating.toFixed(1)} (${s.ratingCount})</span>`
      : '';
    row.innerHTML = `
      <div class="stats-row-top">
        <span class="name">${escapeHtml(s.agentName)}</span>
        <span class="meta">${s.calls} call${s.calls === 1 ? '' : 's'}</span>
      </div>
      <div class="stats-bar-track"><div class="stats-bar-fill" style="width:${pct}%"></div></div>
      <div class="stats-detail">
        avg ${formatDuration(s.avgTalkSeconds)} · total ${formatDuration(s.totalTalkSeconds)}
        ${s.topKiosk ? ` · mostly ${escapeHtml(s.topKiosk)}` : ''} · last call ${lastCall}${holdPart}${ratingPart}
      </div>
    `;
    if (s.agentId) {
      row.title = 'Click for full call history';
      row.addEventListener('click', () => openAgentDetail(s.agentId));
    } else {
      row.style.cursor = 'default';
      row.title = 'This agent has been removed — no detail view available';
    }
    table.appendChild(row);
  });
}

// ---- Charts (hand-rolled SVG bar charts — no charting library, matching
// the rest of this project's zero-dependency approach) ----

/** Rounds a value up to a "clean" axis ceiling (1/2/5 × a power of ten), e.g. 34 -> 50. */
function niceCeil(max) {
  if (!Number.isFinite(max) || max <= 0) return 1;
  const exp = Math.floor(Math.log10(max));
  const base = Math.pow(10, exp);
  const norm = max / base;
  let niceNorm;
  if (norm <= 1) niceNorm = 1;
  else if (norm <= 2) niceNorm = 2;
  else if (norm <= 5) niceNorm = 5;
  else niceNorm = 10;
  return niceNorm * base;
}

/** An SVG path for a bar rounded only at its data-end (top), square at the baseline. */
function roundedTopBarPath(x, y, w, h, r) {
  if (h <= 0) return '';
  r = Math.max(0, Math.min(r, w / 2, h));
  const bottom = y + h;
  if (r === 0) return `M${x},${bottom} L${x},${y} L${x + w},${y} L${x + w},${bottom} Z`;
  return `M${x},${bottom} L${x},${y + r} Q${x},${y} ${x + r},${y} L${x + w - r},${y} Q${x + w},${y} ${x + w},${y + r} L${x + w},${bottom} Z`;
}

/**
 * Renders a single-series column chart into `container` (an empty div).
 * `buckets` is [{ label, value, ...anything else the caller wants to carry
 * through to onBarClick }]. One hue throughout — these are all magnitude-
 * by-category charts (calls per day, calls per agent, rating per agent),
 * never multiple series, so there's no legend and no per-bar color coding;
 * identity comes from the axis labels. The max bar gets a direct value
 * label, every other value lives in the hover/focus tooltip — same data,
 * just not shouted at the reader all at once.
 */
function renderColumnChart(container, buckets, opts) {
  const {
    color,
    valueFormat = (v) => String(v),
    tickFormat = (v) => String(Math.round(v)),
    maxValueOverride,
    ariaLabel = 'Chart',
    emptyText = 'No data.',
    onBarClick,
  } = opts;

  if (!buckets.length || buckets.every((b) => b.value === 0)) {
    container.innerHTML = `<p class="empty-note">${escapeHtml(emptyText)}</p>`;
    return;
  }

  const width = 960;
  const height = 220;
  const padTop = 26;
  const padBottom = 30;
  const padLeft = 4;
  const padRight = 4;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  const dataMax = Math.max(...buckets.map((b) => b.value));
  const maxVal = maxValueOverride || niceCeil(dataMax);
  const n = buckets.length;
  const slot = plotW / n;
  const barW = Math.max(2, Math.min(24, slot - 4));
  const radius = Math.min(4, barW / 2);
  const maxIndex = buckets.reduce((best, b, i) => (b.value > buckets[best].value ? i : best), 0);
  const ticks = [0, maxVal / 2, maxVal];
  const labelEvery = Math.max(1, Math.ceil(n / 14));

  let svg = `<svg viewBox="0 0 ${width} ${height}" class="chart-svg" role="img" aria-label="${escapeHtml(ariaLabel)}" preserveAspectRatio="none">`;

  let lastTickLabel = null;
  for (const t of ticks) {
    const y = padTop + plotH - (maxVal ? (t / maxVal) * plotH : 0);
    svg += `<line x1="${padLeft}" y1="${y.toFixed(1)}" x2="${width - padRight}" y2="${y.toFixed(1)}" class="chart-grid" />`;
    // On a very small-scale chart (e.g. max value 1), rounding can make two
    // distinct ticks (0.5 and 1) format to the same text ("1" and "1") —
    // skip the duplicate label rather than print the same number twice.
    const label = tickFormat(t);
    if (label !== lastTickLabel) {
      svg += `<text x="${padLeft}" y="${(y - 4).toFixed(1)}" class="chart-tick">${escapeHtml(label)}</text>`;
      lastTickLabel = label;
    }
  }

  buckets.forEach((b, i) => {
    const slotX = padLeft + i * slot;
    const barX = slotX + (slot - barW) / 2;
    const h = maxVal ? (b.value / maxVal) * plotH : 0;
    const barY = padTop + plotH - h;
    svg += `<g class="chart-bar-group" tabindex="0" data-index="${i}">`;
    svg += `<rect x="${slotX.toFixed(1)}" y="${padTop}" width="${slot.toFixed(1)}" height="${plotH}" class="chart-hit" />`;
    if (h > 0) {
      svg += `<path d="${roundedTopBarPath(barX, barY, barW, h, radius)}" class="chart-bar" fill="${color}" />`;
    }
    if (i === maxIndex && b.value > 0) {
      svg += `<text x="${(barX + barW / 2).toFixed(1)}" y="${(barY - 8).toFixed(1)}" class="chart-value-label" text-anchor="middle">${escapeHtml(valueFormat(b.value))}</text>`;
    }
    svg += `</g>`;
  });

  buckets.forEach((b, i) => {
    if (i % labelEvery !== 0 && i !== n - 1) return;
    const x = padLeft + i * slot + slot / 2;
    svg += `<text x="${x.toFixed(1)}" y="${height - padBottom + 16}" class="chart-axis-label" text-anchor="middle">${escapeHtml(b.label)}</text>`;
  });

  svg += `</svg><div class="chart-tooltip hidden"></div>`;
  container.innerHTML = svg;

  const tooltip = container.querySelector('.chart-tooltip');
  container.querySelectorAll('.chart-bar-group').forEach((g) => {
    const idx = Number(g.dataset.index);
    const bucket = buckets[idx];
    const show = () => {
      tooltip.innerHTML = '';
      const strong = document.createElement('strong');
      strong.textContent = valueFormat(bucket.value);
      const span = document.createElement('span');
      span.textContent = ' · ' + bucket.label;
      tooltip.appendChild(strong);
      tooltip.appendChild(span);
      tooltip.classList.remove('hidden');
      const pct = (idx + 0.5) / n;
      tooltip.style.left = `${(pct * container.clientWidth).toFixed(0)}px`;
      g.querySelector('.chart-bar')?.classList.add('chart-bar-hover');
    };
    const hide = () => {
      tooltip.classList.add('hidden');
      g.querySelector('.chart-bar')?.classList.remove('chart-bar-hover');
    };
    g.addEventListener('pointerenter', show);
    g.addEventListener('pointerleave', hide);
    g.addEventListener('focus', show);
    g.addEventListener('blur', hide);
    if (onBarClick) {
      g.style.cursor = 'pointer';
      g.addEventListener('click', () => onBarClick(bucket, idx));
      g.addEventListener('keydown', (evt) => {
        if (evt.key === 'Enter' || evt.key === ' ') { evt.preventDefault(); onBarClick(bucket, idx); }
      });
    }
  });
}

/** Calls-handled and average-rating bar charts on the Agent Performance page — one bar per agent, clicking either opens that agent's detail view. */
function renderPerfCharts(stats) {
  const sorted = [...stats].sort((a, b) => b.calls - a.calls);

  const callsBuckets = sorted.map((s) => ({ label: s.agentName, value: s.calls, agentId: s.agentId }));
  renderColumnChart(document.getElementById('perf-calls-chart'), callsBuckets, {
    color: 'var(--accent)',
    valueFormat: (v) => `${v} call${v === 1 ? '' : 's'}`,
    ariaLabel: 'Calls handled per agent',
    emptyText: 'No calls yet.',
    onBarClick: (b) => { if (b.agentId) openAgentDetail(b.agentId); },
  });

  const rated = sorted.filter((s) => s.ratingCount > 0);
  const ratingBuckets = rated.map((s) => ({ label: s.agentName, value: s.avgRating, agentId: s.agentId }));
  renderColumnChart(document.getElementById('perf-rating-chart'), ratingBuckets, {
    color: '#f6c76a',
    maxValueOverride: 5,
    valueFormat: (v) => `★ ${v.toFixed(1)}`,
    tickFormat: (v) => v.toFixed(1),
    ariaLabel: 'Average rating per agent',
    emptyText: 'No ratings yet.',
    onBarClick: (b) => { if (b.agentId) openAgentDetail(b.agentId); },
  });
}

// ---- CSV / PDF export (Agent Performance's "Agent details" table, and the
// per-agent detail modal) — both are plain client-side renders of data
// that's already been fetched, not separate server endpoints, so an export
// always matches exactly what's on screen (same date-range filter, same
// rows) with no extra round trip. ----

/** Quotes a CSV field only when it needs it (contains a comma, quote, or newline) — doubling any embedded quotes, per RFC 4180. */
function csvField(value) {
  const s = value === null || value === undefined ? '' : String(value);
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

/** Builds a CSV string from a header row + data rows and triggers a browser download — no library, just a Blob and a throwaway <a download>. */
function downloadCsv(filename, headerRow, dataRows) {
  const csv = [headerRow, ...dataRows].map((row) => row.map(csvField).join(',')).join('\r\n');
  // Leading BOM so Excel (which guesses encoding from the first bytes, not
  // declared charset) opens non-ASCII text — guest names, agent notes —
  // as UTF-8 instead of mangling it.
  const blob = new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * "Export PDF" without a PDF library: opens a plain, print-formatted HTML
 * report in a new tab/window and invokes the browser's own print dialog,
 * where "Save as PDF" is a built-in destination on every modern browser —
 * matching this project's zero-npm-dependency approach (see README) rather
 * than pulling in a PDF-generation package for one feature. If pop-ups are
 * blocked, the admin gets a plain message instead of a silent no-op.
 */
function exportPrintReport({ title, subtitle, headerRow, dataRows }) {
  const win = window.open('', '_blank', 'width=980,height=720');
  if (!win) {
    alert('Your browser blocked the export window — please allow pop-ups for this site and try again.');
    return;
  }
  const theadHtml = `<tr>${headerRow.map((h) => `<th>${escapeHtml(h)}</th>`).join('')}</tr>`;
  const tbodyHtml = dataRows.length
    ? dataRows.map((row) => `<tr>${row.map((v) => `<td>${escapeHtml(v === null || v === undefined ? '' : String(v))}</td>`).join('')}</tr>`).join('')
    : `<tr><td colspan="${headerRow.length}" class="empty">No data in this range.</td></tr>`;
  win.document.write(`<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>${escapeHtml(title)}</title>
<style>
  * { box-sizing: border-box; }
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; color: #16232e; margin: 32px; }
  h1 { font-size: 20px; margin: 0 0 4px; }
  .subtitle { color: #5b6b78; font-size: 13px; margin: 0 0 20px; }
  table { width: 100%; border-collapse: collapse; font-size: 12px; }
  th, td { text-align: left; padding: 6px 10px; border-bottom: 1px solid #d7e2ea; vertical-align: top; }
  th { background: #f4f7fa; font-weight: 700; }
  td.empty { text-align: center; color: #5b6b78; padding: 20px; }
  @media print {
    body { margin: 12mm; }
    @page { margin: 12mm; }
  }
</style>
</head>
<body>
  <h1>${escapeHtml(title)}</h1>
  ${subtitle ? `<p class="subtitle">${escapeHtml(subtitle)}</p>` : ''}
  <table><thead>${theadHtml}</thead><tbody>${tbodyHtml}</tbody></table>
</body>
</html>`);
  win.document.close();
  win.focus();
  // A short delay so the new tab finishes its initial layout before the
  // print dialog opens over it — calling print() immediately can race that
  // paint in some browsers and show a blank/incomplete page underneath.
  setTimeout(() => { try { win.print(); } catch { /* admin can still print manually from the tab that opened */ } }, 300);
}

/** yyyymmdd for export filenames — sorts naturally and has no characters that need escaping on any OS. */
function exportDateStamp() {
  const d = new Date();
  return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
}

/** Turns an agent's name into a safe filename fragment. */
function slugifyForFilename(s) {
  return String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'agent';
}

const PERF_EXPORT_HEADER = ['Agent', 'Calls', 'Avg Talk Time', 'Total Talk Time', 'Hold Time', 'Hold Count', 'Most Common Kiosk', 'Last Call', 'Avg Rating', 'Rating Count'];

/** One export row per agent, matching exactly what's in the "Agent details" table/charts right now. Shared by the CSV and PDF export so the two formats never drift apart. */
function perfExportRows() {
  return lastPerfStats.map((s) => [
    s.agentName,
    s.calls,
    formatDuration(s.avgTalkSeconds),
    formatDuration(s.totalTalkSeconds),
    formatDuration(s.totalHoldSeconds),
    s.totalHoldCount,
    s.topKiosk || '',
    s.lastCallAt ? new Date(s.lastCallAt).toLocaleString() : 'Never',
    s.ratingCount ? s.avgRating.toFixed(1) : '',
    s.ratingCount,
  ]);
}

document.getElementById('btn-export-perf-csv').addEventListener('click', () => {
  if (!lastPerfStats.length) { alert('No agent data to export yet.'); return; }
  downloadCsv(`agent-performance-${exportDateStamp()}.csv`, PERF_EXPORT_HEADER, perfExportRows());
});

document.getElementById('btn-export-perf-pdf').addEventListener('click', () => {
  if (!lastPerfStats.length) { alert('No agent data to export yet.'); return; }
  exportPrintReport({
    title: 'Agent Performance',
    subtitle: `Date range: ${lastPerfRangeLabel} · Generated ${new Date().toLocaleString()}`,
    headerRow: PERF_EXPORT_HEADER,
    dataRows: perfExportRows(),
  });
});

const AGENT_DETAIL_EXPORT_HEADER = ['Date', 'Topic', 'Kiosk', 'Duration', 'Hold Time', 'Notes', 'Rating', 'Rating Guest', 'Rating Remarks'];

/** One export row per call, for whichever agent's detail modal is currently open — matches exactly what's listed in the modal's call history. */
function agentDetailExportRows() {
  return lastAgentDetailData.calls.map((c) => {
    const dur = Math.max(0, Math.round((c.endedAt - c.answeredAt) / 1000));
    return [
      new Date(c.answeredAt).toLocaleString(),
      c.topic || '',
      c.kioskId || '',
      formatDuration(dur),
      c.holdSeconds ? formatDuration(c.holdSeconds) : '',
      c.notes || '',
      c.rating ? c.rating.stars : '',
      c.rating?.guestName || '',
      c.rating?.remarks || '',
      // Deliberately no recording link — recordings stay in the dashboard only, not in exported reports.
    ];
  });
}

document.getElementById('btn-export-agent-csv').addEventListener('click', () => {
  if (!lastAgentDetailData || !lastAgentDetailData.calls.length) { alert('No calls to export for this agent yet.'); return; }
  const filename = `${slugifyForFilename(lastAgentDetailData.agent.name)}-calls-${exportDateStamp()}.csv`;
  downloadCsv(filename, AGENT_DETAIL_EXPORT_HEADER, agentDetailExportRows());
});

document.getElementById('btn-export-agent-pdf').addEventListener('click', () => {
  if (!lastAgentDetailData || !lastAgentDetailData.calls.length) { alert('No calls to export for this agent yet.'); return; }
  const t = lastAgentDetailData.totals;
  exportPrintReport({
    title: `${lastAgentDetailData.agent.name} — Call History`,
    subtitle: `Date range: ${lastPerfRangeLabel} · ${t.calls} call${t.calls === 1 ? '' : 's'} · Generated ${new Date().toLocaleString()}`,
    headerRow: AGENT_DETAIL_EXPORT_HEADER,
    dataRows: agentDetailExportRows(),
  });
});

// ---- Dashboard (filterable combined stats + calls-over-time chart) ----

let lastOverviewEntries = [];
let lastOverviewRange = { from: null, to: null };

/**
 * Resolves a preset/custom date-range <select> + its two <input type=date>
 * fields into explicit {from, to} timestamps (ms since epoch, null =
 * unbounded). Shared by the Dashboard's filter bar (filter-range/from/to)
 * and the Agent Performance page's own copy (perf-filter-range/from/to) —
 * same behavior, different element ids.
 */
function resolveDateRangeFor(rangeId, fromId, toId) {
  const preset = document.getElementById(rangeId).value;
  const now = new Date();
  if (preset === 'custom') {
    const fromVal = document.getElementById(fromId).value;
    const toVal = document.getElementById(toId).value;
    const from = fromVal ? new Date(`${fromVal}T00:00:00`).getTime() : null;
    const to = toVal ? new Date(`${toVal}T23:59:59.999`).getTime() : Date.now();
    return { from, to };
  }
  if (preset === 'all') return { from: null, to: null };
  if (preset === 'today') {
    return { from: new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime(), to: Date.now() };
  }
  if (preset === 'month') {
    return { from: new Date(now.getFullYear(), now.getMonth(), 1).getTime(), to: Date.now() };
  }
  const days = Number(preset);
  return { from: Date.now() - days * 86400000, to: Date.now() };
}

function resolveDateRange() {
  return resolveDateRangeFor('filter-range', 'filter-from', 'filter-to');
}

function resolvePerfDateRange() {
  return resolveDateRangeFor('perf-filter-range', 'perf-filter-from', 'perf-filter-to');
}

/** Human-readable label for whatever the Agent Performance page's date-range filter is currently set to — used as the subtitle on exported CSV/PDF reports so a file opened later still says what range it covers. */
function perfRangeLabel() {
  const sel = document.getElementById('perf-filter-range');
  const selected = sel.options[sel.selectedIndex];
  if (sel.value === 'custom') {
    const from = document.getElementById('perf-filter-from').value;
    const to = document.getElementById('perf-filter-to').value;
    if (from || to) return `${from || 'earliest'} to ${to || 'today'}`;
  }
  return selected ? selected.textContent : 'All time';
}

document.getElementById('filter-range').addEventListener('change', () => {
  const isCustom = document.getElementById('filter-range').value === 'custom';
  document.getElementById('filter-from-field').classList.toggle('hidden', !isCustom);
  document.getElementById('filter-to-field').classList.toggle('hidden', !isCustom);
  loadOverview();
});
['filter-from', 'filter-to', 'filter-agent', 'filter-kiosk'].forEach((id) => {
  document.getElementById(id).addEventListener('change', loadOverview);
});
document.getElementById('filter-groupby').addEventListener('change', renderCallsChartFromCache);

document.getElementById('perf-filter-range').addEventListener('change', () => {
  const isCustom = document.getElementById('perf-filter-range').value === 'custom';
  document.getElementById('perf-filter-from-field').classList.toggle('hidden', !isCustom);
  document.getElementById('perf-filter-to-field').classList.toggle('hidden', !isCustom);
  loadPerformanceStats();
});
['perf-filter-from', 'perf-filter-to'].forEach((id) => {
  document.getElementById(id).addEventListener('change', loadPerformanceStats);
});

// ---- Busy time per day -----------------------------------------------------
// The server hands back each agent's busy stretches as plain intervals (see
// /api/admin/stats/busy); the days are cut here, in the admin's own timezone.

let lastBusyData = { agentNames: [], days: [] };

/** "2h 05m" / "14m" / "40s" — compact, since a day's busy time is usually minutes to hours. */
function formatBusyDuration(totalSeconds) {
  const s = Math.round(totalSeconds);
  if (s <= 0) return '—';
  if (s < 60) return `${s}s`;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h === 0) return `${m}m`;
  return `${h}h ${String(m).padStart(2, '0')}m`;
}

/** Splits agents' busy stretches at local midnights into {agentNames, days:[{key,label,perAgent:{name:secs},total}]}, newest day first. */
function bucketBusyByDay(agents) {
  const dayMap = new Map(); // yyyy-mm-dd -> { key, date, perAgent: Map(agentName -> secs) }
  const names = [];
  agents.forEach((a) => {
    if (!a.stretches.length) return;
    if (!names.includes(a.agentName)) names.push(a.agentName);
    a.stretches.forEach(({ startedAt, endedAt }) => {
      let cursor = startedAt;
      while (cursor < endedAt) {
        const d = new Date(cursor);
        const nextMidnight = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
        const sliceEnd = Math.min(endedAt, nextMidnight);
        const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
        if (!dayMap.has(key)) dayMap.set(key, { key, date: new Date(d.getFullYear(), d.getMonth(), d.getDate()), perAgent: new Map() });
        const day = dayMap.get(key);
        day.perAgent.set(a.agentName, (day.perAgent.get(a.agentName) || 0) + (sliceEnd - cursor) / 1000);
        cursor = sliceEnd;
      }
    });
  });
  names.sort((x, y) => x.localeCompare(y));
  const days = [...dayMap.values()]
    .sort((x, y) => y.key.localeCompare(x.key))
    .map((d) => {
      const perAgent = {};
      let total = 0;
      names.forEach((n) => { const v = d.perAgent.get(n) || 0; perAgent[n] = v; total += v; });
      return { key: d.key, label: d.date.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }), perAgent, total };
    });
  return { agentNames: names, days };
}

function renderBusyTable(data) {
  const wrap = document.getElementById('busy-table-wrap');
  if (!data.days.length) {
    wrap.innerHTML = '<p class="empty-note">No busy time recorded in this range.</p>';
    return;
  }
  const head = `<tr><th>Date</th>${data.agentNames.map((n) => `<th class="num">${escapeHtml(n)}</th>`).join('')}${data.agentNames.length > 1 ? '<th class="num">All agents</th>' : ''}</tr>`;
  const body = data.days.map((d) =>
    `<tr><td>${escapeHtml(d.label)}</td>${data.agentNames.map((n) => {
      const v = d.perAgent[n];
      return `<td class="num${v > 0 ? '' : ' zero'}">${formatBusyDuration(v)}</td>`;
    }).join('')}${data.agentNames.length > 1 ? `<td class="num">${formatBusyDuration(d.total)}</td>` : ''}</tr>`
  ).join('');
  wrap.innerHTML = `<table class="busy-table"><thead>${head}</thead><tbody>${body}</tbody></table>`;
}

function busyExportHeader() {
  return ['Date', ...lastBusyData.agentNames, ...(lastBusyData.agentNames.length > 1 ? ['All agents'] : [])];
}
function busyExportRows() {
  return lastBusyData.days.map((d) => [
    d.key,
    ...lastBusyData.agentNames.map((n) => formatBusyDuration(d.perAgent[n]).replace('—', '0m')),
    ...(lastBusyData.agentNames.length > 1 ? [formatBusyDuration(d.total)] : []),
  ]);
}

document.getElementById('btn-export-busy-csv').addEventListener('click', () => {
  if (!lastBusyData.days.length) { alert('No busy time to export in this range.'); return; }
  downloadCsv(`agent-busy-time-${exportDateStamp()}.csv`, busyExportHeader(), busyExportRows());
});
document.getElementById('btn-export-busy-pdf').addEventListener('click', () => {
  if (!lastBusyData.days.length) { alert('No busy time to export in this range.'); return; }
  exportPrintReport({
    title: 'Agent Busy Time per Day',
    subtitle: `Date range: ${lastPerfRangeLabel} · Generated ${new Date().toLocaleString()}`,
    headerRow: busyExportHeader(),
    dataRows: busyExportRows(),
  });
});

async function loadBusyStats(params) {
  try {
    const data = await api(`/api/admin/stats/busy?${params.toString()}`);
    lastBusyData = bucketBusyByDay(data.agents);
    renderBusyTable(lastBusyData);
  } catch (err) {
    if (err.status === 401) return;
    console.warn('Could not load agent busy-time stats:', err);
  }
}

/** Agent Performance page: fetches the calls-handled/rating charts and the agent-details table for whatever date range perf-filter-range is currently set to (all-time by default). */
async function loadPerformanceStats() {
  const { from, to } = resolvePerfDateRange();
  const params = new URLSearchParams();
  if (from !== null) params.set('from', from);
  if (to !== null) params.set('to', to);
  try {
    const data = await api(`/api/admin/stats?${params.toString()}`);
    document.getElementById('stats-note').textContent = data.note;
    renderStatsTable(data.agents);
    renderPerfCharts(data.agents);
    lastPerfStats = data.agents;
    lastPerfRangeLabel = perfRangeLabel();
  } catch (err) {
    if (err.status === 401) return; // the next refreshAll() tick will handle bouncing back to sign-in
    console.warn('Could not load agent performance stats:', err);
  }
  await loadBusyStats(params);
}

/** Fills the agent/kiosk filter <select>s from the endpoint's own filter option lists, preserving whatever the admin already had picked. */
function populateFilterOptions(filters) {
  const agentSel = document.getElementById('filter-agent');
  const kioskSel = document.getElementById('filter-kiosk');
  const prevAgent = agentSel.value;
  const prevKiosk = kioskSel.value;
  agentSel.innerHTML = '<option value="">All agents</option>' +
    filters.agents.map((a) => `<option value="${escapeHtml(a.value)}">${escapeHtml(a.label)}</option>`).join('');
  kioskSel.innerHTML = '<option value="">All kiosks</option>' +
    filters.kiosks.map((k) => `<option value="${escapeHtml(k)}">${escapeHtml(k)}</option>`).join('');
  if ([...agentSel.options].some((o) => o.value === prevAgent)) agentSel.value = prevAgent;
  if ([...kioskSel.options].some((o) => o.value === prevKiosk)) kioskSel.value = prevKiosk;
}

async function loadOverview() {
  const { from, to } = resolveDateRange();
  lastOverviewRange = { from, to };
  const agentId = document.getElementById('filter-agent').value;
  const kioskId = document.getElementById('filter-kiosk').value;
  const params = new URLSearchParams();
  if (from !== null) params.set('from', from);
  if (to !== null) params.set('to', to);
  if (agentId) params.set('agentId', agentId);
  if (kioskId) params.set('kioskId', kioskId);
  try {
    const data = await api(`/api/admin/stats/overview?${params.toString()}`);
    populateFilterOptions(data.filters);
    document.getElementById('ov-note').textContent = data.note;
    renderOverviewTiles(data.totals);
    lastOverviewEntries = data.entries;
    renderCallsChartFromCache();
    renderMissedCallsList(data.missed || []);
  } catch (err) {
    if (err.status === 401) return; // the next refreshAll() tick will handle bouncing back to sign-in
    console.warn('Could not load dashboard overview:', err);
  }
}

function renderOverviewTiles(t) {
  document.getElementById('ov-calls').textContent = t.calls;
  const notAnsweredEl = document.getElementById('ov-not-answered');
  notAnsweredEl.textContent = t.notAnswered ?? 0;
  notAnsweredEl.classList.toggle('stat-value-warning', Boolean(t.notAnswered));
  document.getElementById('ov-avg-talk').textContent = formatDuration(t.avgTalkSeconds);
  document.getElementById('ov-total-talk').textContent = formatDuration(t.totalTalkSeconds);
  document.getElementById('ov-hold').textContent = t.totalHoldCount ? `${formatDuration(t.totalHoldSeconds)} (${t.totalHoldCount}×)` : '0:00';
  document.getElementById('ov-rating').textContent = t.ratingCount ? `${starGlyphs(t.avgRating)} ${t.avgRating.toFixed(1)}` : '—';
}

function missedCallOutcomeLabel(outcome) {
  if (outcome === 'guest-cancelled') return 'Guest gave up waiting';
  if (outcome === 'guest-disconnected') return 'Guest disconnected';
  return outcome || 'Not answered';
}

function renderMissedCallsList(missed) {
  const el = document.getElementById('missed-calls-list');
  if (!missed.length) {
    el.innerHTML = '<p class="empty-note">No missed calls in this range.</p>';
    return;
  }
  el.innerHTML = '';
  missed.forEach((m) => {
    const when = new Date(m.queuedAt).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' });
    const waited = formatDuration(Math.max(0, Math.round((m.endedAt - m.queuedAt) / 1000)));
    const row = document.createElement('div');
    row.className = 'agent-call-row';
    row.innerHTML = `
      <div class="acr-top"><span>${escapeHtml(m.topic || 'General')}${m.kioskId ? ` · ${escapeHtml(m.kioskId)}` : ''}</span><span>${when}</span></div>
      <div>Waited ${waited} · ${escapeHtml(missedCallOutcomeLabel(m.outcome))}</div>
    `;
    el.appendChild(row);
  });
}

/** Groups filtered call entries into day or month buckets spanning the resolved range (zero-filled, so gaps show as gaps, not a shorter chart). Bucketing happens in the admin's own browser timezone — the server only filters, it doesn't guess a timezone. */
function bucketEntries(entries, groupBy, from, to) {
  const counts = new Map();
  for (const e of entries) {
    const d = new Date(e.answeredAt);
    const key = groupBy === 'month'
      ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
      : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    counts.set(key, (counts.get(key) || 0) + 1);
  }

  let start, end;
  if (Number.isFinite(from) && Number.isFinite(to)) {
    start = new Date(from);
    end = new Date(to);
  } else if (entries.length) {
    const times = entries.map((e) => e.answeredAt);
    start = new Date(Math.min(...times));
    end = new Date(Math.max(...times));
  } else {
    start = new Date();
    end = new Date();
  }

  const buckets = [];
  if (groupBy === 'month') {
    const cur = new Date(start.getFullYear(), start.getMonth(), 1);
    const endM = new Date(end.getFullYear(), end.getMonth(), 1);
    while (cur <= endM) {
      const key = `${cur.getFullYear()}-${String(cur.getMonth() + 1).padStart(2, '0')}`;
      buckets.push({ key, label: cur.toLocaleDateString(undefined, { month: 'short', year: '2-digit' }), value: counts.get(key) || 0 });
      cur.setMonth(cur.getMonth() + 1);
    }
  } else {
    const cur = new Date(start.getFullYear(), start.getMonth(), start.getDate());
    const endD = new Date(end.getFullYear(), end.getMonth(), end.getDate());
    while (cur <= endD) {
      const key = `${cur.getFullYear()}-${String(cur.getMonth() + 1).padStart(2, '0')}-${String(cur.getDate()).padStart(2, '0')}`;
      buckets.push({ key, label: cur.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }), value: counts.get(key) || 0 });
      cur.setDate(cur.getDate() + 1);
    }
  }
  return buckets;
}

/** Re-buckets and redraws the "Calls over time" chart from the last-fetched entries — no refetch needed just to switch Day/Month grouping. */
function renderCallsChartFromCache() {
  let groupBy = document.getElementById('filter-groupby').value;
  const { from, to } = lastOverviewRange;
  let buckets = bucketEntries(lastOverviewEntries, groupBy, from, to);
  const noteEl = document.getElementById('ov-chart-note');
  if (groupBy === 'day' && buckets.length > 120) {
    // A daily bar per day over a multi-month range is unreadable — fall back
    // to month buckets automatically rather than rendering 200+ slivers.
    groupBy = 'month';
    buckets = bucketEntries(lastOverviewEntries, groupBy, from, to);
    noteEl.textContent = 'Showing by month — the selected range is too wide for a daily view.';
  } else {
    noteEl.textContent = '';
  }
  renderColumnChart(document.getElementById('calls-chart'), buckets, {
    color: 'var(--accent)',
    valueFormat: (v) => `${v} call${v === 1 ? '' : 's'}`,
    ariaLabel: 'Calls over time',
    emptyText: 'No calls in this range.',
  });
}

// ---- Agent detail (full call history + recordings) ----

async function openAgentDetail(agentId) {
  const modal = document.getElementById('agent-detail-modal');
  document.getElementById('agent-detail-name').textContent = 'Loading…';
  document.getElementById('agent-detail-totals').innerHTML = '';
  document.getElementById('agent-detail-calls').innerHTML = '';
  lastAgentDetailData = null; // clear any previous agent's data so a failed load below can't leave its export buttons pointing at the wrong agent
  modal.classList.remove('hidden');
  try {
    // Opened only from the Agent Performance page (its table rows and chart
    // bars), so its own date-range filter applies here too — otherwise the
    // detail view's totals wouldn't match the row/bar the admin just clicked.
    const { from, to } = resolvePerfDateRange();
    const params = new URLSearchParams();
    if (from !== null) params.set('from', from);
    if (to !== null) params.set('to', to);
    const data = await api(`/api/admin/agents/${encodeURIComponent(agentId)}/detail?${params.toString()}`);
    renderAgentDetail(data);
  } catch (err) {
    document.getElementById('agent-detail-name').textContent = 'Could not load';
    document.getElementById('agent-detail-calls').innerHTML = `<p class="empty-note">${escapeHtml(err.message)}</p>`;
  }
}

function renderAgentDetail(data) {
  lastAgentDetailData = data; // feeds the modal's own Export CSV/PDF buttons — see the export section above
  document.getElementById('agent-detail-name').textContent = data.agent.name;

  const t = data.totals;
  const totalsEl = document.getElementById('agent-detail-totals');
  totalsEl.innerHTML = `
    <span><strong>${t.calls}</strong> call${t.calls === 1 ? '' : 's'}</span>
    <span>avg <strong>${formatDuration(t.avgTalkSeconds)}</strong></span>
    <span>total talk <strong>${formatDuration(t.totalTalkSeconds)}</strong></span>
    <span>hold time <strong>${formatDuration(t.totalHoldSeconds)}</strong>${t.totalHoldCount ? ` (${t.totalHoldCount}×)` : ''}</span>
    ${t.topKiosk ? `<span>mostly <strong>${escapeHtml(t.topKiosk)}</strong></span>` : ''}
    <span>rating ${t.ratingCount ? `<strong>${starGlyphs(t.avgRating)} ${t.avgRating.toFixed(1)}</strong> (${t.ratingCount})` : '<strong>no ratings yet</strong>'}</span>
  `;

  const callsEl = document.getElementById('agent-detail-calls');
  if (!data.calls.length) {
    callsEl.innerHTML = '<p class="empty-note">No calls yet.</p>';
    return;
  }
  callsEl.innerHTML = '';
  data.calls.forEach((c) => {
    const dur = Math.max(0, Math.round((c.endedAt - c.answeredAt) / 1000));
    const when = new Date(c.answeredAt).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' });
    const kioskPart = c.kioskId ? ` · ${escapeHtml(c.kioskId)}` : '';
    const holdPart = c.holdSeconds ? ` · on hold ${formatDuration(c.holdSeconds)}` : '';
    const notesPart = c.notes ? `<div class="acr-notes">"${escapeHtml(c.notes)}"</div>` : '';
    const recordingPart = c.recording
      ? (c.recording.missing
          ? `<div class="agent-call-recording agent-call-recording-missing">Recording no longer available</div>`
          : `<div class="agent-call-recording"><a href="${escapeHtml(c.recording.url)}" target="_blank" rel="noopener">▶ Play recording</a><span class="rec-size">${formatBytes(c.recording.bytes)}</span></div>`)
      : '';
    const ratingPart = c.rating
      ? `<div class="agent-call-rating"><span class="acr-stars">${starGlyphs(c.rating.stars)}</span>${c.rating.guestName ? ` <span class="acr-rater">— ${escapeHtml(c.rating.guestName)}</span>` : ''}${c.rating.remarks ? `<div class="acr-notes">"${escapeHtml(c.rating.remarks)}"</div>` : ''}</div>`
      : '';
    const row = document.createElement('div');
    row.className = 'agent-call-row';
    row.innerHTML = `
      <div class="acr-top"><span>${escapeHtml(c.topic)}${kioskPart}</span><span>${when}</span></div>
      <div>${formatDuration(dur)}${holdPart}</div>
      ${notesPart}${recordingPart}${ratingPart}
    `;
    callsEl.appendChild(row);
  });
}

function formatBytes(n) {
  if (!n) return '';
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

document.getElementById('btn-close-agent-detail').addEventListener('click', () => {
  document.getElementById('agent-detail-modal').classList.add('hidden');
});
document.getElementById('agent-detail-modal').addEventListener('click', (e) => {
  if (e.target.id === 'agent-detail-modal') e.currentTarget.classList.add('hidden');
});

// ---- Video call configuration (max hold duration) ----

async function loadHoldConfig() {
  try {
    const data = await api('/api/admin/config');
    document.getElementById('hold-config-max-seconds').value = data.config.maxHoldSeconds;
    document.getElementById('hold-config-max-seconds').min = data.min;
    document.getElementById('hold-config-max-seconds').max = data.max;
    updateHoldConfigPreview();
  } catch { /* leave the field blank rather than interrupting the dashboard load */ }
}

function updateHoldConfigPreview() {
  const val = Number(document.getElementById('hold-config-max-seconds').value);
  const preview = document.getElementById('hold-config-preview');
  if (!Number.isFinite(val) || val <= 0) { preview.textContent = ''; return; }
  preview.textContent = `= ${formatDuration(val)}`;
}
document.getElementById('hold-config-max-seconds').addEventListener('input', updateHoldConfigPreview);

document.getElementById('hold-config-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errEl = document.getElementById('hold-config-error');
  const okEl = document.getElementById('hold-config-success');
  errEl.classList.add('hidden');
  okEl.classList.add('hidden');
  const maxHoldSeconds = Number(document.getElementById('hold-config-max-seconds').value);
  try {
    const result = await api('/api/admin/config', { method: 'POST', body: JSON.stringify({ maxHoldSeconds }) });
    warnIfNotPersisted(result);
    okEl.textContent = 'Saved. Applies to holds started from now on.';
    okEl.classList.remove('hidden');
    setTimeout(() => okEl.classList.add('hidden'), 2500);
  } catch (err) {
    errEl.textContent = err.message;
    errEl.classList.remove('hidden');
  }
});

function formatDuration(totalSeconds) {
  if (!totalSeconds) return '0:00';
  const m = Math.floor(totalSeconds / 60);
  const s = totalSeconds % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

// ---- Kiosk appearance (logo size) ----
// Shares the /api/admin/config GET/POST endpoints with the hold-duration
// form above — each form only sends the one field it owns, so saving one
// never touches the other (see server.js's POST /api/admin/config).

async function loadLogoSizeConfig() {
  try {
    const data = await api('/api/admin/config');
    const input = document.getElementById('logo-size-input');
    input.value = data.config.logoSizePx;
    input.min = data.minLogoSizePx;
    input.max = data.maxLogoSizePx;
    updateLogoSizePreview();
  } catch { /* leave the field blank rather than interrupting the dashboard load */ }
}

function updateLogoSizePreview() {
  const val = Number(document.getElementById('logo-size-input').value);
  const preview = document.getElementById('logo-size-preview');
  preview.textContent = Number.isFinite(val) && val > 0 ? `= ${val}px × ${val}px` : '';
}
document.getElementById('logo-size-input').addEventListener('input', updateLogoSizePreview);

document.getElementById('logo-size-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errEl = document.getElementById('logo-size-error');
  const okEl = document.getElementById('logo-size-success');
  errEl.classList.add('hidden');
  okEl.classList.add('hidden');
  const logoSizePx = Number(document.getElementById('logo-size-input').value);
  try {
    const result = await api('/api/admin/config', { method: 'POST', body: JSON.stringify({ logoSizePx }) });
    warnIfNotPersisted(result);
    okEl.textContent = 'Saved. Kiosks pick this up the next time they load or sign in.';
    okEl.classList.remove('hidden');
    setTimeout(() => okEl.classList.add('hidden'), 2500);
  } catch (err) {
    errEl.textContent = err.message;
    errEl.classList.remove('hidden');
  }
});

// ---- Languages (world-language catalog: which are enabled for tagging) ----
// The full ~180-language ISO catalog, each flagged enabled/disabled — kept
// separate from `availableLanguages` above (which is already scoped to just
// the enabled ones, for agent-tagging chips/checkboxes elsewhere on this
// page). This panel is where that enabled set actually gets edited.
let languageCatalog = [];
let languageCatalogDirty = false; // true once the admin has toggled something since the last load/save

function renderLanguageCatalog() {
  const box = document.getElementById('lang-catalog');
  const countEl = document.getElementById('lang-enabled-count');
  const query = document.getElementById('lang-search').value.trim().toLowerCase();
  const enabledCount = languageCatalog.filter((l) => l.enabled).length;
  countEl.textContent = `${enabledCount} language${enabledCount === 1 ? '' : 's'}`;

  const filtered = query
    ? languageCatalog.filter((l) => l.label.toLowerCase().includes(query) || l.code.toLowerCase().includes(query))
    : languageCatalog;

  if (!filtered.length) {
    box.innerHTML = '<p class="lang-catalog-empty">No languages match your search.</p>';
    return;
  }
  box.innerHTML = filtered.map((l) => {
    const isDefault = l.code === 'en';
    return `
      <label class="lang-catalog-item${isDefault ? ' is-default' : ''}">
        <input type="checkbox" data-code="${escapeHtml(l.code)}" ${l.enabled ? 'checked' : ''} ${isDefault ? 'disabled' : ''} />
        ${escapeHtml(l.label)}${isDefault ? ' <span class="lang-default-tag">(always on)</span>' : ''}
      </label>
    `;
  }).join('');
  box.querySelectorAll('input[type=checkbox]').forEach((cb) => {
    cb.addEventListener('change', () => {
      const entry = languageCatalog.find((l) => l.code === cb.dataset.code);
      if (entry) entry.enabled = cb.checked;
      languageCatalogDirty = true;
      const enabledNow = languageCatalog.filter((l) => l.enabled).length;
      countEl.textContent = `${enabledNow} language${enabledNow === 1 ? '' : 's'}`;
    });
  });
}

async function loadLanguageCatalog() {
  const box = document.getElementById('lang-catalog');
  try {
    const data = await api('/api/admin/languages');
    languageCatalog = data.languages;
    languageCatalogDirty = false;
    renderLanguageCatalog();
  } catch (err) {
    box.innerHTML = `<p class="lang-catalog-empty">Could not load the language list: ${escapeHtml(err.message)}</p>`;
  }
}

document.getElementById('lang-search').addEventListener('input', renderLanguageCatalog);

document.getElementById('btn-save-languages').addEventListener('click', async () => {
  const errEl = document.getElementById('lang-catalog-error');
  const okEl = document.getElementById('lang-catalog-success');
  errEl.classList.add('hidden');
  okEl.classList.add('hidden');
  if (!languageCatalogDirty) {
    okEl.textContent = 'Nothing to save.';
    okEl.classList.remove('hidden');
    setTimeout(() => okEl.classList.add('hidden'), 1800);
    return;
  }
  const enabled = languageCatalog.filter((l) => l.enabled).map((l) => l.code);
  const btn = document.getElementById('btn-save-languages');
  btn.disabled = true;
  try {
    const result = await api('/api/admin/languages', { method: 'POST', body: JSON.stringify({ enabled }) });
    languageCatalog = result.languages;
    languageCatalogDirty = false;
    warnIfNotPersisted(result);
    renderLanguageCatalog();
    okEl.textContent = 'Saved. Agent-tagging and the kiosk picker now reflect this list.';
    okEl.classList.remove('hidden');
    setTimeout(() => okEl.classList.add('hidden'), 2500);
    // The agent-tagging chips and Add Agent checkboxes elsewhere on this page
    // read from `availableLanguages` (the enabled subset via /api/call-config)
    // — refresh that and re-render so they don't keep offering a language
    // that was just turned off, or miss one that was just turned on.
    try {
      const cfg = await (await fetch('/api/call-config')).json();
      if (Array.isArray(cfg.allLanguages) && cfg.allLanguages.length) availableLanguages = cfg.allLanguages;
      renderAddAgentLanguageOptions();
      refreshAll();
    } catch { /* non-fatal — the next scheduled refresh/page load will pick it up */ }
  } catch (err) {
    errEl.textContent = err.message;
    errEl.classList.remove('hidden');
  } finally {
    btn.disabled = false;
  }
});

// ---- Storage (R2 usage, or local recordings-disk usage as a fallback) ----

function formatStorageBytes(n) {
  if (!Number.isFinite(n)) return '—';
  const GB = 1024 ** 3, MB = 1024 ** 2, KB = 1024;
  if (n >= GB) return `${(n / GB).toFixed(2)} GB`;
  if (n >= MB) return `${(n / MB).toFixed(1)} MB`;
  if (n >= KB) return `${Math.round(n / KB)} KB`;
  return `${n} B`;
}

async function loadStorage() {
  const panel = document.getElementById('storage-panel');
  panel.innerHTML = '<p class="sub-tight">Loading…</p>';
  let data;
  try {
    data = await api('/api/admin/storage');
  } catch (err) {
    panel.innerHTML = `<p class="storage-error">Couldn't load storage usage: ${escapeHtml(err.message)}</p>`;
    return;
  }
  panel.innerHTML = renderStoragePanel(data);
}

function renderStoragePanel(data) {
  if (data.error) {
    const hint = data.backend === 'r2'
      ? 'Check that the R2 API token has permission to list objects in this bucket.'
      : '';
    return (
      `<p class="storage-error">Couldn't read usage from ${data.backend === 'r2' ? 'Cloudflare R2' : 'local disk'}: ${escapeHtml(data.error)}</p>` +
      (hint ? `<p class="storage-meta">${hint}</p>` : '')
    );
  }

  const used = formatStorageBytes(data.bytesUsed);
  const objectWord = data.objectCount === 1 ? 'recording' : 'recordings';

  if (data.backend === 'r2' && Number.isFinite(data.freeTierBytes) && data.freeTierBytes > 0) {
    const pct = Math.min(100, (data.bytesUsed / data.freeTierBytes) * 100);
    const severityClass = pct >= 90 ? 'danger' : pct >= 60 ? 'warning' : '';
    const freeTierLabel = formatStorageBytes(data.freeTierBytes);
    return (
      `<div class="storage-summary-row"><span class="storage-value">${used}</span><span class="storage-of">of ${freeTierLabel} free tier (${pct.toFixed(1)}%)</span></div>` +
      `<div class="storage-meter-track"><div class="storage-meter-fill ${severityClass}" style="width:${Math.max(2, pct)}%"></div></div>` +
      `<p class="storage-meta">${data.objectCount.toLocaleString()} ${objectWord} stored in Cloudflare R2.</p>` +
      `<p class="storage-meta">R2 doesn't cut you off past the free tier — it bills $0.015/GB-month beyond it. This meter is a reference point, not a hard limit.</p>`
    );
  }

  // Local disk fallback: no fixed capacity to meter against, so just report
  // what's there, plus a nudge that this disk doesn't survive a redeploy.
  return (
    `<div class="storage-summary-row"><span class="storage-value">${used}</span><span class="storage-of">on this server's local disk</span></div>` +
    `<p class="storage-meta">${data.objectCount.toLocaleString()} ${objectWord} stored locally.</p>` +
    `<p class="storage-meta">Local disk isn't persistent on Render — it's wiped on every restart or redeploy, and there's no fixed size to meter against. Configure Cloudflare R2 (see the README's "Call recordings" section) to keep recordings permanently and see real usage here.</p>`
  );
}

document.getElementById('btn-refresh-storage').addEventListener('click', loadStorage);

// ---- Add agent ----

/** (Re)draws the language checkboxes on the Add Agent form — called once availableLanguages loads, since the form exists before that fetch resolves. */
function renderAddAgentLanguageOptions() {
  const box = document.getElementById('new-agent-languages');
  if (!box) return;
  box.innerHTML = availableLanguages.map((l, i) => `
    <label class="lang-checkbox">
      <input type="checkbox" value="${escapeHtml(l.code)}" ${i === 0 ? 'checked' : ''} />
      ${escapeHtml(l.label)}
    </label>
  `).join('');
}
renderAddAgentLanguageOptions(); // draws the English-only fallback immediately; re-drawn once the real list loads above

document.getElementById('add-agent-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errEl = document.getElementById('add-agent-error');
  errEl.classList.add('hidden');
  const name = document.getElementById('new-agent-name').value.trim();
  const password = document.getElementById('new-agent-password').value.trim();
  const languages = [...document.querySelectorAll('#new-agent-languages input:checked')].map((el) => el.value);
  if (!name || !password) {
    errEl.textContent = 'Both name and password are required.';
    errEl.classList.remove('hidden');
    return;
  }
  if (!languages.length) {
    errEl.textContent = 'Pick at least one language.';
    errEl.classList.remove('hidden');
    return;
  }
  try {
    const result = await api('/api/admin/agents', { method: 'POST', body: JSON.stringify({ name, password, languages }) });
    document.getElementById('new-agent-name').value = '';
    document.getElementById('new-agent-password').value = '';
    renderAddAgentLanguageOptions();
    warnIfNotPersisted(result);
    refreshAll();
  } catch (err) {
    errEl.textContent = err.message;
    errEl.classList.remove('hidden');
  }
});

// ---- Add kiosk ----

document.getElementById('add-kiosk-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errEl = document.getElementById('add-kiosk-error');
  errEl.classList.add('hidden');
  const name = document.getElementById('new-kiosk-name').value.trim();
  const password = document.getElementById('new-kiosk-password').value.trim();
  if (!name || !password) {
    errEl.textContent = 'Both name and password are required.';
    errEl.classList.remove('hidden');
    return;
  }
  if (password.length < 8) {
    errEl.textContent = 'Password must be at least 8 characters.';
    errEl.classList.remove('hidden');
    return;
  }
  try {
    const result = await api('/api/admin/kiosks', { method: 'POST', body: JSON.stringify({ name, password }) });
    document.getElementById('new-kiosk-name').value = '';
    document.getElementById('new-kiosk-password').value = '';
    warnIfNotPersisted(result);
    refreshAll();
  } catch (err) {
    errEl.textContent = err.message;
    errEl.classList.remove('hidden');
  }
});

document.getElementById('add-kiosk-group-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errEl = document.getElementById('add-kiosk-group-error');
  errEl.classList.add('hidden');
  const name = document.getElementById('new-kiosk-group-name').value.trim();
  if (!name) {
    errEl.textContent = 'Name is required.';
    errEl.classList.remove('hidden');
    return;
  }
  try {
    const result = await api('/api/admin/kiosk-groups', { method: 'POST', body: JSON.stringify({ name }) });
    document.getElementById('new-kiosk-group-name').value = '';
    warnIfNotPersisted(result);
    refreshAll();
  } catch (err) {
    errEl.textContent = err.message;
    errEl.classList.remove('hidden');
  }
});

document.getElementById('add-admin-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errEl = document.getElementById('add-admin-error');
  errEl.classList.add('hidden');
  const name = document.getElementById('new-admin-name').value.trim();
  const password = document.getElementById('new-admin-password').value.trim();
  if (!name || !password) {
    errEl.textContent = 'Both name and password are required.';
    errEl.classList.remove('hidden');
    return;
  }
  if (password.length < 8) {
    errEl.textContent = 'Password must be at least 8 characters.';
    errEl.classList.remove('hidden');
    return;
  }
  try {
    const result = await api('/api/admin/admins', { method: 'POST', body: JSON.stringify({ name, password }) });
    document.getElementById('new-admin-name').value = '';
    document.getElementById('new-admin-password').value = '';
    warnIfNotPersisted(result);
    refreshAll();
  } catch (err) {
    errEl.textContent = err.message;
    errEl.classList.remove('hidden');
  }
});

// If persistent storage IS set up but this particular save didn't reach it
// (a transient Redis/network hiccup), say so — otherwise the admin has no
// way to know the change might not survive a restart.
function warnIfNotPersisted(result) {
  if (result && result.persistenceConfigured && result.persisted === false) {
    alert('Saved for now, but could not reach persistent storage — this change may be lost if the server restarts. Check the Upstash database and try again shortly.');
  }
}

// ---- Change admin password ----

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

document.getElementById('change-password-form').addEventListener('submit', async (e) => {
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
  try {
    const result = await api('/api/admin/change-password', {
      method: 'POST',
      body: JSON.stringify({ currentPassword, newPassword }),
    });
    adminPassword = newPassword; // keep this session authenticated under the new password
    sessionStorage.setItem(STORAGE_KEY, newPassword);
    warnIfNotPersisted(result);
    okEl.textContent = 'Password updated.';
    okEl.classList.remove('hidden');
    setTimeout(() => document.getElementById('change-password-modal').classList.add('hidden'), 1000);
  } catch (err) {
    errEl.textContent = err.message;
    errEl.classList.remove('hidden');
  }
});

// ---- Change agent/kiosk password ----
// One shared modal for both — unlike the admin's own password (the
// change-password-modal above), no current-password confirmation is
// needed here: the admin is resetting someone else's credential, not
// proving they know the old one.
let changePasswordTarget = null; // { kind: 'agent' | 'kiosk' | 'admin', id, name }

function openChangeUserPassword(kind, item) {
  changePasswordTarget = { kind, id: item.id, name: item.name };
  document.getElementById('cup-name').textContent = item.name;
  document.getElementById('cup-kind').textContent = kind === 'agent' ? 'agent' : kind === 'admin' ? 'admin' : 'kiosk';
  document.getElementById('cup-new').value = '';
  document.getElementById('cup-error').classList.add('hidden');
  document.getElementById('cup-success').classList.add('hidden');
  document.getElementById('change-user-password-modal').classList.remove('hidden');
}

document.getElementById('btn-cancel-user-password').addEventListener('click', () => {
  document.getElementById('change-user-password-modal').classList.add('hidden');
});

document.getElementById('change-user-password-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errEl = document.getElementById('cup-error');
  const okEl = document.getElementById('cup-success');
  errEl.classList.add('hidden');
  okEl.classList.add('hidden');
  const password = document.getElementById('cup-new').value.trim();
  if (!password || password.length < 8) {
    errEl.textContent = 'Password must be at least 8 characters.';
    errEl.classList.remove('hidden');
    return;
  }
  const { kind, id } = changePasswordTarget;
  const endpoint = kind === 'agent' ? `/api/admin/agents/${encodeURIComponent(id)}/password`
    : kind === 'admin' ? `/api/admin/admins/${encodeURIComponent(id)}/password`
    : `/api/admin/kiosks/${encodeURIComponent(id)}/password`;
  try {
    const result = await api(endpoint, { method: 'POST', body: JSON.stringify({ password }) });
    warnIfNotPersisted(result);
    // Resetting your OWN admin account this way (rather than through
    // "Change my password" in the topbar, which re-confirms the old one)
    // still needs to keep this session authenticated — otherwise the very
    // next request would 401 against the password just replaced.
    if (kind === 'admin' && id === currentAdminId) {
      adminPassword = password;
      sessionStorage.setItem(STORAGE_KEY, password);
    }
    okEl.textContent = kind === 'kiosk'
      ? 'Password updated. Any device signed in on this kiosk was signed out.'
      : 'Password updated.';
    okEl.classList.remove('hidden');
    refreshAll();
    setTimeout(() => document.getElementById('change-user-password-modal').classList.add('hidden'), 1200);
  } catch (err) {
    errEl.textContent = err.message;
    errEl.classList.remove('hidden');
  }
});

// ---- Kiosk group branding ----
// Reads a File into a data: URL for the branding upload endpoint, which
// takes base64 data URLs rather than multipart form data (this project has
// no multipart parser — see server.js's kiosk group branding endpoint
// comment).
function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error || new Error('Could not read file'));
    reader.readAsDataURL(file);
  });
}

let brandingGroupId = null;
let brandingPendingLogoDataUrl = null;
let brandingPendingBackgroundDataUrl = null;
let brandingRemoveLogo = false;
let brandingRemoveBackground = false;
// Whether uploaded logos/backgrounds will survive a restart (R2 configured)
// — refreshed on every refreshAll() from the kiosk-groups endpoint, shown
// in the branding editor so an admin knows before they upload.
let brandingPersistenceInfo = { persist: true, note: '' };

/** Shows the branding-persistence warning in the editor when R2 isn't configured (uploads would only live on local disk); hides it otherwise. */
function renderBrandingPersistenceNote() {
  const el = document.getElementById('kiosk-branding-persistence-note');
  if (brandingPersistenceInfo.persist === false) {
    el.textContent = brandingPersistenceInfo.note || "R2 isn't set up — custom logos and backgrounds won't survive a restart. See the README.";
    el.className = 'stats-note-warning';
  } else {
    el.classList.add('hidden');
  }
}

function openKioskBranding(group) {
  brandingGroupId = group.id;
  brandingPendingLogoDataUrl = null;
  brandingPendingBackgroundDataUrl = null;
  brandingRemoveLogo = false;
  brandingRemoveBackground = false;

  document.getElementById('kiosk-branding-name').textContent = group.name;
  document.getElementById('kiosk-branding-error').classList.add('hidden');
  document.getElementById('kiosk-branding-success').classList.add('hidden');
  renderBrandingPersistenceNote();

  const branding = group.branding || {};
  const accentHex = document.getElementById('kb-accent-hex');
  const accentPicker = document.getElementById('kb-accent-picker');
  accentHex.value = branding.accentColor || '';
  accentPicker.value = branding.accentColor || '#016fb7';

  document.getElementById('kb-logo-file').value = '';
  document.getElementById('kb-logo-preview').src = branding.logoUrl || 'branding/logo.svg';

  document.getElementById('kb-background-file').value = '';
  const bgPreview = document.getElementById('kb-background-preview');
  if (branding.backgroundUrl) {
    bgPreview.src = branding.backgroundUrl;
    bgPreview.classList.remove('hidden');
  } else {
    bgPreview.src = '';
    bgPreview.classList.add('hidden');
  }

  document.getElementById('kiosk-branding-modal').classList.remove('hidden');
}

document.getElementById('btn-close-kiosk-branding').addEventListener('click', () => {
  document.getElementById('kiosk-branding-modal').classList.add('hidden');
});

// Keep the color picker and the hex text field in sync with each other —
// either one can drive the value, matching how the rest of this app treats
// a single source of truth per field rather than a separate "apply" step.
document.getElementById('kb-accent-picker').addEventListener('input', (e) => {
  document.getElementById('kb-accent-hex').value = e.target.value;
});
document.getElementById('kb-accent-hex').addEventListener('input', (e) => {
  if (/^#[0-9a-fA-F]{6}$/.test(e.target.value)) {
    document.getElementById('kb-accent-picker').value = e.target.value;
  }
});
document.getElementById('kb-accent-clear').addEventListener('click', () => {
  document.getElementById('kb-accent-hex').value = '';
});

document.getElementById('kb-logo-file').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  try {
    brandingPendingLogoDataUrl = await readFileAsDataUrl(file);
    brandingRemoveLogo = false;
    document.getElementById('kb-logo-preview').src = brandingPendingLogoDataUrl;
  } catch (err) {
    alert('Could not read that file: ' + err.message);
  }
});
document.getElementById('kb-logo-clear').addEventListener('click', () => {
  brandingPendingLogoDataUrl = null;
  brandingRemoveLogo = true;
  document.getElementById('kb-logo-file').value = '';
  document.getElementById('kb-logo-preview').src = 'branding/logo.svg';
});

document.getElementById('kb-background-file').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  try {
    brandingPendingBackgroundDataUrl = await readFileAsDataUrl(file);
    brandingRemoveBackground = false;
    const preview = document.getElementById('kb-background-preview');
    preview.src = brandingPendingBackgroundDataUrl;
    preview.classList.remove('hidden');
  } catch (err) {
    alert('Could not read that file: ' + err.message);
  }
});
document.getElementById('kb-background-clear').addEventListener('click', () => {
  brandingPendingBackgroundDataUrl = null;
  brandingRemoveBackground = true;
  document.getElementById('kb-background-file').value = '';
  const preview = document.getElementById('kb-background-preview');
  preview.src = '';
  preview.classList.add('hidden');
});

document.getElementById('btn-save-kiosk-branding').addEventListener('click', async () => {
  const errEl = document.getElementById('kiosk-branding-error');
  const okEl = document.getElementById('kiosk-branding-success');
  errEl.classList.add('hidden');
  okEl.classList.add('hidden');

  const accentColor = document.getElementById('kb-accent-hex').value.trim();
  if (accentColor && !/^#[0-9a-fA-F]{6}$/.test(accentColor)) {
    errEl.textContent = 'Accent color must be a hex code like #016FB7.';
    errEl.classList.remove('hidden');
    return;
  }

  const payload = { accentColor };
  if (brandingRemoveLogo) payload.removeLogo = true;
  else if (brandingPendingLogoDataUrl) payload.logo = { dataUrl: brandingPendingLogoDataUrl };
  if (brandingRemoveBackground) payload.removeBackground = true;
  else if (brandingPendingBackgroundDataUrl) payload.background = { dataUrl: brandingPendingBackgroundDataUrl };

  const btn = document.getElementById('btn-save-kiosk-branding');
  btn.disabled = true;
  try {
    const result = await api(`/api/admin/kiosk-groups/${encodeURIComponent(brandingGroupId)}/branding`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    warnIfNotPersisted(result);
    brandingPendingLogoDataUrl = null;
    brandingPendingBackgroundDataUrl = null;
    brandingRemoveLogo = false;
    brandingRemoveBackground = false;
    okEl.textContent = 'Branding saved.';
    okEl.classList.remove('hidden');
    refreshAll();
  } catch (err) {
    errEl.textContent = err.message;
    errEl.classList.remove('hidden');
  } finally {
    btn.disabled = false;
  }
});

// ---- Restore a session after a page refresh, if one was saved ----

const storedAdminPassword = sessionStorage.getItem(STORAGE_KEY);
if (storedAdminPassword) {
  setLoginBusy(true);
  attemptLogin(storedAdminPassword, { silent: true });
} else {
  showScreen('screen-login');
}


// ---- Live agent status + Agent Status chart ----
// Dashboard: "Agents right now" (live). Agent Performance: busy-time tiles and
// the 7-day "Agent Status" chart — today is live, past days are the server's
// end-of-day snapshots (see /api/admin/agent-status/history).

const STATUS_COLORS = { online: '#22c55e', busy: '#f6c76a', offline: '#8493b0' };
const STATUS_LABELS = { online: 'Online', busy: 'Busy', offline: 'Offline' };
let liveStatus = null;          // last /agent-status/live response
let statusHistory = { snapshotAt: '23:59', days: [] };
let statusPage = 0;             // 0 = the 7 days ending today; 1 = the 7 before that, …
let statusSelected = null;      // { day, status } of the bar whose detail window is open
let lastStatusDays = [];        // the 7 days currently drawn (for export)

function localMidnight(d = new Date()) { return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime(); }
function dayKeyOf(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function fmtClock(ms) { return new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }); }
function fmtElapsed(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return h ? `${h}h ${String(m).padStart(2, '0')}m` : `${m}m`;
}
function fmtCallTimer(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
function sinceText(a) {
  if (a.onCall) return `On a call${a.callKioskId ? ' · ' + a.callKioskId : ''} · ${fmtCallTimer(Date.now() - (a.callSince || Date.now()))}`;
  if (!a.since) return a.status === 'offline' ? 'Not signed in this server run' : '—';
  if (a.status === 'offline') return `Signed out ${new Date(a.since).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`;
  return `${STATUS_LABELS[a.status]} for ${fmtElapsed(Date.now() - a.since)} (since ${fmtClock(a.since)})`;
}
function avatarHtml(a, size) {
  try { return window.VFDAvatar ? VFDAvatar.html(a.avatar, { size, name: a.name }) : ''; } catch { return ''; }
}

async function loadLiveStatus() {
  try {
    const [live, hist] = await Promise.all([
      api(`/api/admin/agent-status/live?dayStart=${localMidnight()}`),
      api('/api/admin/agent-status/history'),
    ]);
    liveStatus = live;
    statusHistory = hist;
    renderLiveStatus();
    renderBusyKpis();
    renderStatusChart();
  } catch { /* the next poll retries */ }
}

function renderLiveStatus() {
  const c = liveStatus && liveStatus.counts;
  if (!c) return;
  const tiles = [
    ['online', 'Online', c.online, 'Signed in and set to Online'],
    ['busy', 'Busy', c.busy, 'Signed in and set to Busy'],
    ['call', 'On a call', c.onCall, 'Counted separately'],
    ['offline', 'Offline', c.offline, 'Signed out'],
  ];
  const host = document.getElementById('live-counts');
  const focused = host.contains(document.activeElement) ? document.activeElement.dataset.live : null;
  host.innerHTML = tiles.map(([k, label, v, note]) =>
    `<button type="button" class="live-count" data-live="${k}" aria-haspopup="dialog"><span class="live-count-label"><span class="live-count-dot" style="background:${k === 'call' ? '#7aa2ff' : STATUS_COLORS[k]}"></span>${label}</span><span class="live-count-value">${v}</span><span class="live-count-note">${note}</span></button>`).join('');
  if (focused) host.querySelector(`[data-live="${focused}"]`)?.focus();
  renderLiveList(); // keeps an open pop-up current
}

let liveListKind = null; // 'online' | 'busy' | 'call' | 'offline' while the pop-up is open

function renderLiveList() {
  if (!liveListKind || !liveStatus) return;
  const label = liveListKind === 'call' ? 'On a call' : STATUS_LABELS[liveListKind];
  const list = liveStatus.agents.filter((a) => (liveListKind === 'call' ? a.onCall : a.status === liveListKind));
  document.getElementById('live-list-title').textContent = `${label} · ${list.length} agent${list.length === 1 ? '' : 's'}`;
  const rows = list.map((a) => `<tr>
    <td><div class="live-agent">${avatarHtml(a, 36)}<span>${escapeHtml(a.name)}</span></div></td>
    <td><span class="status-pill ${a.status}">${STATUS_LABELS[a.status]}</span>${a.onCall ? '<span class="call-chip">On a call</span>' : ''}</td>
    <td class="live-since">${escapeHtml(sinceText(a))}</td>
    <td class="num"><strong>${escapeHtml(formatBusyDuration(a.busyTodaySeconds))}</strong></td></tr>`).join('');
  document.getElementById('live-list-rows').innerHTML = list.length
    ? `<table class="live-table"><thead><tr><th>Agent</th><th>Status</th><th>In this status</th><th class="num">Busy today</th></tr></thead><tbody>${rows}</tbody></table>`
    : '<p class="stats-hint">No agents in this status right now.</p>';
}

function closeLiveList() {
  const kind = liveListKind;
  liveListKind = null;
  document.getElementById('live-list-modal').classList.add('hidden');
  if (kind) document.querySelector(`#live-counts [data-live="${kind}"]`)?.focus();
}
document.getElementById('live-counts').addEventListener('click', (e) => {
  const tile = e.target.closest('[data-live]');
  if (!tile) return;
  liveListKind = tile.dataset.live;
  renderLiveList();
  document.getElementById('live-list-modal').classList.remove('hidden');
  document.getElementById('btn-close-live-list').focus();
});
document.getElementById('btn-close-live-list').addEventListener('click', closeLiveList);
document.getElementById('live-list-modal').addEventListener('click', (e) => { if (e.target.id === 'live-list-modal') closeLiveList(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && liveListKind) closeLiveList(); });

function renderBusyKpis() {
  if (!liveStatus) return;
  const ag = liveStatus.agents;
  const total = ag.reduce((n, a) => n + a.busyTodaySeconds, 0);
  document.getElementById('busy-kpi-total').textContent = formatBusyDuration(total);
  document.getElementById('busy-kpi-avg').textContent = ag.length ? formatBusyDuration(total / ag.length) : '—';
  const top = ag.slice().sort((x, y) => y.busyTodaySeconds - x.busyTodaySeconds)[0];
  document.getElementById('busy-kpi-top').textContent = top && top.busyTodaySeconds > 0 ? top.name : '—';
  document.getElementById('busy-kpi-top-label').textContent = top && top.busyTodaySeconds > 0 ? `Busiest today · ${formatBusyDuration(top.busyTodaySeconds)}` : 'Busiest today';
}

/** One entry per calendar day for the visible page: {key, date, today, counts|null, agents:{online:[],busy:[],offline:[]}|null}. */
function statusDaysForPage() {
  const todayMid = localMidnight();
  const out = [];
  for (let i = 6; i >= 0; i--) {
    const d = new Date(todayMid);
    d.setDate(d.getDate() - i - statusPage * 7);
    const key = dayKeyOf(d.getTime());
    const entry = { key, date: d, today: statusPage === 0 && i === 0, agents: null };
    if (entry.today) {
      if (liveStatus) {
        entry.agents = { online: [], busy: [], offline: [] };
        liveStatus.agents.forEach((a) => entry.agents[a.status].push({ name: a.name, status: a.status, since: a.since, onCall: a.onCall, id: a.id }));
      }
    } else {
      const snap = statusHistory.days.find((s) => s.day === key);
      if (snap) {
        entry.agents = { online: [], busy: [], offline: [] };
        snap.agents.forEach((a) => (entry.agents[a.status] || entry.agents.offline).push({ name: a.name, status: a.status, id: a.id }));
      }
    }
    entry.counts = entry.agents ? { online: entry.agents.online.length, busy: entry.agents.busy.length, offline: entry.agents.offline.length } : null;
    out.push(entry);
  }
  return out;
}

function dayLabel(e) {
  return e.date.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
}

function renderStatusChart() {
  const host = document.getElementById('agent-status-chart');
  if (!host) return;
  document.getElementById('status-snapshot-at').textContent = statusHistory.snapshotAt || '23:59';
  const days = statusDaysForPage();
  lastStatusDays = days;
  let max = 4;
  days.forEach((d) => { if (d.counts) max = Math.max(max, d.counts.online, d.counts.busy, d.counts.offline); });
  if (max % 2) max += 1;
  const ticks = [max, max / 2, 0];
  const keys = ['online', 'busy', 'offline'];
  const groups = days.map((d) => {
    if (!d.counts) return `<div class="as-group"><span class="as-nodata">No data</span></div>`;
    return `<div class="as-group">${keys.map((k) => {
      const sel = statusSelected && statusSelected.day === d.key && statusSelected.status === k;
      const h = (d.counts[k] / max) * 100;
      return `<button type="button" class="as-bar-btn" data-day="${d.key}" data-status="${k}" aria-pressed="${sel}" aria-label="${dayLabel(d)}: ${d.counts[k]} ${STATUS_LABELS[k]}"><span class="as-bar" style="height:${h}%;background:${STATUS_COLORS[k]}"><span class="as-bar-val">${d.counts[k]}</span></span></button>`;
    }).join('')}</div>`;
  }).join('');
  const labels = days.map((d) => `<div class="as-label"><strong>${d.date.toLocaleDateString([], { weekday: 'short' })}${d.today ? ' · Today' : ''}</strong>${d.date.toLocaleDateString([], { month: 'short', day: 'numeric' })}</div>`).join('');
  host.innerHTML = `<div class="as-yaxis">${ticks.map((t) => `<span>${t}</span>`).join('')}</div>
    <div class="as-scroll"><div class="as-inner">
      <div class="as-grid"><div></div><div></div><div></div></div>
      <div class="as-groups${statusSelected ? ' has-selection' : ''}">${groups}</div>
      <div class="as-labels">${labels}</div>
    </div></div>`;
  const first = days[0], last = days[days.length - 1];
  document.getElementById('status-range-label').textContent = `${first.date.toLocaleDateString([], { month: 'short', day: 'numeric' })} – ${last.date.toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' })}`;
  const oldestSnap = statusHistory.days.length ? statusHistory.days[0].day : null;
  const olderStart = new Date(localMidnight());
  olderStart.setDate(olderStart.getDate() - 6 - (statusPage + 1) * 7);
  const olderEnd = new Date(localMidnight());
  olderEnd.setDate(olderEnd.getDate() - (statusPage + 1) * 7);
  // Older is possible while some snapshot exists on/before the end of the next-older week.
  document.getElementById('btn-status-older').disabled = !(oldestSnap && oldestSnap <= dayKeyOf(olderEnd.getTime()));
  document.getElementById('btn-status-newer').disabled = statusPage === 0;
}

document.getElementById('agent-status-chart').addEventListener('click', (e) => {
  const btn = e.target.closest('.as-bar-btn');
  if (btn) openStatusDetail(btn.dataset.day, btn.dataset.status);
});
document.getElementById('btn-status-older').addEventListener('click', () => { statusPage += 1; renderStatusChart(); });
document.getElementById('btn-status-newer').addEventListener('click', () => { statusPage = Math.max(0, statusPage - 1); renderStatusChart(); });

let statusDetailRows = []; // [[agent, status, detail, busy]]
let statusDetailTitle = '';

async function openStatusDetail(dayKey, status) {
  const day = lastStatusDays.find((d) => d.key === dayKey);
  if (!day || !day.agents) return;
  statusSelected = { day: dayKey, status };
  renderStatusChart();
  const list = day.agents[status];
  statusDetailTitle = `${STATUS_LABELS[status]} agents · ${dayLabel(day)}${day.today ? ' (live)' : ' (end of day)'}`;
  document.getElementById('agent-status-detail-title').textContent = `${STATUS_LABELS[status]} · ${list.length} agent${list.length === 1 ? '' : 's'}`;
  document.getElementById('agent-status-detail-sub').textContent = day.today
    ? `${dayLabel(day)} · live right now`
    : `${dayLabel(day)} · end-of-day count (${statusHistory.snapshotAt})`;
  const box = document.getElementById('agent-status-detail-rows');
  box.innerHTML = '<p class="stats-hint">Loading…</p>';
  document.getElementById('agent-status-modal').classList.remove('hidden');
  let busyBy = {};
  try {
    const from = day.date.getTime();
    const to = new Date(day.date.getFullYear(), day.date.getMonth(), day.date.getDate() + 1).getTime();
    const data = await api(`/api/admin/stats/busy?from=${from}&to=${to}`);
    data.agents.forEach((a) => { busyBy[a.agentId] = a.stretches.reduce((n, s) => n + (s.endedAt - s.startedAt) / 1000, 0); });
  } catch { /* busy column stays blank */ }
  const live = day.today && liveStatus ? Object.fromEntries(liveStatus.agents.map((a) => [a.id, a])) : {};
  statusDetailRows = list.map((a) => {
    const l = live[a.id];
    const detail = l ? sinceText(l) : 'End-of-day status';
    return [a.name, STATUS_LABELS[status], detail, formatBusyDuration(busyBy[a.id] || 0)];
  });
  box.innerHTML = statusDetailRows.length
    ? `<table class="live-table"><thead><tr><th>Agent</th><th>Status</th><th>${day.today ? 'In this status' : 'Note'}</th><th class="num">Busy that day</th></tr></thead><tbody>${statusDetailRows.map((r) => `<tr><td><strong>${escapeHtml(r[0])}</strong></td><td><span class="status-pill ${status}">${r[1]}</span></td><td class="live-since">${escapeHtml(r[2])}</td><td class="num">${escapeHtml(r[3])}</td></tr>`).join('')}</tbody></table>`
    : '<p class="stats-hint">No agents in this status.</p>';
}

function closeStatusDetail() {
  document.getElementById('agent-status-modal').classList.add('hidden');
  statusSelected = null;
  renderStatusChart();
}
document.getElementById('btn-close-agent-status').addEventListener('click', closeStatusDetail);
document.getElementById('agent-status-modal').addEventListener('click', (e) => { if (e.target.id === 'agent-status-modal') closeStatusDetail(); });
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !document.getElementById('agent-status-modal').classList.contains('hidden')) closeStatusDetail();
});

const STATUS_DETAIL_HEADER = ['Agent', 'Status', 'Detail', 'Busy that day'];
document.getElementById('btn-export-status-detail-csv').addEventListener('click', () => {
  downloadCsv(`agent-status-${slugifyForFilename(statusDetailTitle)}-${exportDateStamp()}.csv`, STATUS_DETAIL_HEADER, statusDetailRows);
});
document.getElementById('btn-export-status-detail-pdf').addEventListener('click', () => {
  exportPrintReport({ title: statusDetailTitle, subtitle: `Generated ${new Date().toLocaleString()}`, headerRow: STATUS_DETAIL_HEADER, dataRows: statusDetailRows });
});

function statusChartExportRows() {
  return lastStatusDays.map((d) => d.counts
    ? [dayKeyOf(d.date.getTime()), d.today ? 'Live' : 'End of day', d.counts.online, d.counts.busy, d.counts.offline,
       d.agents.online.map((a) => a.name).join('; '), d.agents.busy.map((a) => a.name).join('; '), d.agents.offline.map((a) => a.name).join('; ')]
    : [dayKeyOf(d.date.getTime()), 'No data', '', '', '', '', '', '']);
}
const STATUS_CHART_HEADER = ['Date', 'Basis', 'Online', 'Busy', 'Offline', 'Online agents', 'Busy agents', 'Offline agents'];
document.getElementById('btn-export-status-csv').addEventListener('click', () => {
  downloadCsv(`agent-status-${exportDateStamp()}.csv`, STATUS_CHART_HEADER, statusChartExportRows());
});
document.getElementById('btn-export-status-pdf').addEventListener('click', () => {
  const l = document.getElementById('status-range-label').textContent;
  exportPrintReport({ title: 'Agent Status', subtitle: `${l} · past days show end-of-day counts`, headerRow: STATUS_CHART_HEADER, dataRows: statusChartExportRows() });
});


// ---- Formatting editors (privacy notice, footer pop-up texts) ----
function richEditor(id) { const t = document.getElementById(id); return t._rte || RichText.attach(t); }
function richVal(id) { return richEditor(id).getValue(); }
function richSet(id, value) { richEditor(id).setValue(value || ''); }
['consent-body', 'footer-privacy-body', 'footer-terms-body'].forEach((id) => richEditor(id));

// ---- Kiosk footer ----
document.getElementById('footer-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errEl = document.getElementById('footer-error');
  const okEl = document.getElementById('footer-success');
  errEl.classList.add('hidden');
  okEl.classList.add('hidden');
  const v = (id) => document.getElementById(id).value;
  const body = {
    footerEnabled: document.getElementById('footer-enabled').checked,
    footerTagline: v('footer-tagline'),
    footerPrivacyLabel: v('footer-privacy-label'),
    footerPrivacyBody: richVal('footer-privacy-body'),
    footerTermsLabel: v('footer-terms-label'),
    footerTermsBody: richVal('footer-terms-body'),
    footerCopyright: v('footer-copyright'),
  };
  try {
    const result = await api('/api/admin/config', { method: 'POST', body: JSON.stringify(body) });
    warnIfNotPersisted(result);
    okEl.textContent = 'Saved.';
    okEl.classList.remove('hidden');
    setTimeout(() => okEl.classList.add('hidden'), 3500);
  } catch (err) {
    errEl.textContent = err.message;
    errEl.classList.remove('hidden');
  }
});

// ---- Privacy notice & consent ----
document.getElementById('consent-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errEl = document.getElementById('consent-error');
  const okEl = document.getElementById('consent-success');
  errEl.classList.add('hidden');
  okEl.classList.add('hidden');
  const body = {
    consentEnabled: document.getElementById('consent-enabled').checked,
    consentTitle: document.getElementById('consent-title').value,
    consentIntro: document.getElementById('consent-intro').value,
    consentBody: richVal('consent-body'),
    consentAgreeLabel: document.getElementById('consent-agree-label').value,
    consentDeclineLabel: document.getElementById('consent-decline-label').value,
  };
  try {
    const result = await api('/api/admin/config', { method: 'POST', body: JSON.stringify(body) });
    warnIfNotPersisted(result);
    okEl.textContent = 'Saved.';
    okEl.classList.remove('hidden');
    setTimeout(() => okEl.classList.add('hidden'), 3500);
  } catch (err) {
    errEl.textContent = err.message;
    errEl.classList.remove('hidden');
  }
});

// ---- Kiosk chat preset messages ----
const MAX_PRESETS = 6;
function renderPresetRows(values) {
  const list = document.getElementById('kchat-presets-list');
  list.textContent = '';
  values.forEach((value) => addPresetRow(value));
  updatePresetControls();
}
function addPresetRow(value) {
  const list = document.getElementById('kchat-presets-list');
  const row = document.createElement('div');
  row.className = 'preset-row';
  row.style.cssText = 'display: flex; gap: 6px; align-items: center; margin-top: 8px;';
  const input = document.createElement('input');
  input.type = 'text'; input.maxLength = 80; input.value = value || '';
  input.setAttribute('aria-label', 'Preset message');
  input.style.cssText = 'flex: 1; min-width: 220px;';
  const mk = (label, title, fn) => {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'btn'; b.textContent = label; b.title = title; b.setAttribute('aria-label', title);
    b.addEventListener('click', fn);
    return b;
  };
  row.append(
    input,
    mk('Up', 'Move up', () => { if (row.previousElementSibling) row.parentNode.insertBefore(row, row.previousElementSibling); updatePresetControls(); }),
    mk('Down', 'Move down', () => { if (row.nextElementSibling) row.parentNode.insertBefore(row.nextElementSibling, row); updatePresetControls(); }),
    mk('Remove', 'Remove', () => { row.remove(); updatePresetControls(); })
  );
  list.appendChild(row);
}
function updatePresetControls() {
  const rows = document.querySelectorAll('#kchat-presets-list .preset-row');
  document.getElementById('kchat-presets-add').disabled = rows.length >= MAX_PRESETS;
  rows.forEach((r, i) => {
    const [, up, down] = r.querySelectorAll('button');
    up.disabled = i === 0;
    down.disabled = i === rows.length - 1;
  });
}
function readPresetRows() {
  return Array.from(document.querySelectorAll('#kchat-presets-list input')).map((i) => i.value.trim()).filter(Boolean);
}
document.getElementById('kchat-presets-add').addEventListener('click', () => {
  addPresetRow('');
  updatePresetControls();
  const inputs = document.querySelectorAll('#kchat-presets-list input');
  inputs[inputs.length - 1].focus();
});

// ---- Kiosk chat provider ----
function syncKioskChatUrlRow() {
  document.getElementById('kiosk-chat-url-row').style.display = document.getElementById('kiosk-chat-external').checked ? '' : 'none';
}
document.querySelectorAll('input[name="kiosk-chat-provider"]').forEach((r) => r.addEventListener('change', syncKioskChatUrlRow));
document.getElementById('kiosk-chat-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errEl = document.getElementById('kiosk-chat-error');
  const okEl = document.getElementById('kiosk-chat-success');
  errEl.classList.add('hidden');
  okEl.classList.add('hidden');
  const kioskChatProvider = document.getElementById('kiosk-chat-external').checked ? 'external' : 'builtin';
  const kioskChatScriptUrl = document.getElementById('kiosk-chat-url').value.trim();
  const kioskChatPresets = readPresetRows();
  try {
    const result = await api('/api/admin/config', { method: 'POST', body: JSON.stringify({ kioskChatProvider, kioskChatScriptUrl, kioskChatPresets }) });
    warnIfNotPersisted(result);
    okEl.textContent = 'Saved. Kiosks will switch within a minute.';
    okEl.classList.remove('hidden');
    setTimeout(() => okEl.classList.add('hidden'), 3500);
  } catch (err) {
    errEl.textContent = err.message;
    errEl.classList.remove('hidden');
  }
});

// ---- Recordings: quality and automatic deletion ----
async function loadRecordingConfig() {
  try {
    const data = await api('/api/admin/config');
    document.getElementById('recording-quality-select').value = data.config.recordingQuality || 'standard';
    document.getElementById('recording-retention-input').value = data.config.recordingRetentionDays ?? 30;
    document.getElementById('agents-can-play-input').checked = data.config.agentsCanPlayRecordings === true;
    const cc = data.config;
    document.getElementById('footer-enabled').checked = cc.footerEnabled !== false;
    document.getElementById('footer-tagline').value = cc.footerTagline || '';
    document.getElementById('footer-privacy-label').value = cc.footerPrivacyLabel || '';
    richSet('footer-privacy-body', cc.footerPrivacyBody);
    document.getElementById('footer-terms-label').value = cc.footerTermsLabel || '';
    richSet('footer-terms-body', cc.footerTermsBody);
    document.getElementById('footer-copyright').value = cc.footerCopyright || '';
    document.getElementById('consent-enabled').checked = cc.consentEnabled !== false;
    document.getElementById('consent-title').value = cc.consentTitle || '';
    document.getElementById('consent-intro').value = cc.consentIntro || '';
    richSet('consent-body', cc.consentBody);
    document.getElementById('consent-agree-label').value = cc.consentAgreeLabel || '';
    document.getElementById('consent-decline-label').value = cc.consentDeclineLabel || '';
    renderPresetRows(Array.isArray(cc.kioskChatPresets) ? cc.kioskChatPresets : []);
    const ext = data.config.kioskChatProvider === 'external';
    document.getElementById('kiosk-chat-external').checked = ext;
    document.getElementById('kiosk-chat-builtin').checked = !ext;
    document.getElementById('kiosk-chat-url').value = data.config.kioskChatScriptUrl || '';
    syncKioskChatUrlRow();
  } catch { /* leave the fields as they are */ }
}

document.getElementById('recording-config-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errEl = document.getElementById('recording-config-error');
  const okEl = document.getElementById('recording-config-success');
  errEl.classList.add('hidden');
  okEl.classList.add('hidden');
  const recordingQuality = document.getElementById('recording-quality-select').value;
  const recordingRetentionDays = Number(document.getElementById('recording-retention-input').value);
  const agentsCanPlayRecordings = document.getElementById('agents-can-play-input').checked;
  try {
    const result = await api('/api/admin/config', { method: 'POST', body: JSON.stringify({ recordingQuality, recordingRetentionDays, agentsCanPlayRecordings }) });
    warnIfNotPersisted(result);
    okEl.textContent = recordingRetentionDays > 0
      ? `Saved. Recordings older than ${recordingRetentionDays} day(s) are being removed.`
      : 'Saved. Recordings are kept forever.';
    okEl.classList.remove('hidden');
    setTimeout(() => okEl.classList.add('hidden'), 3500);
  } catch (err) {
    errEl.textContent = err.message;
    errEl.classList.remove('hidden');
  }
});


// ---- Kiosk chat history -> text file ----
document.getElementById('btn-export-kchat-txt').addEventListener('click', async () => {
  const btn = document.getElementById('btn-export-kchat-txt');
  const msg = document.getElementById('kchat-export-msg');
  const fromV = document.getElementById('kchat-export-from').value;
  const toV = document.getElementById('kchat-export-to').value;
  const q = new URLSearchParams({ tz: String(-new Date().getTimezoneOffset()) });
  if (fromV) q.set('from', String(new Date(fromV + 'T00:00:00').getTime()));
  if (toV) q.set('to', String(new Date(toV + 'T23:59:59.999').getTime()));
  btn.disabled = true;
  msg.classList.add('hidden');
  try {
    const res = await fetch('/api/admin/kiosk-chats/export.txt?' + q.toString(), { headers: { 'X-Admin-Password': adminPassword } });
    if (!res.ok) throw new Error('request failed (' + res.status + ')');
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'kiosk-chats' + (fromV || toV ? '-' + (fromV || 'start') + '-to-' + (toV || 'now') : '') + '.txt';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (err) {
    msg.textContent = 'Could not export: ' + err.message;
    msg.classList.remove('hidden');
  } finally {
    btn.disabled = false;
  }
});
