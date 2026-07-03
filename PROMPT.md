# Master prompt — Instagram follower tracker extension

Copy everything in the block below into Claude Code (or any capable coding
agent) to build this extension from scratch. It is written to produce a working
Manifest V3 extension on the first pass, with the real Instagram API details and
the gotchas that usually break these tools already baked in.

---

```
Build a Manifest V3 browser extension (works in both Chrome and Brave) called
"Follower Radar" that tracks Instagram followers using MY OWN logged-in session.
No backend, no third-party servers, no passwords. All data stays in
chrome.storage.local. This is a personal analytics tool for my own account.

CORE FEATURES
1. Search any Instagram username and show who does NOT follow them back
   (accounts they follow that don't follow them), plus one-way "fans"
   (follow them, they don't follow back) and mutuals.
2. Track unfollowers over time: "Add to Tracked" snapshots an account's
   followers + following. Each "Sync" re-fetches and diffs against the last
   snapshot to report who unfollowed, who I unfollowed, new followers, and
   possible blocks/deactivations (inferred, labeled approximate).
3. Newest followers view: list the most recent followers newest-to-oldest.
   Followers gained AFTER tracking starts get an exact date; older ones fall
   back to Instagram's own newest-first list order. Make the ordering caveat
   explicit in the UI.

INSTAGRAM INTERNAL API (verified — use exactly these)
- Resolve username -> id:
  GET https://www.instagram.com/api/v1/users/web_profile_info/?username=NAME
  Response at data.user: id is a STRING; follower count is
  edge_followed_by.count, following count is edge_follow.count; also is_private,
  is_verified, followed_by_viewer. There is no flat follower_count here.
- My own id is simply the `ds_user_id` cookie (no lookup needed).
- Followers / following lists:
  GET https://www.instagram.com/api/v1/friendships/{ID}/followers/?count=50&search_surface=follow_list_page
  GET https://www.instagram.com/api/v1/friendships/{ID}/following/?count=50&search_surface=follow_list_page
  Paginate with &max_id={next_max_id}. Response: users[] (each has pk which may
  be an integer and pk_id which is its string form, username, full_name,
  is_private, is_verified), next_max_id, big_list, status. STOP when next_max_id
  is absent or big_list === false. Normalize pk/pk_id to a STRING key.
- REQUIRED headers on every call: x-ig-app-id: 936619743392459 (mandatory —
  omitting it returns a 403 / login HTML, the #1 silent failure), x-csrftoken
  set from the csrftoken cookie, x-requested-with: XMLHttpRequest, and
  credentials:'include' so session cookies ride along.
- Use the www.instagram.com host, NOT i.instagram.com, from the browser.

ARCHITECTURE (this matters for reliability)
- Service worker orchestrates (storage, diffing, messaging, pacing).
- Run the actual authenticated fetch INSIDE an open instagram.com tab via
  chrome.scripting.executeScript({ world: 'MAIN', func }) — a real first-party
  same-origin request that carries all cookies and passes anti-bot checks. The
  injected async func reads csrftoken from document.cookie, does the fetch, and
  returns { status, body }. A direct service-worker fetch(credentials:'include')
  is the FALLBACK only (SameSite can drop cookies from the extension origin).
  Read the injected result at executeScript(...)[0].result.
- manifest: manifest_version 3; host_permissions
  ["https://www.instagram.com/*","https://i.instagram.com/*"]; permissions
  ["cookies","storage","unlimitedStorage","scripting","tabs"]. Instagram hosts
  go in host_permissions only. chrome.cookies.get needs both the cookies
  permission and the host permission.
- Long jobs run over a chrome.runtime Port so the popup can stream progress and
  the connection keeps the SW alive while the popup is open. Persist the
  pagination cursor so a closed popup / killed SW can resume.

CORRECTNESS RULES (do not skip)
- Unfollower detection is snapshot+diff ONLY. Instagram's list order is a
  heuristic (roughly newest-first, not guaranteed) — use it only for display,
  never for detecting unfollows.
- CRITICAL data-integrity guard: a rate-limit-truncated crawl must never be
  mistaken for a mass unfollow. Treat a crawl as "complete" only if it reached
  the end AND returned at least ~90% of the follower count Instagram reports.
  On Sync, if the fresh followers crawl is incomplete, do NOT diff and do NOT
  overwrite the stored baseline — tell me to retry with a bigger delay. If the
  stored baseline was itself partial, reset it from a fresh complete crawl
  without reporting false changes.
- firstSeen map: on the first snapshot mark every follower as baseline (unknown
  date); on later syncs stamp genuinely new followers with the current time so
  the newest-followers view gains exact dates over time.

RATE LIMITS
- 50 per page (jitter 40-60). Delay 2-5s between pages with random jitter.
- On HTTP 429 or a "feedback_required / please wait" JSON body: stop, back off
  exponentially starting ~60s (double each retry, cap ~15 min), then resume the
  same cursor. Honor a cancel/abort during the backoff wait.
- A very large account (tens of thousands) can't be fully crawled in one burst;
  pace it, show progress with an ETA, and make the newest-followers view work
  from just the first 2-3 pages so it's instant regardless of size.

STORAGE
- chrome.storage.local + unlimitedStorage. Store compact user records
  {i:id, u:username, n:name, v:verified, p:private}. Keep current
  followers+following per tracked account, a firstSeen map, and a bounded
  change history (last ~60 syncs). Never use chrome.storage.sync.

UI (popup, ~390px, dark, Instagram-gradient accents)
- Top: session status ("signed in / log into instagram.com"), search box.
- Search -> instant profile card + newest-followers list (fast, first pages).
  Other tabs (Not following back / Fans / Mutuals) offer a "Run full scan"
  button since they need the complete lists. An "Add to Tracked" button.
- Home: list of tracked accounts with last-sync time; click -> detail with
  stat tiles, a Changes timeline (unfollowed you / you unfollowed / new / maybe
  blocked, tagged and dated), a Newest-followers tab, a Not-following-back tab,
  Sync now, and Untrack.
- Settings: page delay + page size, storage usage, and an erase-all-data button
  with a plain-language privacy note. Letter-avatars only (do not load remote
  images — keeps everything local). No em dashes anywhere in the UI copy.

DELIVERABLES: manifest.json, background.js (service worker), popup.html,
popup.css, popup.js, icons (16/48/128), and a README with load-unpacked
instructions for Chrome and Brave plus an honest note that this uses Instagram's
undocumented endpoints via my own session (against their ToS, like every
"who unfollowed me" tool) and can hit rate limits on big accounts.
```

---

## Why these specifics

Everything in the prompt was verified against how Instagram's web API and
Manifest V3 actually behave in 2025-2026. The three things that most often make
a hand-rolled version fail:

1. **Forgetting `x-ig-app-id: 936619743392459`** — you get a 403 or a login page
   instead of JSON and it looks like nothing works.
2. **Fetching from the service worker instead of the page** — cookies get
   dropped by SameSite from the `chrome-extension://` origin on some builds.
   Running the fetch inside the instagram.com tab avoids it.
3. **Trusting list order / not guarding truncated crawls** — a rate-limited
   partial crawl gets misread as a mass unfollow. The completeness guard is the
   fix.
