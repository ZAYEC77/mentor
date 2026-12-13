/* Shared formatting and native modal UI. */
const MentorExecution = (() => {
  function fence(value, language = "") {
    const text = String(value);
    let longest = 2;
    for (const match of text.matchAll(/\x60+/g)) longest = Math.max(longest, match[0].length);
    const delimiter = "\x60".repeat(longest + 1);
    return delimiter + language + "\n" + text + (text.endsWith("\n") ? "" : "\n") + delimiter;
  }
  function formatDuration(ms) {
    const raw = ms + " ms";
    if (!Number.isFinite(ms) || ms < 1000) return raw;
    const seconds = Math.floor(ms / 1000);
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor(seconds / 60) % 60;
    const remainder = seconds % 60;
    const readable = hours ? hours + "h " + minutes + "m " + remainder + "s"
      : minutes ? minutes + "m " + remainder + "s"
      : (ms / 1000).toFixed(3).replace(/0+$/, "").replace(/\.$/, "") + "s";
    return raw + " (" + readable + ")";
  }
  function format({result, code, modified, language}) {
    const flags = [modified && "Command edited before execution", result.sessionCreated && "New session", result.sessionLost && "Session lost; next execution starts fresh", result.truncated && "Output truncated"].filter(Boolean);
    return "\n" + (flags.length ? flags.join("; ") + "\n" : "") +
      (result.unconfirmed ? "\nExecution outcome unknown; do not retry automatically.\n\nRequested code:\n" : "\nExecuted code:\n") +
      fence(code, language) + (result.unconfirmed ? "\n\nRequest error:\n" : "\n\nOutput:\n") +
      fence(result.output ?? "", "text") + "\n" +
      (Number.isInteger(result.exitCode) ? "Exit code: " + result.exitCode + "\n" : "");
  }
  let active = false;
  let intercept = null;
  // Install before the page's capture-phase shortcut handlers. A listener
  // inside the shadow dialog runs too late for document/window capture.
  if (typeof window !== "undefined") {
    for (const type of ["keydown", "keypress", "keyup", "beforeinput", "input", "copy", "cut", "paste", "compositionstart", "compositionupdate", "compositionend"]) {
      window.addEventListener(type, event => intercept?.(event), true);
    }
  }
  function open({target, loadTarget, source = "", reset = false, isCurrent = () => true, onInsert = () => false}) {
    if (active) return Promise.resolve(null);
    active = true;
    const previous = document.activeElement;
    const host = document.createElement("div");
    host.dataset.mentorDialog = "";
    const shadow = host.attachShadow({mode: "closed"});
    const style = document.createElement("style");
    style.textContent = ":host{color-scheme:light dark;font:14px system-ui,sans-serif}dialog{box-sizing:border-box;width:min(680px,calc(100vw - 32px));max-height:calc(100dvh - 32px);overflow:auto;border:1px solid GrayText;border-radius:14px;padding:22px;background:Canvas;color:CanvasText;box-shadow:0 15px 60px #0005}dialog::backdrop{background:#0008}h2{font-size:19px;margin:0 0 8px}p{margin:8px 0;color:GrayText;overflow-wrap:anywhere}label{display:block;margin:16px 0 6px;font-weight:500}textarea{box-sizing:border-box;width:100%;min-height:180px;max-height:45dvh;resize:vertical;padding:12px;border:1px solid GrayText;border-radius:8px;background:Canvas;color:CanvasText;font:13px/1.6 ui-monospace,SFMono-Regular,monospace;tab-size:4}button{font:inherit;cursor:pointer;border:1px solid GrayText;border-radius:7px;padding:8px 13px;background:Canvas;color:CanvasText}button:disabled{opacity:.5;cursor:default}button:focus-visible,textarea:focus-visible{outline:2px solid Highlight;outline-offset:2px}.primary{background:Highlight;color:HighlightText;border-color:Highlight}.row{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap}.footer{display:flex;justify-content:flex-end;gap:8px;margin-top:18px;flex-wrap:wrap}#output{min-height:140px} [hidden]{display:none!important}.check{display:flex;align-items:center;gap:8px;font-weight:400}small{color:GrayText}.restore{padding:4px 8px;font-size:12px}";
    const dialog = document.createElement("dialog");
    dialog.setAttribute("aria-labelledby", "mentor-title");
    dialog.innerHTML = reset
      ? '<h2 id="mentor-title">Reset REPL session?</h2><p id="target"></p><p>Interpreter state will be lost.</p><div class="footer"><button id="cancel" autofocus>Cancel</button><button id="execute" class="primary">Reset session</button></div>'
      : '<h2 id="mentor-title">Execute with Mentor</h2><p id="target"></p><div class="row"><label for="code">Code to execute</label><button id="restore" class="restore">Restore original</button></div><textarea id="code" spellcheck="false" autocapitalize="off" autocomplete="off" autofocus></textarea><div class="row"><small id="count"></small><small>Ctrl / Cmd + Enter to execute</small></div><div id="timeout-row" hidden><label for="timeout">Timeout (seconds)</label><input id="timeout" type="number" min="1" step="1"></div><section id="result" hidden><label for="output">Execution output</label><textarea id="output" readonly spellcheck="false"></textarea><p id="execution-status" role="status"></p></section><div class="footer"><button id="stop" hidden>Stop</button><button id="cancel">Cancel</button><button id="insert-output" hidden>Insert output</button><button id="insert-full" class="primary" hidden>Insert code and output</button><button id="execute" class="primary">Execute</button></div>';
    shadow.append(style, dialog);
    const $ = id => dialog.querySelector("#" + id);
    let targetReady = !!target;
    const renderTarget = () => { $("target").textContent = target.label + " · " + target.url + (target.persistent ? " · Persistent session" : " · Stateless"); };
    if (targetReady) renderTarget(); else $("target").textContent = "Loading REPL target…";
    const editor = $("code");
    const timeout = $("timeout");
    let timeoutEnabled = false;
    const configureTimeout = () => {
      timeoutEnabled = !!(timeout && target?.asyncExecution && Number.isInteger(target.maxTimeout) && target.maxTimeout>=1);
      if(timeoutEnabled){$("timeout-row").hidden=false;timeout.max=String(target.maxTimeout);timeout.value=String(target.defaultTimeout??target.maxTimeout);}
    };
    configureTimeout();
    $("execute").disabled = !targetReady;
    let updateEditor = () => {};
    let approved = false, completed = false, fullText = "", outputText = "", stopExecution = null;
    if (editor) {
      editor.value = source;
      const update = () => {
        $("count").textContent = editor.value.split("\n").length + " lines · " + editor.value.length + " characters" + (editor.value !== source ? " · Modified" : "");
        $("execute").disabled = !targetReady || approved || !editor.value.trim() || editor.value.length > 65536 || (timeoutEnabled && (!Number.isInteger(timeout.valueAsNumber) || !timeout.validity.valid));
      };
      updateEditor = update;
      editor.addEventListener("input", update);
      timeout?.addEventListener("change", update);
      $("restore").addEventListener("click", e => {
        if (!e.isTrusted) return;
        editor.value = source; update(); editor.focus();
      });
      update();
    }
    return new Promise(resolve => {
      let settled = false, inserting = false;
      let observer, timer;
      const finish = value => {
        if (settled) return;
        settled = true;
        observer?.disconnect(); clearInterval(timer);
        active = false;
        intercept = null;
        if (dialog.open) dialog.close(); host.remove();
        if (previous?.isConnected && !inserting) previous.focus();
        resolve(value);
      };
      const approve = e => {
        updateEditor();
        if (!e.isTrusted || !targetReady || $("execute").disabled) return;
        if (!host.isConnected || !isCurrent()) {finish(null); return;}
        if (reset) { finish(true); return; }
        if (approved) return;
        approved = true;
        editor.readOnly = true;
        $("restore").disabled = true;
        if (timeout) timeout.disabled = true;
        $("execute").disabled = true;
        $("execute").hidden = true;
        $("cancel").textContent = "Close";
        $("result").hidden = false;
        $("execution-status").textContent = "Running…";
        resolve({
          target,
          code: editor.value,
          ...(timeoutEnabled?{timeoutSeconds:timeout.valueAsNumber}:{}),
          progress(reply) {
            if (settled || completed) return;
            const output = $("output");
            const follow = output.scrollHeight - output.scrollTop - output.clientHeight < 24;
            output.value = reply.output || "";
            if (follow) output.scrollTop = output.scrollHeight;
          },
          setStop(callback) {
            if (settled || completed) return;
            stopExecution = callback;
            $("stop").hidden = !callback;
          },
          complete({result, text, durationMs}) {
            if (settled || completed) return;
            completed = true;
            fullText = text;
            outputText = String(result.output ?? "");
            $("output").value = outputText;
            $("execution-status").textContent = result.status + " · " + formatDuration(durationMs) + (Number.isInteger(result.exitCode) ? " · Exit code: " + result.exitCode : "") + (result.truncated ? " · Output truncated" : "") + (result.unconfirmed ? " · Execution outcome unknown" : "") + (result.sessionLost ? " · Session lost" : "");
            $("stop").hidden = true;
            $("insert-full").hidden = false;
            $("insert-output").hidden = false;
            $("insert-output").disabled = !outputText;
          }
        });
      };
      $("execute").addEventListener("click", approve);
      $("cancel").addEventListener("click", () => finish(null));
      if (!reset) {
        $("stop").addEventListener("click", async e => {
          if (!e.isTrusted || settled || completed || !isCurrent() || !stopExecution || $("stop").disabled) return;
          $("stop").disabled = true;
          try { await stopExecution(); if (!settled && !completed) $("stop").textContent = "Stopping…"; }
          catch (error) { if (!settled && !completed) { $("stop").disabled = false; $("execution-status").textContent = String(error.message || error); } }
        });
        const insertResult = (e, text) => {
          if (!e.isTrusted || !completed || settled || !isCurrent() || !text) return;
          // The composer is inert while showModal() is active. Close first,
          // then insert synchronously into the now accessible composer.
          inserting = true;
          dialog.close();
          let inserted = false;
          try { inserted = onInsert(text); } catch {}
          if (inserted) finish(null);
          else if (host.isConnected && isCurrent()) {
            inserting = false;
            try { dialog.showModal(); $("execution-status").textContent = "Composer unavailable; retry insertion or copy output."; }
            catch { finish(null); }
          } else finish(null);
        };
        $("insert-full").addEventListener("click", e => insertResult(e, fullText));
        $("insert-output").addEventListener("click", e => insertResult(e, outputText));
      }
      dialog.addEventListener("cancel", e => {e.preventDefault(); finish(null);});
      dialog.addEventListener("close", () => { if (!dialog.open) finish(null); });
      intercept = e => {
        if (!e.composedPath().includes(host)) return;
        e.stopImmediatePropagation();
        // Do not cancel normal typing, selection, clipboard or IME defaults.
        // Input has already changed the value when this event is dispatched.
        if (e.type === "input") updateEditor();
        if (e.type !== "keydown" || e.isComposing) return;
        if (e.key === "Escape") { e.preventDefault(); finish(null); }
        else if (!reset && (e.ctrlKey || e.metaKey) && e.key === "Enter") {
          e.preventDefault(); approve(e);
        }
      };
      try {
        document.body.append(host);
        dialog.showModal();
        if (editor) editor.focus({preventScroll:true});
        const check = () => {if (!host.isConnected || !dialog.open || !isCurrent()) finish(null);};
        observer = new MutationObserver(check);
        observer.observe(document.documentElement, {childList:true, subtree:true});
        timer = setInterval(check, 250);
        if (!targetReady) {
          Promise.resolve().then(() => loadTarget()).then(value => {
            if (settled) return;
            if (!host.isConnected || !isCurrent()) {finish(null); return;}
            if (!value) throw Error("REPL target unavailable");
            target = value; targetReady = true; renderTarget(); configureTimeout();
            $("execute").disabled = false; updateEditor();
          }).catch(error => {
            if (settled) return;
            $("target").textContent = String(error.message || error);
            $("execute").disabled = true;
          });
        }
      } catch (e) {finish(null);}
    });
  }
  return {fence, format, formatDuration, open};
})();
if (typeof module !== "undefined") module.exports = MentorExecution;
