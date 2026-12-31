'use strict';

// ------------------------------------------------------------------ helpers
const $ = (id) => document.getElementById(id);
const RENDER_CAP = 500; // max rows drawn at once (popup stays snappy)

function fmtCount(n) {
  if (n == null) return '–';
  const strip = (s) => (s.endsWith('.0') ? s.slice(0, -2) : s);
  const abs = Math.abs(n);
  if (abs >= 999950) return strip((n / 1e6).toFixed(1)) + 'M'; // promote to M once it rounds to 1.0M
  if (abs >= 1000) return strip((n / 1e3).toFixed(1)) + 'K';
  return String(n);
}
function initials(name, uname) {
  const s = (name || uname || '?').trim();
  return (s[0] || '?').toUpperCase();
}
function timeAgo(ts) {
  if (!ts) return '';
  const s = Math.floor((Date.now() - ts) / 1000);
  if (s < 60) return 'just now';
  const m = Math.floor(s / 60); if (m < 60) return m + 'm ago';
  const h = Math.floor(m / 60); if (h < 24) return h + 'h ago';
  const d = Math.floor(h / 24); if (d < 7) return d + 'd ago';
  const w = Math.floor(d / 7); if (w < 5) return w + 'w ago';
  const mo = Math.floor(d / 30); if (mo < 12) return mo + 'mo ago';
  return Math.max(1, Math.floor(d / 365)) + 'y ago'; // 360-364 days: mo is 12 but d/365 floors to 0
}
function fmtDate(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}
function toast(msg, kind) {
  const t = $('toast');
  t.textContent = msg;
  t.className = 'toast' + (kind ? ' ' + kind : '');
  t.classList.remove('hidden');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.add('hidden'), kind === 'err' ? 5200 : 2600);
}

// -------------------------------------------------------------- port client
let port = null;
let reqSeq = 0;
const pending = new Map(); // reqId -> {resolve, reject}
let onProgress = null;

function connectPort() {
  port = chrome.runtime.connect({ name: 'fr' });
  port.onMessage.addListener((m) => {
    if (m.t === 'progress') { if (onProgress) onProgress(m); return; }
    const p = pending.get(m.reqId);
    if (!p) return;
    pending.delete(m.reqId);
    if (m.t === 'result') p.resolve(m.data);
    else p.reject(Object.assign(new Error(m.message || 'error'), { code: m.code, partial: m.partial }));
  });
  port.onDisconnect.addListener(() => {
    for (const p of pending.values()) p.reject(new Error('Disconnected.'));
    pending.clear();
    port = null;
  });
}
function job(action, params, progressCb) {
  if (!port) connectPort();
  const reqId = ++reqSeq;
  onProgress = progressCb || null;
  return new Promise((resolve, reject) => {
    pending.set(reqId, { resolve, reject });
    port.postMessage(Object.assign({ action, reqId }, params));
  });
}
function cancelJob() { if (port) try { port.postMessage({ action: 'cancel' }); } catch (_) {} }
function quick(action, params) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(Object.assign({ action }, params), (r) => resolve(r || { ok: false, error: 'no response' }));
  });
}

// -------------------------------------------------------------- view switch
const VIEWS = ['homeView', 'resultsView', 'detailView', 'settingsView'];
function show(view) {
  VIEWS.forEach((v) => $(v).classList.toggle('hidden', v !== view));
  document.querySelector('main').scrollTop = 0;
  window.scrollTo(0, 0);
}

// -------------------------------------------------------------- progress UI
let BUSY = false;
let trackBtnEl = null;
const BUSY_CONTROLS = ['analyzeBtn', 'usernameInput', 'syncBtn', 'untrackBtn'];
function setBusy(on) {
  BUSY = on;
  BUSY_CONTROLS.forEach((id) => { const el = $(id); if (el) el.disabled = on; });
  if (trackBtnEl) trackBtnEl.disabled = on;
}
function startProgress(label) {
  setBusy(true);
  $('progressWrap').classList.remove('hidden');
  $('progressLabel').textContent = label || 'Working…';
  $('progressFill').style.width = '0%';
  $('progressDetail').textContent = '';
}
function stopProgress() {
  setBusy(false);
  $('progressWrap').classList.add('hidden');
}
function renderProgress(m, knownTotal) {
  const phaseLabel = m.phase === 'following' ? 'Reading who they follow'
    : m.phase === 'checking' ? 'Checking who follows back'
    : 'Reading followers';
  if (m.wait != null) {
    $('progressLabel').textContent = 'Instagram rate-limit — pausing';
    $('progressDetail').textContent = 'Resuming in ' + m.wait + 's (this is normal on big accounts).';
    return;
  }
  $('progressLabel').textContent = phaseLabel + '…';
  const total = m.total || knownTotal;
  if (total && m.count != null) {
    const pct = Math.min(99, Math.round((m.count / total) * 100));
    $('progressFill').style.width = pct + '%';
    $('progressDetail').textContent = m.count.toLocaleString() + ' / ~' + total.toLocaleString();
  } else if (m.count != null) {
    $('progressFill').style.width = Math.min(95, m.count / 20) + '%';
    $('progressDetail').textContent = m.count.toLocaleString() + ' loaded';
  }
}

// -------------------------------------------------------------- row builder
function avatarEl(u) {
  const a = document.createElement('div');
  a.className = 'avatar';
  a.textContent = initials(u.n, u.u);
  return a;
}
function userRow(u, opts) {
  opts = opts || {};
  const row = document.createElement('div');
  row.className = 'user-row';
  row.appendChild(avatarEl(u));

  const info = document.createElement('div');
  info.className = 'uinfo';
  const name = document.createElement('div');
  name.className = 'uname';
  const uspan = document.createElement('span');
  uspan.textContent = u.u;
  name.appendChild(uspan);
  if (u.v) { const v = document.createElement('span'); v.className = 'verified'; v.textContent = '✔'; v.title = 'verified'; name.appendChild(v); }
  if (u.p) { const l = document.createElement('span'); l.className = 'lock'; l.textContent = '🔒'; l.title = 'private'; name.appendChild(l); }
  info.appendChild(name);
  if (u.n) { const full = document.createElement('div'); full.className = 'ufull'; full.textContent = u.n; info.appendChild(full); }
  row.appendChild(info);

  if (opts.when) { const w = document.createElement('span'); w.className = 'uwhen'; w.textContent = opts.when; row.appendChild(w); }
  if (opts.tag) { const t = document.createElement('span'); t.className = 'row-tag ' + (opts.tagClass || ''); t.textContent = opts.tag; row.appendChild(t); }

  const open = document.createElement('a');
  open.className = 'open';
  open.href = 'https://www.instagram.com/' + u.u + '/';
  open.target = '_blank';
  open.rel = 'noreferrer';
  open.textContent = '↗';
  open.title = 'Open profile';
  row.appendChild(open);
  return row;
}
function renderList(container, users, rowOpts, emptyMsg) {
  container.innerHTML = '';
  if (!users || !users.length) {
    const e = document.createElement('div');
    e.className = 'empty';
    e.textContent = emptyMsg || 'Nothing here.';
    container.appendChild(e);
    return;
  }
  const frag = document.createDocumentFragment();
  const shown = users.slice(0, RENDER_CAP);
  for (const u of shown) frag.appendChild(userRow(u, rowOpts ? rowOpts(u) : {}));
  container.appendChild(frag);
  if (users.length > RENDER_CAP) {
    const more = document.createElement('div');
    more.className = 'empty';
    more.textContent = 'Showing first ' + RENDER_CAP + ' of ' + users.length.toLocaleString() + '. Use the filter to narrow down.';
    container.appendChild(more);
  }
}
function applyFilter(users, term) {
  if (!term) return users;
  const t = term.toLowerCase();
  return users.filter((u) => (u.u && u.u.toLowerCase().includes(t)) || (u.n && u.n.toLowerCase().includes(t)));
}

// ============================================================= SEARCH / RESULTS
let R = null; // current results state

function profileCardEl(p, target) {
  target.innerHTML = '';
  const av = document.createElement('div'); av.className = 'avatar'; av.textContent = initials(p.fullName, p.username);
  target.appendChild(av);
  const meta = document.createElement('div'); meta.className = 'pmeta';
  const nm = document.createElement('div'); nm.className = 'pname';
  const s = document.createElement('span'); s.textContent = '@' + p.username; nm.appendChild(s);
  if (p.isVerified) { const v = document.createElement('span'); v.className = 'verified'; v.textContent = '✔'; nm.appendChild(v); }
  if (p.isPrivate) { const l = document.createElement('span'); l.className = 'lock'; l.textContent = '🔒'; nm.appendChild(l); }
  if (p.isSelf) { const you = document.createElement('span'); you.className = 'badge'; you.textContent = 'you'; nm.appendChild(you); }
  meta.appendChild(nm);
  if (p.fullName) { const f = document.createElement('div'); f.className = 'pfull'; f.textContent = p.fullName; meta.appendChild(f); }
  const st = document.createElement('div'); st.className = 'pstats';
  st.innerHTML = '<span><b>' + fmtCount(p.followerCount) + '</b> followers</span>' +
                 '<span><b>' + fmtCount(p.followingCount) + '</b> following</span>';
  meta.appendChild(st);
  target.appendChild(meta);
}

async function doSearch() {
  if (BUSY) return;
  const uname = $('usernameInput').value.trim();
  if (!uname) { toast('Enter a username first.', 'err'); return; }
  const session = await quick('session');
  if (session.ok && !session.loggedIn) { toast('Log into instagram.com first.', 'err'); return; }

  startProgress('Looking up @' + uname.replace(/^@/, '') + '…');
  try {
    const data = await job('scan', { username: uname }, (m) => renderProgress(m, null));
    R = {
      profile: data.profile,
      following: data.following,
      followingComplete: data.followingComplete,
      nonFollowers: data.nonFollowers,   // set for your own account (via show_many); null otherwise
      mutuals: data.mutuals,             // set for your own account; null otherwise
      method: data.method,               // 'showmany' | 'need_followers'
      followers: null,
      followersComplete: null,
      followersGot: null,
      fans: null,
      tab: 'nonfollowers',
    };
    stopProgress();
    if (data.method === 'need_followers' && !data.profile.isSelf) {
      toast("This isn't your account — open Followers/Not-following-back to read its list.", null);
    }
    renderResults();
    show('resultsView');
  } catch (e) {
    stopProgress();
    handleJobError(e);
  }
}

// On-demand full read of the followers list (for Followers, Fans, and — on
// accounts that aren't yours — the set-diff not-following-back).
async function scanFollowers() {
  if (!R || BUSY) return;
  startProgress('Reading followers of @' + R.profile.username + '…');
  try {
    const data = await job('scanFollowers', { username: R.profile.username }, (m) => renderProgress(m, R.profile.followerCount));
    R.followers = data.followers;
    R.followersComplete = data.followersComplete;
    R.followersGot = data.got;
    const gSet = new Set((R.following || []).map((x) => x.i));
    R.fans = R.followers.filter((x) => !gSet.has(x.i));   // follow them, they don't follow back
    if (R.method === 'need_followers') {
      const fSet = new Set(R.followers.map((x) => x.i));
      R.nonFollowers = (R.following || []).filter((x) => !fSet.has(x.i));
      R.mutuals = (R.following || []).filter((x) => fSet.has(x.i));
    }
    stopProgress();
    if (!data.followersComplete) {
      toast('Instagram returned only part of the followers list. Followers/Fans' +
        (R.method === 'need_followers' ? '/Not following back/Mutuals' : '') + ' are partial.', 'err');
    }
    renderResults();
  } catch (e) {
    stopProgress();
    handleJobError(e);
  }
}

function setTabCounts() {
  $('cntNon').textContent = R.nonFollowers ? R.nonFollowers.length : '';
  $('cntMutual').textContent = R.mutuals ? R.mutuals.length : '';
  $('cntFollowing').textContent = R.following ? R.following.length : '';
  $('cntFollowers').textContent = R.followers ? R.followers.length : '';
  $('cntFans').textContent = R.fans ? R.fans.length : '';
}

function followersPrompt(list, note, msg) {
  note.textContent = '';
  const box = document.createElement('div');
  box.className = 'empty';
  box.innerHTML = msg +
    (R.profile.followerCount > 20000 ? '<br><b>Heads up:</b> ~' + fmtCount(R.profile.followerCount) + ' followers, so this is slow and may not finish in one go.' : '');
  const btn = document.createElement('button');
  btn.className = 'primary'; btn.style.marginTop = '10px'; btn.textContent = 'Scan followers';
  btn.onclick = scanFollowers;
  box.appendChild(btn);
  list.appendChild(box);
}

function renderResults() {
  profileCardEl(R.profile, $('profileCard'));
  setTabCounts();
  document.querySelectorAll('#resultTabs .tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === R.tab));

  const list = $('resultList');
  const note = $('listNote');
  const term = $('filterInput').value.trim();
  list.innerHTML = '';

  // Following list: always available straight from the scan (Instagram's order).
  if (R.tab === 'following') {
    note.textContent = (R.profile.isSelf ? 'you follow' : '@' + R.profile.username + ' follows') + " · Instagram's order";
    renderList(list, applyFilter(R.following || [], term), () => ({}), 'Not following anyone visible.');
    return;
  }

  // Not-following-back / Mutuals: instant for YOUR account (show_many). For other
  // accounts they need a followers read first.
  if (R.tab === 'nonfollowers' || R.tab === 'mutuals') {
    if (R.nonFollowers == null || R.mutuals == null) {
      followersPrompt(list, note, "This isn't your account, so I need to read its full followers list to work out who follows back.");
      return;
    }
    // For accounts that aren't yours these come from a set-diff against the
    // followers read; if that read was cut short, people it missed show up here.
    const partial = R.method === 'need_followers' && R.followersComplete === false;
    if (R.tab === 'nonfollowers') {
      note.textContent = (partial ? 'partial, some may follow back · ' : '') + "you follow them, they don't follow back";
      renderList(list, applyFilter(R.nonFollowers, term), () => ({}), 'Everyone here follows back. 🎉');
    } else {
      note.textContent = (partial ? 'partial · ' : '') + 'you both follow each other';
      renderList(list, applyFilter(R.mutuals, term), () => ({}), 'No mutuals.');
    }
    return;
  }

  // Followers list and Fans need the (potentially large) followers read.
  if (R.tab === 'followers' || R.tab === 'fans') {
    if (R.followers == null) {
      followersPrompt(list, note, 'Reading the full followers list is the slow part.');
      return;
    }
    const partial = R.followersComplete ? '' : 'partial · ';
    if (R.tab === 'followers') {
      note.textContent = partial + "Instagram's order (not by date)";
      renderList(list, applyFilter(R.followers, term), () => ({}), 'No followers found.');
    } else {
      note.textContent = partial + "follow you, you don't follow back";
      renderList(list, applyFilter(R.fans || [], term), () => ({}), 'No one-way fans.');
    }
    return;
  }
}

// ============================================================= TRACKED
async function refreshHome() {
  const r = await quick('listTracked');
  const list = r.ok ? r.list : [];
  $('trackedCount').textContent = list.length;
  $('trackedEmpty').classList.toggle('hidden', list.length > 0);
  const box = $('trackedList');
  box.innerHTML = '';
  for (const e of list) {
    const item = document.createElement('div');
    item.className = 'tracked-item';
    const av = document.createElement('div'); av.className = 'avatar'; av.textContent = initials(e.fullName, e.username); item.appendChild(av);
    const meta = document.createElement('div'); meta.className = 'tracked-meta';
    const u = document.createElement('div'); u.className = 'u'; u.textContent = '@' + e.username; meta.appendChild(u);
    const sub = document.createElement('div'); sub.className = 'sub';
    sub.textContent = fmtCount(e.followerCount) + ' followers · synced ' + (e.lastSyncAt ? timeAgo(e.lastSyncAt) : 'never');
    meta.appendChild(sub);
    item.appendChild(meta);
    item.onclick = () => openDetail(e.id);
    box.appendChild(item);
  }
}

let D = null; // current detail state

async function openDetail(id) {
  const r = await quick('getAccount', { id });
  if (!r.ok || !r.data) { toast('Could not load that account.', 'err'); return; }
  D = { data: r.data, tab: 'changes' };
  renderDetail();
  show('detailView');
}

function statEl(n, label, cls) {
  const s = document.createElement('div');
  s.className = 'stat' + (cls ? ' ' + cls : '');
  s.innerHTML = '<div class="n">' + n + '</div><div class="l">' + label + '</div>';
  return s;
}

function buildChrono(list, firstSeenMap) {
  // stored lists are in Instagram's order (newest-ish first). Entries we caught
  // arriving during tracking have a precise firstSeen>0 and sort to the top.
  const fs = firstSeenMap || {};
  const withDate = [];
  const baseline = [];
  for (const u of list || []) {
    const t = fs[u.i] || 0;
    if (t > 0) withDate.push(Object.assign({ _t: t }, u));
    else baseline.push(u);
  }
  withDate.sort((a, b) => b._t - a._t);           // precise: newest first
  return { withDate, baseline };
}

function renderDetail() {
  const d = D.data;
  profileCardEl(d.profile, $('detailProfile'));

  // stats from most recent history event (or zeros)
  const last = (d.history && d.history[0]) || null;
  const grid = $('detailStats');
  grid.innerHTML = '';
  grid.appendChild(statEl(fmtCount(d.followers.length), 'followers'));
  grid.appendChild(statEl(last ? '+' + last.gainedFollowers.length : '0', 'gained', 'green'));
  grid.appendChild(statEl(last ? last.lostFollowers.length : '0', 'unfollowed', 'red'));

  document.querySelectorAll('#detailTabs .tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === D.tab));
  $('dCntNon').textContent = '';

  const list = $('detailList');
  const note = $('detailNote');
  const term = $('detailFilter').value.trim();
  list.innerHTML = '';

  if (D.tab === 'changes') {
    note.textContent = 'synced ' + timeAgo(d.lastSyncAt);
    if (!d.history || !d.history.length) {
      const e = document.createElement('div'); e.className = 'empty';
      e.innerHTML = 'No changes recorded yet.<br>Press <b>Sync now</b> again later to detect who unfollowed, who you lost, and possible blocks since this sync.';
      list.appendChild(e);
      return;
    }
    for (const evt of d.history) {
      const sep = document.createElement('div'); sep.className = 'day-sep';
      sep.textContent = new Date(evt.ts).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
      list.appendChild(sep);
      const rows = [];
      const blockIds = new Set((evt.possibleBlocks || []).map((u) => u.i));
      evt.possibleBlocks.forEach((u) => rows.push([u, { tag: 'maybe blocked', tagClass: 'block' }]));
      // a "maybe blocked" account is a subset of lostFollowers — don't also list it as a plain unfollow
      evt.lostFollowers.forEach((u) => { if (!blockIds.has(u.i)) rows.push([u, { tag: 'unfollowed you', tagClass: 'loss' }]); });
      evt.gainedFollowers.forEach((u) => rows.push([u, { tag: 'new follower', tagClass: 'gain' }]));
      // ...and it is also always in iUnfollowed (it left your following list too)
      evt.iUnfollowed.forEach((u) => { if (!blockIds.has(u.i)) rows.push([u, { tag: 'you unfollowed', tagClass: 'loss' }]); });
      evt.iFollowed.forEach((u) => rows.push([u, { tag: 'you followed', tagClass: 'new' }]));
      const filtered = rows.filter(([u]) => !term || (u.u && u.u.toLowerCase().includes(term.toLowerCase())) || (u.n && u.n.toLowerCase().includes(term.toLowerCase())));
      if (!filtered.length && rows.length) { const e = document.createElement('div'); e.className = 'ufull'; e.style.padding = '4px 8px'; e.textContent = 'no matches in this sync'; list.appendChild(e); }
      for (const [u, o] of filtered.slice(0, RENDER_CAP)) list.appendChild(userRow(u, o));
    }
    return;
  }

  if (D.tab === 'chrono' || D.tab === 'chrono_g') {
    const isFollowing = D.tab === 'chrono_g';
    const listData = isFollowing ? d.following : d.followers;
    const fsMap = isFollowing ? d.firstSeenFollowing : d.firstSeen;
    const emptyMsg = isFollowing ? 'Not following anyone stored.' : 'No followers stored.';
    const { withDate, baseline } = buildChrono(listData, fsMap);
    note.textContent = withDate.length
      ? withDate.length + ' dated since tracking'
      : "Instagram's order (not by date)";
    const filtered = applyFilter(withDate.concat(baseline), term);
    if (!filtered.length) { const e = document.createElement('div'); e.className = 'empty'; e.textContent = emptyMsg; list.appendChild(e); return; }
    if (withDate.length) {
      const info = document.createElement('div'); info.className = 'day-sep';
      info.textContent = 'Since you started tracking (exact dates)';
      list.appendChild(info);
    }
    let sepDrawn = !withDate.length;
    for (const u of filtered.slice(0, RENDER_CAP)) {
      if (!sepDrawn && !u._t) {
        const s = document.createElement('div'); s.className = 'day-sep';
        s.textContent = "Already there when tracking began · Instagram's order";
        list.appendChild(s);
        sepDrawn = true;
      }
      const when = u._t ? 'followed ' + timeAgo(u._t) : '';
      list.appendChild(userRow(u, { when }));
    }
    if (filtered.length > RENDER_CAP) { const m = document.createElement('div'); m.className = 'empty'; m.textContent = 'Showing first ' + RENDER_CAP + ' of ' + filtered.length.toLocaleString() + '.'; list.appendChild(m); }
    return;
  }

  if (D.tab === 'dnon') {
    // This is set-diff over the STORED followers snapshot. If that baseline was
    // built from an incomplete crawl, it would falsely flag mutuals — guard it.
    if (d.complete === false) {
      $('dCntNon').textContent = '';
      note.textContent = '';
      const e = document.createElement('div'); e.className = 'empty';
      e.innerHTML = 'The stored follower list for this account is incomplete, so "not following back" can\'t be trusted here.<br>Press <b>Sync now</b> to rebuild it from a full read.';
      list.appendChild(e);
      return;
    }
    const sets = computeSetsLocal(d.followers, d.following);
    $('dCntNon').textContent = sets.nonFollowers.length;
    note.textContent = "you follow them, they don't follow back";
    const filtered = applyFilter(sets.nonFollowers, term);
    if (!filtered.length) { const e = document.createElement('div'); e.className = 'empty'; e.textContent = 'Everyone you follow follows you back. 🎉'; list.appendChild(e); return; }
    for (const u of filtered.slice(0, RENDER_CAP)) list.appendChild(userRow(u, {}));
    return;
  }
}

function computeSetsLocal(followers, following) {
  const fSet = new Set(followers.map((x) => x.i));
  return { nonFollowers: following.filter((x) => !fSet.has(x.i)) };
}

async function doSync() {
  if (!D || BUSY) return;
  const id = D.data.profile.id;
  startProgress('Syncing @' + D.data.profile.username + '…');
  let known = D.data.profile.followerCount;
  try {
    const data = await job('sync', { id }, (m) => renderProgress(m, known));
    stopProgress();

    if (data.incomplete) {
      toast('Instagram cut the crawl short (' + (data.got || 0).toLocaleString() + ' of ~' +
        (data.expected ? data.expected.toLocaleString() : '?') + '). Nothing changed — raise the delay in Settings and retry.', 'err');
      return;
    }
    if (data.reset) {
      toast('Baseline rebuilt from a full crawl. Sync again later to detect changes.', 'ok');
      const rr = await quick('getAccount', { id });
      if (rr.ok && rr.data) { D.data = rr.data; renderDetail(); }
      refreshHome();
      return;
    }

    const c = data.changes;
    const summary = [];
    if (c.lostFollowers.length) summary.push(c.lostFollowers.length + ' unfollowed you');
    if (c.gainedFollowers.length) summary.push('+' + c.gainedFollowers.length + ' new');
    if (c.possibleBlocks.length) summary.push(c.possibleBlocks.length + ' maybe blocked');
    toast(summary.length ? summary.join(' · ') : 'No changes since last sync.', summary.length ? 'ok' : null);
    // reload account
    const r = await quick('getAccount', { id });
    if (r.ok && r.data) { D.data = r.data; D.tab = 'changes'; renderDetail(); }
    refreshHome();
  } catch (e) {
    stopProgress();
    handleJobError(e);
  }
}

// ============================================================= ADD TO TRACKED
async function addToTracked() {
  if (!R || BUSY) return;
  const p = R.profile;
  const big = p.followerCount > 20000;
  startProgress('Adding @' + p.username + ' to tracked…');
  let known = p.followerCount;
  try {
    const data = await job('track', { username: p.username }, (m) => renderProgress(m, known));
    stopProgress();
    if (!data.complete) toast('Saved, but Instagram cut the crawl short — sync again later to complete.', 'err');
    else toast('Now tracking @' + p.username + '.', 'ok');
    await refreshHome();
    openDetail(p.id);
  } catch (e) {
    stopProgress();
    handleJobError(e);
  }
}

// ============================================================= copy usernames
// The usernames for the currently active tab, after the active filter, NOT
// capped at the 500 rows we draw — so Copy grabs the whole list.
function resultTabUsers() {
  if (!R) return [];
  const term = $('filterInput').value.trim();
  let arr = [];
  if (R.tab === 'nonfollowers') arr = R.nonFollowers;
  else if (R.tab === 'mutuals') arr = R.mutuals;
  else if (R.tab === 'following') arr = R.following;
  else if (R.tab === 'followers') arr = R.followers;
  else if (R.tab === 'fans') arr = R.fans;
  return applyFilter(arr || [], term);
}
function detailTabUsers() {
  if (!D) return [];
  const d = D.data;
  const term = $('detailFilter').value.trim();
  if (D.tab === 'chrono') { const c = buildChrono(d.followers, d.firstSeen); return applyFilter(c.withDate.concat(c.baseline), term); }
  if (D.tab === 'chrono_g') { const c = buildChrono(d.following, d.firstSeenFollowing); return applyFilter(c.withDate.concat(c.baseline), term); }
  if (D.tab === 'dnon') { const s = computeSetsLocal(d.followers, d.following); return applyFilter(s.nonFollowers, term); }
  if (D.tab === 'changes') {
    const seen = new Set(); const out = [];
    for (const evt of (d.history || [])) {
      for (const k of ['lostFollowers', 'possibleBlocks', 'gainedFollowers', 'iUnfollowed', 'iFollowed']) {
        for (const u of (evt[k] || [])) { if (u && u.i && !seen.has(u.i)) { seen.add(u.i); out.push(u); } }
      }
    }
    return applyFilter(out, term);
  }
  return [];
}
async function copyUsernames(users) {
  const names = (users || []).map((u) => u.u).filter(Boolean);
  if (!names.length) { toast('Nothing to copy in this tab.'); return; }
  const text = names.join('\n');
  try {
    await navigator.clipboard.writeText(text);
    toast('Copied ' + names.length + ' username' + (names.length === 1 ? '' : 's') + '.', 'ok');
    return;
  } catch (_) { /* fall through to legacy path */ }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.focus(); ta.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch (_) {}
  document.body.removeChild(ta);
  toast(ok ? ('Copied ' + names.length + ' usernames.') : 'Could not copy (clipboard blocked).', ok ? 'ok' : 'err');
}

// ============================================================= errors
function handleJobError(e) {
  const code = e && e.code;
  if (code === 'ABORTED') { toast('Cancelled.'); return; }
  if (code === 'AUTH') { toast(e.message, 'err'); markSession(false, true); return; }
  if (code === 'RATE_LIMIT') { toast('Instagram is rate-limiting. Wait a few minutes and retry.', 'err'); return; }
  if (code === 'PRIVATE') { toast(e.message, 'err'); return; }
  if (code === 'NOT_FOUND') { toast('No account with that username.', 'err'); return; }
  toast(e && e.message ? e.message : 'Something went wrong.', 'err');
}

// ============================================================= session badge
function markSession(loggedIn, hasIssue) {
  const el = $('sessionStatus');
  if (loggedIn) { el.textContent = 'signed in · ready'; el.className = 'brand-sub ok'; }
  else { el.textContent = hasIssue ? 'session problem — open instagram.com' : 'not logged into Instagram'; el.className = 'brand-sub bad'; }
}
async function checkSession() {
  const r = await quick('session');
  if (r.ok) markSession(r.loggedIn);
  else markSession(false);
}

// ============================================================= settings
async function openSettings() {
  const r = await quick('getSettings');
  const s = r.ok ? r.settings : { pageDelayMs: 2500, pageSize: 50 };
  $('setDelay').value = s.pageDelayMs;
  $('setPageSize').value = s.pageSize;
  const si = await quick('storageInfo');
  if (si.ok) $('storageInfo').textContent = 'Using ' + (si.bytes / 1048576).toFixed(2) + ' MB across ' + si.accounts + ' tracked account(s).';
  show('settingsView');
}
async function saveSettings() {
  const settings = {
    pageDelayMs: Math.max(300, Math.min(8000, parseInt($('setDelay').value, 10) || 2500)),
    pageSize: Math.max(10, Math.min(100, parseInt($('setPageSize').value, 10) || 50)),
  };
  await quick('saveSettings', { settings });
  $('settingsSaved').textContent = 'saved';
  setTimeout(() => ($('settingsSaved').textContent = ''), 1500);
}

// ============================================================= wire up
function init() {
  connectPort();
  checkSession();
  refreshHome();

  $('analyzeBtn').onclick = doSearch;
  $('usernameInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') doSearch(); });
  $('cancelBtn').onclick = cancelJob;

  // results view
  $('resultsBack').onclick = () => { show('homeView'); refreshHome(); };
  document.querySelectorAll('#resultTabs .tab').forEach((b) => b.onclick = () => { R.tab = b.dataset.tab; $('filterInput').value = ''; renderResults(); });
  $('filterInput').addEventListener('input', () => { if (R) renderResults(); });
  $('copyResult').onclick = () => copyUsernames(resultTabUsers());
  // "Add to tracked" button injected into results toolbar area via profile card action
  const trackBtn = document.createElement('div');
  trackBtn.className = 'track-cta';
  trackBtnEl = document.createElement('button');
  trackBtnEl.className = 'primary';
  trackBtnEl.textContent = '＋ Add to Tracked';
  trackBtnEl.onclick = addToTracked;
  trackBtn.appendChild(trackBtnEl);
  $('profileCard').insertAdjacentElement('afterend', trackBtn);

  // detail view
  $('detailBack').onclick = () => { show('homeView'); refreshHome(); };
  document.querySelectorAll('#detailTabs .tab').forEach((btn) => btn.onclick = () => { D.tab = btn.dataset.tab; $('detailFilter').value = ''; renderDetail(); });
  $('detailFilter').addEventListener('input', () => { if (D) renderDetail(); });
  $('copyDetail').onclick = () => copyUsernames(detailTabUsers());
  $('syncBtn').onclick = doSync;
  $('untrackBtn').onclick = async () => {
    if (!D || BUSY) return;
    await quick('removeAccount', { id: D.data.profile.id });
    toast('Stopped tracking @' + D.data.profile.username + '.');
    show('homeView');
    refreshHome();
  };

  // settings
  $('settingsBtn').onclick = openSettings;
  $('settingsBack').onclick = () => show('homeView');
  $('saveSettings').onclick = saveSettings;
  $('wipeBtn').onclick = async () => {
    await quick('wipe');
    toast('All extension data erased.');
    refreshHome();
    show('homeView');
  };
}

document.addEventListener('DOMContentLoaded', init);
