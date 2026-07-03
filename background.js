/* Follower Radar — background service worker.
 * Orchestrates: Instagram internal-API calls (via the user's own logged-in
 * session), follower/following snapshots, snapshot diffing, and local storage.
 *
 * Auth model: the extension never sees your password. It reuses the session
 * cookies already in your browser. Primary fetch path runs *inside* an open
 * instagram.com tab (first-party, same-origin, passes anti-bot checks); the
 * service-worker direct fetch is a best-effort fallback.
 *
 * Source of truth for unfollowers is snapshot+diff, NOT Instagram's list order
 * (that order is only a heuristic and can drift). List order is used only to
 * display "newest followers".
 */

const APP_ID = '936619743392459';           // Instagram web app id (mandatory header)
const IG = 'https://www.instagram.com';
const DEFAULTS = { pageDelayMs: 2500, pageSize: 50, recentDepth: 3 };

const K_SETTINGS = 'fr_settings';
const K_INDEX = 'fr_index';                  // [{id, username, fullName, addedAt, lastSyncAt, followerCount}]
const acctKey = (id) => 'fr_acct_' + id;

const MAX_HISTORY = 60;                        // sync events kept per account

// ---------- small helpers ----------
function errWith(code, message) { const e = new Error(message); e.code = code; return e; }
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function jitter(base, spread) {
  const v = base + Math.round((Math.random() * 2 - 1) * spread);
  return Math.max(1, v);
}
function cleanUsername(s) { return String(s || '').trim().replace(/^@+/, '').toLowerCase(); }

async function getSettings() {
  const o = await chrome.storage.local.get(K_SETTINGS);
  return Object.assign({}, DEFAULTS, o[K_SETTINGS] || {});
}

// ---------- cookies / session ----------
async function getCookie(name) {
  try {
    const c = await chrome.cookies.get({ url: IG + '/', name });
    return c ? c.value : '';
  } catch (_) { return ''; }
}
async function getCsrf() { return getCookie('csrftoken'); }
async function getSelfId() { return getCookie('ds_user_id'); }
async function isLoggedIn() { return !!(await getCookie('sessionid')); } // chrome.cookies can read httpOnly

// ---------- fetch layer (page-context primary, SW fallback) ----------
async function findIgTab() {
  try {
    const tabs = await chrome.tabs.query({ url: 'https://www.instagram.com/*' });
    // prefer a fully loaded tab
    return tabs.find((t) => t.id != null && t.status === 'complete') || tabs.find((t) => t.id != null) || null;
  } catch (_) { return null; }
}

// Runs a same-origin fetch inside the instagram.com page (MAIN world).
async function pageFetch(tabId, url) {
  let injRes;
  try {
    injRes = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      args: [url, APP_ID],
      func: async (u, appId) => {
        try {
          const m = document.cookie.match(/csrftoken=([^;]+)/);
          const res = await fetch(u, {
            method: 'GET',
            credentials: 'include',
            headers: {
              'x-ig-app-id': appId,
              'x-csrftoken': m ? m[1] : '',
              'x-requested-with': 'XMLHttpRequest',
              'accept': 'application/json',
            },
          });
          const body = await res.text();
          return { ok: true, status: res.status, body };
        } catch (e) {
          return { ok: false, error: String((e && e.message) || e) };
        }
      },
    });
  } catch (e) {
    throw errWith('INJECT_FAIL', 'Could not run inside the Instagram tab: ' + ((e && e.message) || e));
  }
  const r = injRes && injRes[0] && injRes[0].result;
  if (!r) throw errWith('INJECT_FAIL', 'No response from the Instagram tab.');
  if (!r.ok) throw errWith('PAGE_FETCH_FAIL', r.error || 'Page fetch failed.');
  return r;
}

// Service-worker direct fetch (fallback; may drop SameSite cookies on some builds).
async function swFetch(url) {
  const csrf = await getCsrf();
  const res = await fetch(url, {
    method: 'GET',
    credentials: 'include',
    headers: {
      'x-ig-app-id': APP_ID,
      'x-csrftoken': csrf,
      'x-requested-with': 'XMLHttpRequest',
      'accept': 'application/json',
    },
  });
  const body = await res.text();
  return { ok: true, status: res.status, body };
}

function parseResp(resp, hadTab) {
  const { status, body } = resp;
  if (status === 429) throw errWith('RATE_LIMIT', 'Instagram is rate-limiting requests.');
  if (status === 401 || status === 403) {
    throw errWith('AUTH', hadTab
      ? 'Instagram rejected the request. Make sure you are logged in on the open instagram.com tab.'
      : 'Open instagram.com in a tab and log in, then try again.');
  }
  if (status === 404) throw errWith('NOT_FOUND', 'That account was not found.');
  let json;
  try { json = JSON.parse(body); }
  catch (_) {
    throw errWith('AUTH', 'Instagram returned a login page instead of data. Open instagram.com and log in, then retry.');
  }
  if (json && json.status && json.status !== 'ok') {
    const msg = json.message || 'Instagram error';
    if (/feedback_required|please wait|rate|spam|checkpoint/i.test(msg)) throw errWith('RATE_LIMIT', msg);
    throw errWith('IG_ERROR', msg);
  }
  return json;
}

// Unified GET returning parsed JSON.
async function igGet(path) {
  const url = IG + path;
  const tab = await findIgTab();
  let resp;
  if (tab) {
    try { resp = await pageFetch(tab.id, url); }
    catch (e) {
      if (e.code === 'RATE_LIMIT' || e.code === 'AUTH') throw e;
      try { resp = await swFetch(url); } catch (_) { throw e; }
    }
  } else {
    resp = await swFetch(url);
  }
  return parseResp(resp, !!tab);
}

// ---------- profile ----------
async function lookupProfile(username) {
  const uname = cleanUsername(username);
  if (!uname) throw errWith('BAD_INPUT', 'Enter a username.');
  const j = await igGet('/api/v1/users/web_profile_info/?username=' + encodeURIComponent(uname));
  const u = j && j.data && j.data.user;
  if (!u) throw errWith('NOT_FOUND', 'No account with that username.');
  const selfId = await getSelfId();
  const id = String(u.id);
  const isSelf = !!selfId && id === String(selfId);
  return {
    id,
    username: u.username,
    fullName: u.full_name || '',
    isPrivate: !!u.is_private,
    isVerified: !!u.is_verified,
    followerCount: (u.edge_followed_by && u.edge_followed_by.count != null) ? u.edge_followed_by.count : null,
    followingCount: (u.edge_follow && u.edge_follow.count != null) ? u.edge_follow.count : null,
    followedByViewer: !!u.followed_by_viewer,
    isSelf,
    canFetch: (!u.is_private) || !!u.followed_by_viewer || isSelf,
  };
}

// ---------- list crawl (paginated, paced, 429-backoff) ----------
// NOTE: a crawl runs while the popup is open. Closing the popup disconnects the
// port and aborts the crawl (it is not resumed from a saved cursor). The
// completeness guard downstream ensures an aborted/partial crawl is never
// mistaken for real follower changes.
function normUser(u) {
  return {
    i: String(u.pk_id || u.pk),
    u: u.username || '',
    n: u.full_name || '',
    v: !!u.is_verified,
    p: !!u.is_private,
  };
}

async function backoffWait(ms, onTick, shouldAbort) {
  const started = Date.now();
  while (Date.now() - started < ms) {
    if (shouldAbort && shouldAbort()) throw errWith('ABORTED', 'Cancelled.');
    const remain = Math.ceil((ms - (Date.now() - started)) / 1000);
    if (onTick) onTick(remain);
    await sleep(1000);
  }
}

/* Crawl a followers/following list.
 * opts: { pageSize, pageDelayMs, maxPages, startCursor, kind,
 *         onPage(count, cursor), onWait(seconds), shouldAbort() } */
const MAX_RATE_RETRIES = 6;      // consecutive 429 backoffs before giving up
const MAX_NO_PROGRESS = 5;       // consecutive pages that add zero new users
const HARD_PAGE_CAP = 6000;      // absolute safety ceiling (~300k at count=50)

async function crawlList(userId, kind, opts) {
  const users = [];
  const seen = new Set();
  let maxId = opts.startCursor || '';
  let pages = 0;
  let backoff = 60000;
  let rateRetries = 0;
  let noProgress = 0;
  const pageCap = Math.min(opts.maxPages || HARD_PAGE_CAP, HARD_PAGE_CAP);

  while (true) {
    if (opts.shouldAbort && opts.shouldAbort()) throw errWith('ABORTED', 'Cancelled.');
    const size = jitter(opts.pageSize, 10);
    // NOTE: we deliberately DO NOT send search_surface=follow_list_page. That
    // parameter makes Instagram return the engagement-RANKED order (most-
    // interacted first), not chronological. Omitting it returns closer to
    // newest-first. Ordering is still only a heuristic — true chronology comes
    // from snapshot+diff over time.
    const qs = new URLSearchParams({ count: String(size) });
    if (maxId) qs.set('max_id', maxId);

    let j;
    try {
      j = await igGet('/api/v1/friendships/' + userId + '/' + kind + '/?' + qs.toString());
    } catch (e) {
      if (e.code === 'RATE_LIMIT') {
        if (++rateRetries > MAX_RATE_RETRIES) {
          e.partial = { users, cursor: maxId, complete: false };
          throw e; // give up rather than retry forever
        }
        await backoffWait(backoff, opts.onWait, opts.shouldAbort);
        backoff = Math.min(backoff * 2, 15 * 60000);
        continue; // retry same cursor
      }
      // surface partial progress on hard failure
      e.partial = { users, cursor: maxId, complete: false };
      throw e;
    }
    backoff = 60000;
    rateRetries = 0;

    const batch = (j && j.users) || [];
    const before = users.length;
    for (const raw of batch) {
      const nu = normUser(raw);
      if (!nu.i || seen.has(nu.i)) continue;
      seen.add(nu.i);
      users.push(nu);
    }
    pages++;
    const added = users.length - before;
    noProgress = added > 0 ? 0 : noProgress + 1;
    maxId = (j && j.next_max_id) || '';
    if (opts.onPage) opts.onPage(users.length, maxId);

    // Stop only when Instagram signals the end. An empty page that still
    // carries a next_max_id is a transient soft-throttle response, so keep
    // going — but bail if we stall (no new users for several pages) to avoid
    // an infinite loop on a stuck/looping cursor.
    if (!maxId || j.big_list === false) break;
    if (noProgress >= MAX_NO_PROGRESS) break;
    if (pages >= pageCap) break;
    await sleep(jitter(opts.pageDelayMs, Math.floor(opts.pageDelayMs * 0.5)));
  }
  // "complete" means IG signalled the natural end (no cursor left) AND we did
  // not bail out early on a stall.
  return { users, cursor: maxId, complete: !maxId && noProgress < MAX_NO_PROGRESS };
}

// ---------- set math ----------
function computeSets(followers, following) {
  const fSet = new Set(followers.map((x) => x.i));
  const gSet = new Set(following.map((x) => x.i));
  return {
    nonFollowers: following.filter((x) => !fSet.has(x.i)), // you follow, they don't follow back
    fans: followers.filter((x) => !gSet.has(x.i)),         // follow you, you don't follow back
    mutuals: following.filter((x) => fSet.has(x.i)),
  };
}

function diffSnapshots(prevF, curF, prevG, curG) {
  const pf = new Set(prevF.map((x) => x.i));
  const cf = new Set(curF.map((x) => x.i));
  const pg = new Set(prevG.map((x) => x.i));
  const cg = new Set(curG.map((x) => x.i));
  const gainedFollowers = curF.filter((x) => !pf.has(x.i));
  const lostFollowers = prevF.filter((x) => !cf.has(x.i));       // unfollowed you
  const iFollowed = curG.filter((x) => !pg.has(x.i));
  const iUnfollowed = prevG.filter((x) => !cg.has(x.i));
  // heuristic: unfollowed you AND vanished from your following at the same time
  const possibleBlocks = lostFollowers.filter((x) => pg.has(x.i) && !cg.has(x.i));
  return { gainedFollowers, lostFollowers, iFollowed, iUnfollowed, possibleBlocks };
}

// ---------- storage ----------
async function getIndex() {
  const o = await chrome.storage.local.get(K_INDEX);
  return o[K_INDEX] || [];
}
async function setIndex(list) { await chrome.storage.local.set({ [K_INDEX]: list }); }
async function getAccount(id) {
  const o = await chrome.storage.local.get(acctKey(id));
  return o[acctKey(id)] || null;
}

async function persistSnapshot(profile, followers, following, prev, complete, newEvent) {
  const now = Date.now();
  const firstSeen = Object.assign({}, (prev && prev.firstSeen) || {});
  const isFirst = !prev || !prev.followers;
  const curIds = new Set(followers.map((x) => x.i));
  for (const f of followers) {
    if (!(f.i in firstSeen)) firstSeen[f.i] = isFirst ? 0 : now; // 0 = pre-tracking baseline
  }
  for (const id of Object.keys(firstSeen)) if (!curIds.has(id)) delete firstSeen[id];

  // symmetric first-seen tracking for the FOLLOWING list ("most recently followed")
  const firstSeenFollowing = Object.assign({}, (prev && prev.firstSeenFollowing) || {});
  const isFirstG = !prev || !prev.following;
  const curGIds = new Set(following.map((x) => x.i));
  for (const g of following) {
    if (!(g.i in firstSeenFollowing)) firstSeenFollowing[g.i] = isFirstG ? 0 : now;
  }
  for (const id of Object.keys(firstSeenFollowing)) if (!curGIds.has(id)) delete firstSeenFollowing[id];

  let history = (prev && prev.history) || [];
  if (newEvent) history = [newEvent, ...history].slice(0, MAX_HISTORY);

  const data = {
    profile,
    addedAt: (prev && prev.addedAt) || now,
    lastSyncAt: now,
    complete: complete !== false, // was this baseline built from a full crawl?
    followers,   // stored in Instagram's returned order (newest-ish first)
    following,
    firstSeen,
    firstSeenFollowing,
    history,
  };
  await chrome.storage.local.set({ [acctKey(profile.id)]: data }); // single write

  // update index
  const idx = await getIndex();
  const entry = {
    id: profile.id,
    username: profile.username,
    fullName: profile.fullName,
    addedAt: data.addedAt,
    lastSyncAt: now,
    followerCount: (profile.followerCount != null) ? profile.followerCount : followers.length,
    followingCount: (profile.followingCount != null) ? profile.followingCount : following.length,
  };
  const pos = idx.findIndex((e) => e.id === profile.id);
  if (pos >= 0) idx[pos] = entry; else idx.push(entry);
  await setIndex(idx);
  return data;
}

async function removeAccount(id) {
  await chrome.storage.local.remove(acctKey(id));
  const idx = (await getIndex()).filter((e) => e.id !== id);
  await setIndex(idx);
}

// ---------- jobs (long, port-driven with progress) ----------
function post(port, m) { try { port.postMessage(m); } catch (_) {} }

// A crawl is "complete" only if it reached the end AND returned roughly as many
// users as Instagram reports. This is the guard against a rate-limit-truncated
// crawl being mistaken for a real mass unfollow.
function countComplete(got, reported) {
  if (reported == null) return true;             // unknown count -> trust reaching the end
  if (reported <= 30) return got >= reported - 2; // tiny lists: allow a little churn
  return got >= Math.floor(reported * 0.9) - 50;  // allow ~10% drift on big lists
}

async function fullCrawl(profile, port, ctx, settings) {
  const mk = (phase) => ({
    pageSize: settings.pageSize,
    pageDelayMs: settings.pageDelayMs,
    shouldAbort: () => ctx.aborted,
    onWait: (s) => post(port, { t: 'progress', phase, wait: s }),
  });

  // following first (usually small -> quick feedback)
  post(port, { t: 'progress', phase: 'following', count: 0 });
  const followingRes = await crawlList(profile.id, 'following', Object.assign(mk('following'), {
    onPage: (c) => post(port, { t: 'progress', phase: 'following', count: c }),
  }));

  post(port, { t: 'progress', phase: 'followers', count: 0, total: profile.followerCount });
  const followersRes = await crawlList(profile.id, 'followers', Object.assign(mk('followers'), {
    onPage: (c) => post(port, { t: 'progress', phase: 'followers', count: c, total: profile.followerCount }),
  }));

  const followersComplete = followersRes.complete && countComplete(followersRes.users.length, profile.followerCount);
  const followingComplete = followingRes.complete && countComplete(followingRes.users.length, profile.followingCount);
  return {
    followers: followersRes.users,
    following: followingRes.users,
    followersComplete,
    followingComplete,
    complete: followersComplete && followingComplete,
  };
}

async function runJob(msg, port, ctx) {
  const settings = await getSettings();

  if (msg.action === 'recent') {
    const profile = await lookupProfile(msg.username);
    if (!profile.canFetch) throw errWith('PRIVATE', 'This is a private account you do not follow, so its lists are hidden.');
    const depth = Math.max(1, msg.depth || settings.recentDepth);
    const common = {
      pageSize: settings.pageSize,
      pageDelayMs: settings.pageDelayMs,
      maxPages: depth,
      shouldAbort: () => ctx.aborted,
    };
    // newest followers (fast: first `depth` pages, newest-first)
    post(port, { t: 'progress', phase: 'followers', count: 0 });
    const fRes = await crawlList(profile.id, 'followers', Object.assign({}, common, {
      onWait: (s) => post(port, { t: 'progress', phase: 'followers', wait: s }),
      onPage: (c) => post(port, { t: 'progress', phase: 'followers', count: c }),
    }));
    // newest following (most recently followed accounts)
    post(port, { t: 'progress', phase: 'following', count: 0 });
    const gRes = await crawlList(profile.id, 'following', Object.assign({}, common, {
      onWait: (s) => post(port, { t: 'progress', phase: 'following', wait: s }),
      onPage: (c) => post(port, { t: 'progress', phase: 'following', count: c }),
    }));
    return {
      kind: 'recent', profile,
      followers: fRes.users, following: gRes.users,
      followersComplete: fRes.complete, followingComplete: gRes.complete,
    };
  }

  if (msg.action === 'analyze') {
    const profile = await lookupProfile(msg.username);
    if (!profile.canFetch) throw errWith('PRIVATE', 'This is a private account you do not follow, so its lists are hidden.');
    const cr = await fullCrawl(profile, port, ctx, settings);
    const sets = computeSets(cr.followers, cr.following);
    return {
      kind: 'analyze', profile,
      followers: cr.followers, following: cr.following,
      complete: cr.complete, followersComplete: cr.followersComplete, followingComplete: cr.followingComplete,
      got: { followers: cr.followers.length, following: cr.following.length },
      ...sets,
    };
  }

  if (msg.action === 'track') {
    const profile = await lookupProfile(msg.username);
    if (!profile.canFetch) throw errWith('PRIVATE', 'This is a private account you do not follow, so its lists are hidden.');
    const prev = await getAccount(profile.id);
    const cr = await fullCrawl(profile, port, ctx, settings);
    // never overwrite an existing full baseline with a truncated crawl (either list)
    if (prev && prev.complete && !cr.complete) {
      throw errWith('INCOMPLETE', 'Instagram cut the crawl short (' + cr.followers.length +
        ' of ~' + (profile.followerCount || '?') + ' followers). Your existing tracked data was kept. Raise the delay in Settings and try again.');
    }
    await persistSnapshot(profile, cr.followers, cr.following, prev, cr.complete);
    const sets = computeSets(cr.followers, cr.following);
    return { kind: 'track', profile, complete: cr.complete, counts: { followers: cr.followers.length, following: cr.following.length }, ...sets };
  }

  if (msg.action === 'sync') {
    const prev = await getAccount(msg.id);
    if (!prev) throw errWith('NOT_TRACKED', 'That account is not being tracked.');
    const profile = await lookupProfile(prev.profile.username);
    if (!profile.canFetch) throw errWith('PRIVATE', 'This account is now private and you do not follow it.');
    // The lookup is by username (the only key IG exposes). If that username now
    // resolves to a DIFFERENT numeric id, it changed hands — refuse to diff two
    // different accounts.
    if (String(profile.id) !== String(prev.profile.id)) {
      throw errWith('ID_CHANGED', '@' + prev.profile.username + ' now points to a different account. Untrack and re-add it.');
    }
    const cr = await fullCrawl(profile, port, ctx, settings);

    // Guard: a truncated crawl (followers OR following) must NOT be diffed or
    // persisted, or it would report real accounts as unfollows and corrupt the
    // baseline. Require BOTH lists complete.
    if (!cr.complete) {
      return { kind: 'sync', incomplete: true, got: cr.followers.length, expected: profile.followerCount };
    }

    const followers = cr.followers, following = cr.following;

    // If the stored baseline itself was partial, don't diff against it — just
    // reset the baseline cleanly with this complete crawl (no false changes).
    if (prev.complete === false) {
      await persistSnapshot(profile, followers, following, prev, true);
      updateBadge(0);
      return { kind: 'sync', complete: true, reset: true, counts: { followers: followers.length, following: following.length } };
    }

    const changes = diffSnapshots(prev.followers, followers, prev.following, following);
    const anyChange = changes.gainedFollowers.length || changes.lostFollowers.length ||
                      changes.iFollowed.length || changes.iUnfollowed.length;
    const evt = anyChange ? { ts: Date.now(), ...changes } : null;
    await persistSnapshot(profile, followers, following, prev, true, evt); // single write, history included
    updateBadge(changes.lostFollowers.length);
    return { kind: 'sync', profile, complete: true, changes, counts: { followers: followers.length, following: following.length } };
  }

  throw errWith('BAD_ACTION', 'Unknown action: ' + msg.action);
}

function updateBadge(n) {
  try {
    chrome.action.setBadgeText({ text: n > 0 ? String(n) : '' });
    chrome.action.setBadgeBackgroundColor({ color: '#ff5470' });
  } catch (_) {}
}

// ---------- quick (one-shot) messages ----------
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    try {
      switch (msg.action) {
        case 'session': {
          const loggedIn = await isLoggedIn();
          const selfId = await getSelfId();
          const hasTab = !!(await findIgTab());
          updateBadge(0); // opening the popup acknowledges any pending badge
          sendResponse({ ok: true, loggedIn, selfId, hasTab });
          break;
        }
        case 'listTracked': {
          const idx = await getIndex();
          sendResponse({ ok: true, list: idx });
          break;
        }
        case 'getAccount': {
          const data = await getAccount(msg.id);
          sendResponse({ ok: true, data });
          break;
        }
        case 'removeAccount': {
          await removeAccount(msg.id);
          updateBadge(0);
          sendResponse({ ok: true });
          break;
        }
        case 'getSettings': {
          sendResponse({ ok: true, settings: await getSettings() });
          break;
        }
        case 'saveSettings': {
          const cur = await getSettings();
          const next = Object.assign(cur, msg.settings || {});
          await chrome.storage.local.set({ [K_SETTINGS]: next });
          sendResponse({ ok: true, settings: next });
          break;
        }
        case 'storageInfo': {
          const bytes = await chrome.storage.local.getBytesInUse(null);
          const idx = await getIndex();
          sendResponse({ ok: true, bytes, accounts: idx.length });
          break;
        }
        case 'wipe': {
          await chrome.storage.local.clear();
          updateBadge(0);
          sendResponse({ ok: true });
          break;
        }
        default:
          sendResponse({ ok: false, error: 'unknown action' });
      }
    } catch (e) {
      sendResponse({ ok: false, error: (e && e.message) || String(e), code: e && e.code });
    }
  })();
  return true; // async
});

// ---------- long jobs over a Port (keeps SW alive while popup open) ----------
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'fr') return;
  const ctx = { aborted: false };
  port.onMessage.addListener((msg) => {
    if (msg && msg.action === 'cancel') { ctx.aborted = true; return; }
    ctx.aborted = false; // fresh start per job so a prior Cancel doesn't poison the next one
    (async () => {
      try {
        const data = await runJob(msg, port, ctx);
        post(port, { t: 'result', reqId: msg.reqId, data });
      } catch (e) {
        post(port, {
          t: 'error',
          reqId: msg.reqId,
          code: (e && e.code) || 'ERROR',
          message: (e && e.message) || String(e),
          partial: e && e.partial,
        });
      }
    })();
  });
  port.onDisconnect.addListener(() => { ctx.aborted = true; });
});

chrome.runtime.onInstalled.addListener(() => { updateBadge(0); });
