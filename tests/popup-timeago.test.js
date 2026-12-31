// Run with: node --test   (from the repo root, Node 18+)
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

// popup.js is a plain browser script; load it with a stub document so its
// top-level functions become globals of the sandbox.
function loadPopup() {
  const ctx = { document: { addEventListener() {} }, console };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'popup.js'), 'utf8'), ctx);
  return ctx;
}

const DAY = 86400000;

test('timeAgo never reports "0y ago"', () => {
  const { timeAgo } = loadPopup();
  for (let d = 300; d <= 400; d++) {
    assert.notStrictEqual(timeAgo(Date.now() - d * DAY), '0y ago', d + ' days');
  }
});

test('timeAgo boundaries around one year', () => {
  const { timeAgo } = loadPopup();
  assert.strictEqual(timeAgo(Date.now() - 359 * DAY), '11mo ago');
  assert.strictEqual(timeAgo(Date.now() - 362 * DAY), '1y ago');
  assert.strictEqual(timeAgo(Date.now() - 365 * DAY), '1y ago');
  assert.strictEqual(timeAgo(Date.now() - 800 * DAY), '2y ago');
});

test('timeAgo short ranges are unchanged', () => {
  const { timeAgo } = loadPopup();
  assert.strictEqual(timeAgo(Date.now() - 5 * 1000), 'just now');
  assert.strictEqual(timeAgo(Date.now() - 3 * DAY), '3d ago');
  assert.strictEqual(timeAgo(Date.now() - 14 * DAY), '2w ago');
  assert.strictEqual(timeAgo(Date.now() - 60 * DAY), '2mo ago');
});
