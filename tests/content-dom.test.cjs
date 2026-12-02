const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

// Run the actual content script with a minimal DOM double. This tests
// eligibility and insertion logic, not browser selector engine behavior.
const source = fs.readFileSync(require('node:path').join(__dirname, '../extension/content.js'), 'utf8');

function fixture(ancestors, { semantic = true, nested = false } = {}) {
  const selectors = new Set(ancestors);
  const toolbar = { children: [], closest: () => null, append(...nodes) { this.children.push(...nodes); } };
  const before = [];
  const block = {
    isConnected: true,
    closest(selector) {
      return selector.split(',').some(s => selectors.has(s.trim()) ||
        (s.trim() === '[data-code-block="true"]' && (semantic || nested))) ? this : null;
    },
    matches(selector) { return selector === (semantic ? '[data-code-block="true"]' : 'pre'); },
    querySelector(selector) { return selector === '[data-code-block-controls]' ? (semantic ? toolbar : null) : {}; },
    before(node) { before.push(node); },
    after() {}
  };
  const document = {
    body: {},
    querySelectorAll: () => [block],
    createElement: () => ({
      isConnected: true,
      append() {}, setAttribute() {}, addEventListener() {}, remove() {}
    })
  };
  let mutation;
  vm.runInNewContext(source, {
    document,
    MutationObserver: class { constructor(cb) { mutation = cb; } observe() {} },
    requestAnimationFrame: cb => cb()
  });
  mutation();
  return toolbar.children.length + before.length;
}

for (const selector of [
  '[data-message-author-role]',
  '[data-chatgpt-assistant-response]',
  '[data-markdown-text-style="assistant-message"]'
]) {
  test('decorates once: ' + selector, () => assert.equal(fixture([selector]), 1));
  test('excludes editable message: ' + selector, () =>
    assert.equal(fixture([selector, '[data-composer-markdown]']), 0));
}
test('excludes composer without message container', () =>
  assert.equal(fixture(['[data-composer-markdown]']), 0));
test('excludes unrelated code', () => assert.equal(fixture([]), 0));
test('excludes nested pre', () =>
  assert.equal(fixture(['[data-chatgpt-assistant-response]'], {semantic:false,nested:true}), 0));
test('supports standalone legacy pre', () =>
  assert.equal(fixture(['[data-message-author-role]'], {semantic:false}), 1));
test('excludes Mentor output', () =>
  assert.equal(fixture(['[data-chatgpt-assistant-response]', '.mentor-controls']), 0));
