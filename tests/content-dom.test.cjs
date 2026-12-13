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

test('observer skips composer mutations and detects new code blocks', () => {
  let callback, scans=0;
  const document={body:{},querySelectorAll(){scans++;return [];}};
  vm.runInNewContext(source,{
    document,
    MutationObserver:class {constructor(cb){callback=cb;} observe(){}},
    requestAnimationFrame:cb=>cb()
  });
  const code={nodeType:1,matches:s=>s.includes('pre')&&!s.includes('.mentor-controls'),querySelector:()=>null};
  callback([{target:{nodeType:1,closest:()=>({})},addedNodes:[code],removedNodes:[]}]);
  assert.equal(scans,1);
  callback([{target:{nodeType:1,closest:()=>null},addedNodes:[code],removedNodes:[]}]);
  assert.equal(scans,2);
});
test('composer accepts attachment paste without editor text changes and falls back only when unhandled', () => {
  for(const mode of ['handled','unhandled','attachment']){
    let nativeCalls=0, pasteCalls=0;
    const editor={
      textContent:'draft',isConnected:true,closest:()=>null,
      getBoundingClientRect:()=>({width:1,height:1}),focus(){},
      dispatchEvent(event){
        pasteCalls++;
        assert.equal(event.clipboardData.value,'\\nresult');
        if(mode==='handled')this.textContent+='\\nresult';
        return mode==='unhandled';
      }
    };
    const sidebar={};
    const document={body:{},activeElement:editor,
      querySelectorAll:s=>s.includes('prompt-textarea')?[editor]:[],
      createRange:()=>({selectNodeContents(){},collapse(){}}),
      execCommand(){nativeCalls++;return true;}
    };
    vm.runInNewContext(source,{
      document,MentorSidebar:sidebar,performance:{now:()=>0},console:{debug(){}},
      getComputedStyle:()=>({visibility:'visible'}),HTMLTextAreaElement:class {},
      getSelection:()=>({removeAllRanges(){},addRange(){}}),
      ClipboardEvent:class {constructor(type,options){Object.assign(this,options);}},
      DataTransfer:class {setData(type,value){this.value=value;}},
      MutationObserver:class {observe(){}},requestAnimationFrame:cb=>cb()
    });
    assert.equal(sidebar.insertResult('\\nresult'),true);
    assert.equal(pasteCalls,1);
    assert.equal(nativeCalls,mode==='unhandled'?1:0);
  }
});

test('execution duration preserves milliseconds and adds readable units', () => {
  const script = fs.readFileSync(require('node:path').join(__dirname, '../extension/execution.js'), 'utf8');
  const formatDuration = vm.runInNewContext(script + '\nMentorExecution.formatDuration');
  assert.equal(formatDuration(0), '0 ms');
  assert.equal(formatDuration(999), '999 ms');
  assert.equal(formatDuration(1000), '1000 ms (1s)');
  assert.equal(formatDuration(1234), '1234 ms (1.234s)');
  assert.equal(formatDuration(60000), '60000 ms (1m 0s)');
  assert.equal(formatDuration(80167), '80167 ms (1m 20s)');
  assert.equal(formatDuration(3661000), '3661000 ms (1h 1m 1s)');
});
