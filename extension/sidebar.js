/* Page-local execution monitor. Never sends commands or accesses server credentials. */
const MentorSidebar = (() => {
  const records = [];
  let host, shadow, panel, list, selected, timer, refreshing=false, serial=0, busy=false, editor, runButton, targetInfo, notice, cwdButton, cwdInfo, targetSelect, changeButton, connectionInfo, terminalButton, connected=false, selecting=false, targetSignature='';
  const cwdBySession=new Map();
  let metadata=null;
  const pending=new Set();
  async function request(message){const reply=await chrome.runtime.sendMessage(message);if(!reply||reply.error)throw Error(reply?.error||"No response");return reply.value;}
  const identity=t=>({serverId:t.serverId,replId:t.replId,sessionId:t.sessionId,targetVersion:t.targetVersion});
  const el = (tag, text) => { const node = document.createElement(tag); if(text !== undefined) node.textContent = text; return node; };
  const key = target => JSON.stringify([target.serverId,target.replId,target.sessionId]);
  function begin({target,code,page}) {
    cwdBySession.delete(key(target));if(selected&&key(selected)===key(target))metadata=null;
    const record = {localId:++serial,inline:true,target:{label:target.label,serverId:target.serverId,replId:target.replId,sessionId:target.sessionId},code,page,started:Date.now(),status:"Pending response"};
    records.unshift(record);
    const completed = records.filter(r=>r.durationMs !== undefined);
    if(completed.length>50) records.splice(records.indexOf(completed.at(-1)),1);
    render(); return record;
  }
  function progress(record,reply) {
    record.status="running";record.executionId=reply.executionId;record.output=String(reply.output??"").slice(0,64000);render();
  }
  function finish(record,result,durationMs) {
    record.inline=false;
    record.status = result.unconfirmed ? "Outcome unknown" : result.status;
    record.durationMs = durationMs;
    record.output = String(result.output ?? "").slice(0,64000);
    record.sessionLost = !!result.sessionLost;
    if(result.sessionLost||result.unconfirmed||!record.recovered){cwdBySession.delete(key(record.target));if(selected&&key(selected)===key(record.target))metadata=null;}
    render();
  }
  function render() {
    if(!list) return;
    targetInfo.textContent=selected?selected.label:"Target unavailable";
    targetInfo.title=selected?.sessionId||"Stateless";
    connectionInfo.textContent=connected?"● Connected":selected?"● Not verified":"● Disconnected";
    connectionInfo.style.color=connected?"#22a06b":"GrayText";
    targetSelect.disabled=busy||selecting;
    terminalButton.disabled=!selected?.persistent||!selected.asyncExecution||!selected.webTerminal;
    terminalButton.title=selected?.webTerminal?"Open shared REPL in browser":"Web Terminal not advertised by server; refresh discovery in popup";
    changeButton.disabled=busy||!selected?.persistent;
    runButton.disabled=busy||!selected;
    cwdButton.disabled=busy||!selected?.persistent;
    cwdInfo.textContent=selected?(metadata?.cwd||cwdBySession.get(key(selected))||"CWD unavailable"):"CWD unavailable";
    targetInfo.title=selected?.sessionId||"Stateless";
    if(metadata)connectionInfo.textContent+=(metadata.pid?" · PID "+metadata.pid:"")+" · "+metadata.status.replace("_"," ");
    cwdButton.hidden=!!metadata;
    const expanded=new Set([...list.querySelectorAll("details[open]")].map(d=>d.dataset.record));
    list.replaceChildren();

    const groups = new Map();
    for(const record of records) {
      const id = key(record.target);
      if(!groups.has(id)) groups.set(id,[]);
      groups.get(id).push(record);
    }
    if(!groups.size) list.append(el("p","No executions in this tab yet."));
    for(const items of groups.values()) {
      const group = el("section"), target=items[0].target;
      group.append(el("strong",target.label),el("small",target.sessionId ? "Session "+target.sessionId.slice(0,12) : "Stateless requests"));
      for(const record of items) {
        const details=el("details"), summary=el("summary",record.status+" · "+(record.durationMs === undefined ? "awaiting server" : record.durationMs+" ms"));
        details.dataset.record=String(record.localId);details.open=expanded.has(details.dataset.record);
        if(record.executionId) summary.textContent+=" · "+record.executionId.slice(0,8);
        details.append(summary,el("small",new Date(record.started).toLocaleTimeString()),el("pre",record.code));
        if(record.sessionLost) details.append(el("p","Session lost; next execution starts fresh."));
        if(record.output !== undefined) details.append(el("pre",record.output));
        if(record.status==="running" && record.executionId && selected && key(selected)===key(record.target) && record.page===location.href){
          const stop=el("button",record.stopping?"Stopping…":"Stop");stop.disabled=!!record.stopping;
          stop.addEventListener("click",async e=>{if(!e.isTrusted||record.stopping)return;record.stopping=true;render();try{await request({type:"cancel",...identity(selected),executionId:record.executionId});}catch(err){record.stopping=false;record.notice=String(err.message||err);render();}});
          details.append(stop);
        }
        if(record.notice)details.append(el("small",record.notice));
        group.append(details);
      }
      list.append(group);
    }
  }
  async function refresh() {
    if(refreshing||selecting)return;
    refreshing=true;
    const page=location.href;
    try {
      const options=await request({type:"targets"});
      if(page!==location.href||selecting)return;
      const signature=JSON.stringify(options.targets);
      if(signature!==targetSignature){targetSignature=signature;targetSelect.replaceChildren(new Option("Choose REPL",""));for(const t of options.targets)targetSelect.add(new Option(t.label,JSON.stringify({serverId:t.serverId,replId:t.replId})));}
      targetSelect.value=options.selected?JSON.stringify({serverId:options.selected.serverId,replId:options.selected.replId}):"";
      const target=await request({type:"target"});
      if(page!==location.href||selecting)return;
      if(!selected||key(selected)!==key(target))metadata=null;
      selected=target;connected=false;
      if(target.persistent){
        try{const info=await request({type:"metadata",...identity(target)});if(page!==location.href||selecting)return;metadata=info;connected=true;}
        catch{metadata=null;}
      }else{metadata=null;}
      if(!target.persistent||!target.asyncExecution)return;
      const {executions}=await request({type:"list",...identity(target)});
      if(page!==location.href||selecting)return;
      connected=true;
      // An inline launch may not have received its execution ID yet.
      if(records.some(r=>r.inline&&!r.executionId&&key(r.target)===key(target)))return;
      for(const entry of executions){
        let record=records.find(r=>r.executionId===entry.executionId&&key(r.target)===key(target));
        if(!record){
          record={localId:++serial,recovered:true,target:{label:target.label,...identity(target)},code:"Command text unavailable after reconnect",page,started:entry.startedAt*1000,executionId:entry.executionId,status:entry.status};
          records.unshift(record);
        }
        if(record.inline||pending.has(record)||record.durationMs!==undefined&&record.status!=="Outcome unknown")continue;
        // Sequential bounded polling: only the existing execution is queried.
        pending.add(record);
        try {
          const reply=await request({type:"poll",...identity(target),executionId:entry.executionId});
          if(page!==location.href)return;
          record.notice="";
          if(reply.running)progress(record,reply);
          else finish(record,reply.result,Math.max(0,(entry.finishedAt||Date.now()/1000)*1000-record.started));
        }catch(err){record.notice=String(err.message||err);record.status="Outcome unknown";}
        finally{pending.delete(record);}
      }
      const completed=records.filter(r=>!r.inline&&r.durationMs!==undefined);
      for(const record of completed.slice(50))records.splice(records.indexOf(record),1);
    } catch(err) {connected=false;}
    finally{refreshing=false;render();}
  }
  async function runOwn(source,checkCwd=false){
    if(busy||!source.trim())return;
    busy=true;render();
    const page=location.href;
    let record, approval, target;
    try{
      target=await request({type:"target"});
      if(page!==location.href)throw Error("Conversation changed");
      if(checkCwd&&!target.persistent)throw Error("Persistent session required");
      if(checkCwd)source=target.replId==="python"?"import os; print(os.getcwd())":"pwd -P";
      approval=await MentorExecution.open({target,source,isCurrent:()=>location.href===page,onInsert:text=>MentorSidebar.insertResult?.(text)===true});
      if(!approval||page!==location.href)return;
      record=begin({target,code:approval.code,page});
      const id=identity(target);
      let reply=await request({type:"execute",...id,code:approval.code,...(approval.timeoutSeconds!==undefined?{timeoutSeconds:approval.timeoutSeconds}:{})});
      if(reply.running)approval.setStop(()=>request({type:"cancel",...id,executionId:reply.executionId}));
      while(reply.running){
        approval.progress(reply);
        progress(record,reply);
        await new Promise(resolve=>setTimeout(resolve,1000));
        if(page!==location.href)throw Error("Conversation changed; execution continues on server");
        reply=await request({type:"poll",...id,executionId:reply.executionId});
      }
      if(reply.executionId)record.executionId=reply.executionId;
      finish(record,reply.result,Date.now()-record.started);
      if(checkCwd&&approval.code===source&&reply.result.status==="ok")cwdBySession.set(key(target),reply.result.output.trim());
      notice.textContent=reply.result.status;
      approval.complete({result:reply.result,durationMs:Date.now()-record.started,text:MentorExecution.format({result:reply.result,code:approval.code,modified:approval.code!==source,language:target.replId})});
    }catch(err){
      const result={status:"request failed",unconfirmed:true,output:String(err.message||err)};
      const durationMs=record?Date.now()-record.started:0;
      if(record)finish(record,result,durationMs);
      if(approval)approval.complete({result,durationMs,text:MentorExecution.format({result,code:approval.code,modified:approval.code!==source,language:target?.replId})});
      notice.textContent=String(err.message||err);
    }finally{busy=false;render();}
  }
  function mount() {
    if(host?.isConnected) return;
    host=el("div"); host.style.cssText="position:fixed;right:12px;top:64px;z-index:2147483646;";
    shadow=host.attachShadow({mode:"closed"});
    const style=el("style",":host{font:14px system-ui;color-scheme:light dark}button{font:inherit;cursor:pointer;background:Canvas;color:CanvasText;border:1px solid GrayText;border-radius:8px;padding:8px}aside{position:fixed;right:0;top:0;bottom:0;width:min(420px,90vw);box-sizing:border-box;background:Canvas;color:CanvasText;border-left:1px solid GrayText;padding:16px;overflow:auto;box-shadow:0 0 20px #0003}aside[hidden]{display:none}header{display:flex;justify-content:space-between;align-items:center;padding-bottom:12px;border-bottom:1px solid color-mix(in srgb,CanvasText 15%,Canvas)}section{border:1px solid color-mix(in srgb,CanvasText 20%,Canvas);border-radius:12px;padding:14px;margin:14px 0;overflow-wrap:anywhere;background:color-mix(in srgb,CanvasText 4%,Canvas)}small{display:block;color:GrayText;margin:4px 0}pre{white-space:pre-wrap;overflow-wrap:anywhere;font:12px monospace;background:color-mix(in srgb,CanvasText 7%,Canvas);padding:8px}details{margin-top:10px;padding:10px;border-radius:8px;background:Canvas}summary{cursor:pointer}textarea{display:block;box-sizing:border-box;width:100%;min-height:96px;resize:vertical;margin:10px 0;padding:10px;border:1px solid GrayText;border-radius:8px;background:Canvas;color:CanvasText;font:13px monospace}button:disabled{opacity:.45;cursor:default}select{display:block;width:100%;box-sizing:border-box;margin:8px 0;padding:8px;border-radius:8px;border:1px solid GrayText;background:Canvas;color:CanvasText;font:inherit}");
    const toggle=el("button","Mentor"); toggle.setAttribute("aria-expanded","false");
    panel=el("aside"); panel.hidden=true; panel.setAttribute("aria-label","Mentor execution monitor");
    const header=el("header"), close=el("button","Close");
    header.append(el("strong","Mentor · Sessions"),close);
    const session=el("section");
    targetInfo=el("strong","Connecting…");cwdInfo=el("small","CWD unknown");cwdButton=el("button","Check directory");
    targetSelect=el("select");targetSelect.setAttribute("aria-label","Select REPL");
    connectionInfo=el("small","Connecting…");
    changeButton=el("button","Change directory");
    terminalButton=el("button","Open terminal");
    terminalButton.addEventListener("click",async e=>{
      if(!e.isTrusted||terminalButton.disabled)return;
      try{const target=await request({type:"target"});if(!target.persistent||!target.asyncExecution)throw Error("Persistent async REPL required");await request({type:"openTerminal",...identity(target)});}
      catch(err){notice.textContent=String(err.message||err);}
    });
    session.append(targetInfo,connectionInfo,targetSelect,cwdInfo,cwdButton,changeButton,terminalButton);
    targetSelect.addEventListener("change",async e=>{
      if(!e.isTrusted||busy||selecting||!targetSelect.value)return;
      selecting=true;connected=false;selected=null;metadata=null;render();
      try{await request({type:"selectTarget",...JSON.parse(targetSelect.value)});}
      catch(err){notice.textContent=String(err.message||err);}
      finally{selecting=false;await refresh();}
    });
    changeButton.addEventListener("click",e=>{
      if(!e.isTrusted||busy||!selected)return;
      editor.value=selected.replId==="python"?'import os; os.chdir("/path/to/directory")':"cd -- '/path/to/directory'";
      editor.focus();editor.select();
    });
    const consoleBox=el("section");consoleBox.append(el("strong","Run command"));
    editor=el("textarea");editor.placeholder="Enter a command…";editor.setAttribute("aria-label","Command to execute");editor.spellcheck=false;
    runButton=el("button","Review & run");runButton.disabled=true;notice=el("small","");
    consoleBox.append(editor,runButton,notice);
    runButton.addEventListener("click",e=>{if(e.isTrusted)runOwn(editor.value);});
    cwdButton.addEventListener("click",e=>{if(e.isTrusted)runOwn("pwd",true);});
    for(const type of ["keydown","keypress","keyup","beforeinput","input","copy","cut","paste","compositionstart","compositionupdate","compositionend"])window.addEventListener(type,e=>{if(e.composedPath().includes(host)){e.stopImmediatePropagation();if(type==="keydown"&&!e.isComposing&&e.isTrusted&&(e.ctrlKey||e.metaKey)&&e.key==="Enter"){e.preventDefault();runOwn(editor.value);}}},true);
    list=el("div");panel.append(header,session,consoleBox,el("strong","Execution history"),list);
    function setOpen(open) {panel.hidden=!open;toggle.hidden=open;toggle.setAttribute("aria-expanded",String(open)); if(open) {render();refresh();timer=setInterval(refresh,2000);}else{clearInterval(timer);} }
    toggle.addEventListener("click",e=>{if(e.isTrusted)setOpen(true);});
    close.addEventListener("click",e=>{if(e.isTrusted){setOpen(false);toggle.focus();}});

    shadow.append(style,toggle,panel);document.body.append(host);
  }
  if(typeof document!=="undefined") {
    if(document.body) mount(); else document.addEventListener("DOMContentLoaded",mount,{once:true});
  }
  return {begin,progress,finish,insertResult:null};
})();
