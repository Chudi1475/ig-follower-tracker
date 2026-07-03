# Follower Radar for Instagram

A Chrome / Brave extension that shows who doesn't follow you back, tracks
unfollowers over time, and lists your newest followers in order. It uses your
own logged-in Instagram session. Everything it stores stays in your browser.

No third-party servers. No passwords. Nothing leaves your machine.

---

## What it does

- **See who doesn't follow you back.** Search your own account and get the exact
  list of people you follow who don't follow you back, plus mutuals. For your own
  account this is fast and accurate: it reads your (small) following list and
  batch-checks follow-back status directly, so it never has to crawl your entire
  followers list. It also does fans (people who follow you that you don't follow
  back) and the raw followers/following lists on demand.
- **Track unfollowers over time.** Add an account to Tracked to snapshot its
  followers and following. Every time you Sync, it compares the fresh lists to
  the last snapshot and tells you who unfollowed, who you unfollowed, who's a
  new follower, and who *might* have blocked or deactivated. This is exact.
- **Newest followers / newest following (from tracking).** Instagram does not
  expose *when* anyone followed, and its list order is an engagement rank, not a
  date order, so a one-shot fetch cannot be truly chronological. What *is* real:
  once you're tracking, everyone who follows you (or that you follow) from that
  point on is captured with an exact date and shown newest-first. People who were
  already there before you started tracking can't be date-ordered, because that
  date never existed in the API.

## Install (load unpacked)

This is not on the Chrome Web Store, so you load it as an unpacked extension.

**Chrome**
1. Go to `chrome://extensions`.
2. Turn on **Developer mode** (top-right).
3. Click **Load unpacked** and select this `ig-follower-tracker` folder.
4. Pin the extension (puzzle icon → pin).

**Brave**
1. Go to `brave://extensions`.
2. Turn on **Developer mode** (top-right).
3. Click **Load unpacked** and select this folder.
4. Pin it from the extensions menu.

Then open **instagram.com in a tab and make sure you're logged in.** Keeping an
Instagram tab open is what makes the extension reliable — it runs its requests
from inside that tab, exactly like the real site does.

## How to use

1. Open **instagram.com**, logged in.
2. Click the Follower Radar icon.
3. Type a username and press **Search**. You'll get the profile and its newest
   followers instantly.
4. The **Not following back** and **Mutuals** tabs fill in automatically for
   your own account. **Followers** and **Fans** need a full followers read, so
   they show a **Scan followers** button (slow on big accounts).
5. To start tracking unfollowers, search your own account and press
   **＋ Add to Tracked**.
6. Later, open a tracked account and press **Sync now** to see what changed.

## Privacy

- All data lives in `chrome.storage.local`, on this device only.
- The extension reads Instagram through your existing browser session. It never
  sees or stores your password, and it never sends your data anywhere.
- It does not load remote images or call any server other than instagram.com.
- Erase everything anytime from Settings → *Erase all extension data*.

## Ordering, honestly

Instagram removed chronological follower order in 2021. The internal API returns
lists in an *engagement/relevance rank* (accounts you interact with float to the
top), not by date, and there is no parameter that flips it to newest-first on the
web. It also never exposes *when* a follow happened. So a single fetch cannot show
a true "recent followers" order, no matter what any tool claims.

The only real chronology comes from **snapshot diffing over time**: once you're
tracking an account, every sync detects exactly who is new since last time and
stamps them with a real date. Those show up newest-first with exact "followed you
X ago" labels. People who were already following before you started tracking are
shown in Instagram's order and clearly labeled as such — they can't be dated.

Unfollower detection never trusts list order — it's computed purely by diffing
snapshots, so it's exact.

## Rate limits and big accounts

Instagram throttles rapid list reading. The extension paces itself
(50 per page, a few seconds between pages, with jitter) and automatically backs
off if Instagram asks it to wait. Still:

- A full scan of a very large account (tens of thousands of followers) takes a
  while and must run with the popup open. If you close the popup, the scan stops
  and you start it again next time. The **newest followers** view does not need
  a full scan, so it's instant at any size.
- If you see a rate-limit pause, that's normal — let it wait it out.
- Go easy on celebrity-sized accounts; heavy scraping can trip Instagram's
  anti-automation checks on your session. Tune the pace in Settings.

## How it works (technical)

- **Manifest V3.** A service worker orchestrates; the actual API calls run in
  the page context of your open instagram.com tab via
  `chrome.scripting.executeScript({ world: 'MAIN' })`, so they're genuine
  first-party requests carrying your session cookies. A direct service-worker
  fetch is the fallback.
- Resolves usernames with `web_profile_info`, enumerates
  `friendships/{id}/followers` and `.../following` with cursor pagination.
- Normalizes each user to a compact `{id, username, name, verified, private}`
  record and stores snapshots plus a bounded change history per account.

## Disclaimer

This uses Instagram's internal (undocumented) endpoints via your own session,
which is against Instagram's Terms of Service, the same as every "who
unfollowed me" tool. It's a personal analytics utility; use it on your own
account at your own discretion. Instagram can change these endpoints at any
time.
