// Run with: node --test
// Needs Playwright with Chromium (npm i -D playwright && npx playwright install chromium).
// Skipped automatically if Playwright is not installed.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

let chromium = null;
try { ({ chromium } = require('playwright')); } catch (_) { /* skipped below */ }

const POPUP = 'file://' + path.join(__dirname, '..', 'popup.html');
const u = (i) => ({ i: String(i), u: 'user' + i, n: '', v: false, p: false });

// Stub the extension APIs: a scan of someone else's account (no show_many, so
// not-following-back needs a followers read), then a followers read that
// Instagram cut short.
function stubChrome(scenario) {
  const reply = {
    scan: {
      kind: 'scan', method: 'need_followers', followingComplete: true,
      nonFollowers: null, mutuals: null,
      profile: { id: '1', username: 'someone', fullName: '', followerCount: 300, followingCount: 3, isSelf: false },
      following: [{ i: '10', u: 'user10' }, { i: '11', u: 'user11' }, { i: '12', u: 'user12' }],
    },
    scanFollowers: scenario.scanFollowers,
  };
  window.chrome = {
    runtime: {
      sendMessage: (msg, cb) => cb(msg.action === 'listTracked' ? { ok: true, list: [] } : { ok: true, loggedIn: true }),
      connect: () => {
        const listeners = [];
        return {
          onMessage: { addListener: (f) => listeners.push(f) },
          onDisconnect: { addListener: () => {} },
          postMessage: (m) => setTimeout(() => listeners.forEach((f) => f({ t: 'result', reqId: m.reqId, data: reply[m.action] }))),
        };
      },
    },
  };
}

async function runScenario(scanFollowers) {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.addInitScript(stubChrome, { scanFollowers });
    await page.goto(POPUP);
    await page.fill('#usernameInput', 'someone');
    await page.click('#analyzeBtn');
    await page.click('#resultList button.primary'); // "Scan followers"
    await page.waitForFunction(() => document.getElementById('cntFollowers').textContent !== '');
    return {
      note: await page.textContent('#listNote'),
      rows: await page.$$eval('#resultList .user-row .uname span:first-child', (els) => els.map((e) => e.textContent)),
    };
  } finally {
    await browser.close();
  }
}

test('not-following-back from a PARTIAL followers read is labelled partial', { skip: !chromium && 'playwright not installed' }, async () => {
  // Only 1 of ~300 followers came back; user11 and user12 may well follow back.
  const res = await runScenario({ kind: 'scanFollowers', followers: [u(10)], followersComplete: false, got: 1 });
  assert.deepStrictEqual(res.rows, ['user11', 'user12']);
  assert.match(res.note, /partial/i);
});

test('not-following-back from a COMPLETE followers read has no partial label', { skip: !chromium && 'playwright not installed' }, async () => {
  const res = await runScenario({ kind: 'scanFollowers', followers: [u(10)], followersComplete: true, got: 1 });
  assert.deepStrictEqual(res.rows, ['user11', 'user12']);
  assert.doesNotMatch(res.note, /partial/i);
});
