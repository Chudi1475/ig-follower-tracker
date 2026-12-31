// Run with: node --test
// Needs Playwright with Chromium (npm i -D playwright && npx playwright install chromium).
// Skipped automatically if Playwright is not installed.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

let chromium = null;
try { ({ chromium } = require('playwright')); } catch (_) { /* skipped below */ }

const POPUP = 'file://' + path.join(__dirname, '..', 'popup.html');
const u = (name) => ({ i: name, u: name, n: '', v: false, p: false });

// One stored sync event, shaped exactly like background.js diffSnapshots():
// "blocker" dropped out of both lists, so it is in lostFollowers, iUnfollowed
// and possibleBlocks. "quitter" only unfollowed; "dropped" was only unfollowed by you.
const ACCOUNT = {
  profile: { id: '1', username: 'me', fullName: '', followerCount: 2, followingCount: 1 },
  addedAt: 1, lastSyncAt: Date.now(), complete: true,
  followers: [u('keeper')], following: [u('keeper')],
  firstSeen: {}, firstSeenFollowing: {},
  history: [{
    ts: Date.now(),
    gainedFollowers: [],
    lostFollowers: [u('blocker'), u('quitter')],
    iFollowed: [],
    iUnfollowed: [u('blocker'), u('dropped')],
    possibleBlocks: [u('blocker')],
  }],
};

function stubChrome(account) {
  window.chrome = {
    runtime: {
      sendMessage: (msg, cb) => {
        if (msg.action === 'listTracked') return cb({ ok: true, list: [{ id: '1', username: 'me', fullName: '', followerCount: 1, lastSyncAt: Date.now() }] });
        if (msg.action === 'getAccount') return cb({ ok: true, data: account });
        cb({ ok: true, loggedIn: true });
      },
      connect: () => ({ onMessage: { addListener() {} }, onDisconnect: { addListener() {} }, postMessage() {} }),
    },
  };
}

test('a possible block is listed once, not also as "you unfollowed"', { skip: !chromium && 'playwright not installed' }, async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.addInitScript(stubChrome, ACCOUNT);
    await page.goto(POPUP);
    await page.click('#trackedList .tracked-item');
    await page.waitForSelector('#detailList .user-row');
    const rows = await page.$$eval('#detailList .user-row', (els) => els.map((r) =>
      r.querySelector('.uname span').textContent + ': ' + r.querySelector('.row-tag').textContent));
    assert.deepStrictEqual(rows.sort(), [
      'blocker: maybe blocked',
      'dropped: you unfollowed',
      'quitter: unfollowed you',
    ]);
  } finally {
    await browser.close();
  }
});
