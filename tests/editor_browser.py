"""Real Chromium regression for global capture handlers and modal editing."""
import os
from pathlib import Path
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
with sync_playwright() as p:
    browser = p.chromium.launch(executable_path=os.environ.get("CHROMIUM_PATH"))
    page = browser.new_page()
    # Playwright wraps init scripts; explicitly expose the module only in this fixture.
    script = (ROOT / "extension/execution.js").read_text(encoding="utf-8")
    page.add_init_script(script="""
      const attach = Element.prototype.attachShadow;
      Element.prototype.attachShadow = function(options) {
        return attach.call(this, {...options, mode: "open"});
      };
    """ + script + "\nwindow.__mentorTestExecution = MentorExecution;\n")
    page.route("https://mentor.test/", lambda route: route.fulfill(
        content_type="text/html",
        body="""<textarea id="composer"></textarea><script>
        window.leaked = 0;
        for (const type of ['keydown','keypress','keyup','beforeinput','input','paste','copy','cut']) {
          window.addEventListener(type, e => {
            if (e.target.id !== 'composer') {
              window.leaked++;
              if (e.type === 'keydown' && e.key.length === 1) {
                e.preventDefault();
                document.querySelector('#composer').value += e.key;
              }
            }
          }, true);
        }
        </script>"""
    ))
    page.goto("https://mentor.test/")
    assert page.evaluate("typeof window.__mentorTestExecution.open") == "function"
    page.evaluate("""() => {
      window.result = 'pending';
      window.__mentorTestExecution.open({target:{label:'Test',url:'local'},source:'echo old',onInsert:text=>{document.querySelector('#composer').value+=text;return true;}})
        .then(value => window.result = value);
    }""")
    # The fixture exposes the shadow root for assertions; typing uses real keyboard events.
    page.keyboard.press("Control+a")
    page.keyboard.type("echo new")
    page.keyboard.press("End")
    page.keyboard.press("Enter")
    page.keyboard.type("pwd")
    assert page.locator("#composer").input_value() == ""
    assert page.evaluate("window.leaked") == 0
    page.keyboard.press("Control+Enter")
    page.wait_for_function("window.result !== 'pending'")
    assert page.evaluate("window.result.code") == "echo new\npwd"
    assert page.locator("dialog").is_visible()
    assert page.locator("#code").evaluate("(el) => el.readOnly")
    page.evaluate("window.result.progress({output:'partial'})")
    assert page.locator("#output").input_value() == "partial"
    page.keyboard.press("Control+Enter")
    page.evaluate("window.result.complete({result:{status:'ok',output:'final',exitCode:0},text:'full record',durationMs:12})")
    assert page.locator("#output").input_value() == "final"
    assert page.locator("#composer").input_value() == ""
    page.get_by_role("button", name="Insert output", exact=True).click()
    assert page.locator("#composer").input_value() == "final"
    assert page.locator("dialog").count() == 0
    page.evaluate("""() => {
      window.result = 'pending';
      window.__mentorTestExecution.open({target:{label:'Test',url:'local'},source:'pwd',
        onInsert:text=>{document.querySelector('#composer').value+=text;return true;}})
        .then(value => window.result = value);
    }""")
    page.get_by_role("button", name="Execute", exact=True).click()
    page.wait_for_function("window.result !== 'pending'")
    page.evaluate("window.result.complete({result:{status:'error',output:'bad',exitCode:1},text:'full record',durationMs:12})")
    page.get_by_role("button", name="Insert code and output").click()
    assert page.locator("#composer").input_value() == "finalfull record"
    page.evaluate("""() => {
      window.result = 'pending';
      window.__mentorTestExecution.open({target:{label:'Test',url:'local'},source:'pwd'})
        .then(value => window.result = value);
    }""")
    page.get_by_role("button", name="Execute", exact=True).click()
    page.wait_for_function("window.result !== 'pending'")
    page.get_by_role("button", name="Close", exact=True).click()
    page.evaluate("window.result.complete({result:{status:'ok',output:'late'},text:'late',durationMs:12})")
    assert page.locator("dialog").count() == 0
    assert page.locator("#composer").input_value() == "finalfull record"
    page.evaluate("""() => {
      window.result = 'pending';
      window.stopCount = 0;
      window.__mentorTestExecution.open({target:{label:'Test',url:'local'},source:'pwd',onInsert:()=>false})
        .then(value => window.result = value);
    }""")
    page.get_by_role("button", name="Execute", exact=True).click()
    page.wait_for_function("window.result !== 'pending'")
    page.evaluate("window.result.setStop(async()=>{window.stopCount++})")
    page.get_by_role("button", name="Stop", exact=True).click()
    assert page.evaluate("window.stopCount") == 1
    page.evaluate("window.result.complete({result:{status:'cancelled',output:'partial'},text:'cancelled',durationMs:12})")
    page.get_by_role("button", name="Insert code and output").click()
    assert page.locator("dialog").is_visible()
    assert page.locator("#output").input_value() == "partial"
    assert page.locator("#composer").input_value() == "finalfull record"
    page.get_by_role("button", name="Close", exact=True).click()
    page.locator("#composer").fill("")
    page.locator("#composer").press_sequentially("normal chat")
    assert page.locator("#composer").input_value() == "normal chat"
    page.evaluate("""() => {
      window.result = 'pending';
      window.__mentorTestExecution.open({target:{label:'Test',url:'local'},source:'pwd'})
        .then(value => window.result = value);
    }""")
    page.keyboard.press("Escape")
    page.wait_for_function("window.result === null")
    # Opening the dialog must not wait for a cold service worker.
    page.evaluate("""() => {
      window.result = 'pending';
      window.__mentorTestExecution.open({
        source:'echo original',
        loadTarget:()=>new Promise(resolve=>{window.resolveTarget=resolve;})
      }).then(value=>window.result=value);
    }""")
    assert page.locator("dialog").is_visible()
    assert page.locator("#target").inner_text() == "Loading REPL target…"
    assert page.get_by_role("button", name="Execute", exact=True).is_disabled()
    page.locator("#code").fill("echo edited")
    page.keyboard.press("Control+Enter")
    assert page.evaluate("window.result") == "pending"
    page.evaluate("window.resolveTarget({label:'Delayed',url:'local',persistent:true})")
    assert page.get_by_role("button", name="Execute", exact=True).is_enabled()
    assert page.locator("#code").input_value() == "echo edited"
    page.get_by_role("button", name="Execute", exact=True).click()
    assert page.evaluate("window.result.code") == "echo edited"
    assert page.evaluate("window.result.target.label") == "Delayed"
    page.get_by_role("button", name="Close", exact=True).click()
    page.evaluate("""() => {
      window.result = 'pending';
      window.__mentorTestExecution.open({
        source:'pwd',loadTarget:()=>Promise.reject(new Error('Target unavailable'))
      }).then(value=>window.result=value);
    }""")
    page.wait_for_function("document.querySelector('[data-mentor-dialog]').shadowRoot.querySelector('#target').textContent === 'Target unavailable'")
    assert page.get_by_role("button", name="Execute", exact=True).is_disabled()
    page.get_by_role("button", name="Cancel", exact=True).click()
    assert page.evaluate("window.result") is None
    browser.close()
print("PASS: modal keyboard isolation")
