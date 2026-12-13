/* Page-local execution monitor. Never sends commands or accesses server credentials. */
const MentorSidebar = (() => {
  const records = [];
  let host, shadow, panel, list, selected, timer, refreshing=false, serial=0, busy=false, editor, runButton, targetInfo, notice, cwdButton, cwdInfo, targetSelect, changeButton, connectionInfo, terminalButton, connected=false, selecting=false, targetSignature='';
  const cwdBySession=new Map();
  let metadata=null;
  let eventPort=null,eventKey=null,eventTimer=null,refreshAgain=false,eventHealthy=false;
  function closeEvents(){const port=eventPort;eventPort=null;eventKey=null;eventHealthy=false;clearTimeout(eventTimer);eventTimer=null;if(port)try{port.disconnect();}catch{}}
  function scheduleRefresh(){if(eventTimer!==null)return;eventTimer=setTimeout(()=>{eventTimer=null;refresh();},100);}
  function followEvents(target){
    if(!target.sessionEvents||!target.persistent||panel?.hidden){closeEvents();return;}
    const signature=JSON.stringify([location.href,target.targetVersion,target.sessionId,target.serverId]);
    if(eventPort&&eventKey===signature)return;
    closeEvents();let port;try{port=chrome.runtime.connect({name:"mentor-events"});}catch{return;}
    eventPort=port;eventKey=signature;
    port.onMessage.addListener(message=>{if(port!==eventPort)return;if(message.type==="changed"){eventHealthy=true;scheduleRefresh();}else if(message.type==="unavailable"){closeEvents();}});
    port.onDisconnect.addListener(()=>{if(port===eventPort){closeEvents();scheduleRefresh();}});
    try{port.postMessage({type:"subscribe",sessionId:target.sessionId,targetVersion:target.targetVersion});}catch{closeEvents();}
  }
  const pending=new Set();
  // Dismissals are tab-local and suppress rediscovery of the same server execution.
  const dismissed=new Set();
  const executionKey=(target,id)=>JSON.stringify([key(target),id]);
  function dismiss(record){
    if(record.inline||record.status==='running'||record.durationMs===undefined)return false;
    if(record.executionId)dismissed.add(executionKey(record.target,record.executionId));
    const index=records.indexOf(record);if(index<0)return false;
    records.splice(index,1);return true;
  }
  function recordText(record){
    const result={status:record.status,output:record.output??'',exitCode:record.exitCode,sessionLost:record.sessionLost,sessionCreated:record.sessionCreated,truncated:record.truncated,unconfirmed:record.unconfirmed};
    if(record.recovered)return '\n\nMentor history ('+record.target.label.replace(/[\r\n]/g,' ')+') · '+record.status+'\nCommand text unavailable after reconnect.\n'+(record.unconfirmed?'Execution outcome unknown; do not retry automatically.\n':'')+'Output:\n'+MentorExecution.fence(result.output,'text')+'\n'+(Number.isInteger(result.exitCode)?'Exit code: '+result.exitCode+'\n':'')+(result.truncated?'Output truncated\n':'')+(result.sessionLost?'Session lost\n':'');
    return MentorExecution.format({result,code:record.code,language:({bash:'bash',python:'python',zsh:'zsh'})[record.target.replId]||''});
  }
  function iconButton(name,paths){
    const button=el('button');button.type='button';button.className='history-action';button.title=name;button.setAttribute('aria-label',name);
    const ns='http://www.w3.org/2000/svg', svg=document.createElementNS(ns,'svg');
    for(const [k,v] of Object.entries({viewBox:'0 0 24 24',width:'16',height:'16',fill:'none',stroke:'currentColor','stroke-width':'1.8','stroke-linecap':'round','stroke-linejoin':'round','aria-hidden':'true'}))svg.setAttribute(k,v);
    for(const d of paths){const path=document.createElementNS(ns,'path');path.setAttribute('d',d);svg.append(path);}button.append(svg);return button;
  }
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
    record.sessionCreated=!!result.sessionCreated;record.unconfirmed=!!result.unconfirmed;record.exitCode=result.exitCode;record.truncated=!!result.truncated||String(result.output??'').length>64000;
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
        const details=el("details"), summary=el("summary",record.status+" · "+(record.durationMs === undefined ? "awaiting server" : MentorExecution.formatDuration(record.durationMs)));
        details.dataset.record=String(record.localId);details.open=expanded.has(details.dataset.record);
        if(record.executionId) summary.textContent+=" · "+record.executionId.slice(0,8);
        const row=el("div");row.className="history-row";
        const actions=el("div");actions.className="history-actions";
        const insert=iconButton("Insert record into composer",["M12 3v12","m7 10 5 5 5-5","M4 16v4h16v-4"]);
        const remove=iconButton("Remove from history",["M3 6h18","M9 6V3h6v3","m5 6 1 15h12l1-15","M10 10v7","M14 10v7"]);
        const done=!record.inline&&record.durationMs!==undefined&&record.status!=="running";
        insert.disabled=!done;remove.disabled=!done;
        insert.addEventListener("click",e=>{if(!e.isTrusted||!done||!records.includes(record))return;notice.textContent=MentorSidebar.insertResult?.(recordText(record))?"Inserted into composer":"Composer unavailable";});
        remove.addEventListener("click",e=>{if(!e.isTrusted||!done)return;if(dismiss(record))render();});
        // Keep controls outside summary so they never toggle expansion.
        actions.append(insert,remove);row.append(actions,details);
        details.append(summary,el("small",new Date(record.started).toLocaleTimeString()),el("pre",record.code));
        if(record.sessionLost) details.append(el("p","Session lost; next execution starts fresh."));
        if(record.output !== undefined) details.append(el("pre",record.output));
        if(record.status==="running" && record.executionId && selected && key(selected)===key(record.target) && record.page===location.href){
          const stop=el("button",record.stopping?"Stopping…":"Stop");stop.disabled=!!record.stopping;
          stop.addEventListener("click",async e=>{if(!e.isTrusted||record.stopping)return;record.stopping=true;render();try{await request({type:"cancel",...identity(selected),executionId:record.executionId});}catch(err){record.stopping=false;record.notice=String(err.message||err);render();}});
          details.append(stop);
        }
        if(record.notice)details.append(el("small",record.notice));
        group.append(row);
      }
      list.append(group);
    }
  }
  async function refresh() {
    if(selecting||panel?.hidden)return;
    if(refreshing){refreshAgain=true;return;}
    refreshing=true;
    const page=location.href;
    try {
      const options=await request({type:"targets"});
      if(page!==location.href||selecting)return;
      const signature=JSON.stringify(options.targets);
      if(signature!==targetSignature){targetSignature=signature;targetSelect.replaceChildren(new Option("Choose REPL",""));for(const t of options.targets)targetSelect.add(new Option(t.label+(t.sudoStatus==="available"?" · sudo probe OK":t.sudoStatus==="unavailable"?" · sudo probe failed":""),JSON.stringify({serverId:t.serverId,replId:t.replId})));}
      targetSelect.value=options.selected?JSON.stringify({serverId:options.selected.serverId,replId:options.selected.replId}):"";
      const target=await request({type:"target"});
      if(page!==location.href||selecting)return;
      if(!selected||key(selected)!==key(target))metadata=null;
      selected=target;connected=false;followEvents(target);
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
        if(dismissed.has(executionKey(target,entry.executionId)))continue;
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
          if(!records.includes(record))continue;
          record.notice="";
          if(reply.running)progress(record,reply);
          else finish(record,reply.result,Math.max(0,(entry.finishedAt||Date.now()/1000)*1000-record.started));
        }catch(err){record.notice=String(err.message||err);record.status="Outcome unknown";}
        finally{pending.delete(record);}
      }
      const completed=records.filter(r=>!r.inline&&r.durationMs!==undefined);
      for(const record of completed.slice(50))records.splice(records.indexOf(record),1);
    } catch(err) {connected=false;}
    finally{refreshing=false;render();if(refreshAgain){refreshAgain=false;scheduleRefresh();}}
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
        if(!reply.websocketExecution)await new Promise(resolve=>setTimeout(resolve,1000));
        if(page!==location.href)throw Error("Conversation changed; execution continues on server");
        reply=await request({type:"poll",...id,executionId:reply.executionId,wait:true,previousOutput:reply.output||""});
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
    const style=el("style",":host{font:14px system-ui;color-scheme:light dark}button{font:inherit;cursor:pointer;background:Canvas;color:CanvasText;border:1px solid GrayText;border-radius:8px;padding:8px}aside{position:fixed;right:0;top:0;bottom:0;width:var(--mentor-sidebar-width,min(420px,90vw));box-sizing:border-box;background:Canvas;color:CanvasText;border-left:1px solid GrayText;padding:16px;overflow:auto;box-shadow:0 0 20px #0003}aside[hidden]{display:none}.history-row{position:relative;margin-top:10px}.history-row details{margin-top:0}.history-row summary{padding-right:70px;min-height:26px}.history-actions{position:absolute;right:6px;top:5px;display:flex;gap:3px;z-index:1}.history-action{display:grid;place-items:center;width:28px;height:28px;padding:3px;border-color:transparent}.history-action:hover{background:color-mix(in srgb,CanvasText 10%,Canvas)}.resize-handle{position:fixed;top:0;bottom:0;right:calc(var(--mentor-sidebar-width,min(420px,90vw)) - 5px);width:10px;cursor:ew-resize;touch-action:none;z-index:2}.resize-handle:hover,.resize-handle:focus-visible{background:Highlight}.resize-handle[hidden]{display:none}header{display:flex;justify-content:space-between;align-items:center;padding-bottom:12px;border-bottom:1px solid color-mix(in srgb,CanvasText 15%,Canvas)}section{border:1px solid color-mix(in srgb,CanvasText 20%,Canvas);border-radius:12px;padding:14px;margin:14px 0;overflow-wrap:anywhere;background:color-mix(in srgb,CanvasText 4%,Canvas)}small{display:block;color:GrayText;margin:4px 0}pre{white-space:pre-wrap;overflow-wrap:anywhere;font:12px monospace;background:color-mix(in srgb,CanvasText 7%,Canvas);padding:8px}details{margin-top:10px;padding:10px;border-radius:8px;background:Canvas}summary{cursor:pointer}textarea{display:block;box-sizing:border-box;width:100%;min-height:96px;resize:vertical;margin:10px 0;padding:10px;border:1px solid GrayText;border-radius:8px;background:Canvas;color:CanvasText;font:13px monospace}button:disabled{opacity:.45;cursor:default}select{display:block;width:100%;box-sizing:border-box;margin:8px 0;padding:8px;border-radius:8px;border:1px solid GrayText;background:Canvas;color:CanvasText;font:inherit}");
    const toggle=el("button","Mentor"); toggle.setAttribute("aria-expanded","false");
    panel=el("aside"); panel.hidden=true; panel.setAttribute("aria-label","Mentor execution monitor");
    const handle=el("div");handle.className="resize-handle";handle.hidden=true;handle.tabIndex=0;handle.setAttribute("role","separator");handle.setAttribute("aria-orientation","vertical");handle.setAttribute("aria-label","Resize Mentor sidebar");
    let preferredWidth=420, dragging=null, widthChanged=false;
    const bounds=()=>{const max=Math.max(1,Math.floor(window.innerWidth*.95));return [Math.min(280,max),max];};
    function applyWidth(width,save=false){
      const [min,max]=bounds();const actual=Math.min(max,Math.max(min,Math.round(width)));
      host.style.setProperty("--mentor-sidebar-width",actual+"px");
      handle.setAttribute("aria-valuemin",String(min));handle.setAttribute("aria-valuemax",String(max));handle.setAttribute("aria-valuenow",String(actual));
      if(save){widthChanged=true;preferredWidth=actual;request({type:"setSidebarWidth",width:actual}).catch(()=>{});}
    }
    request({type:"getSidebarWidth"}).then(value=>{if(Number.isFinite(value)&&dragging===null&&!widthChanged){preferredWidth=value;applyWidth(value);}}).catch(()=>{});
    applyWidth(preferredWidth);
    window.addEventListener("resize",()=>applyWidth(preferredWidth));
    handle.addEventListener("pointerdown",e=>{if(!e.isTrusted||e.button!==0)return;e.preventDefault();dragging=e.pointerId;handle.setPointerCapture(e.pointerId);});
    handle.addEventListener("pointermove",e=>{if(e.pointerId!==dragging)return;applyWidth(window.innerWidth-e.clientX);});
    const endDrag=e=>{if(e.pointerId!==dragging)return;dragging=null;applyWidth(Number(handle.getAttribute("aria-valuenow")),true);};
    handle.addEventListener("pointerup",endDrag);handle.addEventListener("pointercancel",endDrag);handle.addEventListener("lostpointercapture",endDrag);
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
    for(const type of ["keydown","keypress","keyup","beforeinput","input","copy","cut","paste","compositionstart","compositionupdate","compositionend"])window.addEventListener(type,e=>{if(e.composedPath().includes(host)){e.stopImmediatePropagation();if(type==="keydown"&&e.isTrusted&&e.composedPath().includes(handle)&&["ArrowLeft","ArrowRight","Home","End"].includes(e.key)){e.preventDefault();const [min,max]=bounds();applyWidth(e.key==="Home"?min:e.key==="End"?max:Number(handle.getAttribute("aria-valuenow"))+(e.key==="ArrowLeft"?20:-20),true);return;}if(type==="keydown"&&!e.isComposing&&e.isTrusted&&(e.ctrlKey||e.metaKey)&&e.key==="Enter"){e.preventDefault();runOwn(editor.value);}}},true);
    list=el("div");panel.append(header,session,consoleBox,el("strong","Execution history"),list);
    function setOpen(open) {panel.hidden=!open;handle.hidden=!open;toggle.hidden=open;toggle.setAttribute("aria-expanded",String(open)); if(open) {render();refresh();let ticks=0;timer=setInterval(()=>{if(!eventHealthy||!eventPort||++ticks%5===0)refresh();},2000);}else{clearInterval(timer);closeEvents();} }
    toggle.addEventListener("click",e=>{if(e.isTrusted)setOpen(true);});
    close.addEventListener("click",e=>{if(e.isTrusted){setOpen(false);toggle.focus();}});

    shadow.append(style,toggle,panel,handle);document.body.append(host);
  }
  if(typeof document!=="undefined") {
    if(document.body) mount(); else document.addEventListener("DOMContentLoaded",mount,{once:true});
  }
  return {begin,progress,finish,insertResult:null};
})();
