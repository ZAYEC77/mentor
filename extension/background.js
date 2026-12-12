// One multiplexed connection per configured server. Only read-only subscriptions
// are replayed; execution submission remains an explicit HTTP POST.
const liveConnections=new Map();
function connectionFor(server) {
  const key=server.id;
  let connection=liveConnections.get(key);
  if(connection&&(connection.url!==server.url||connection.token!==server.token)){
    connection.close(Error("Server configuration changed"));connection=null;
  }
  if(!connection){
    const url=new URL(server.url.replace(/\/$/,"")+"/ws/v1");
    url.protocol=url.protocol==="https:"?"wss:":"ws:";
    const socket=new WebSocket(url.href);
    const entries=new Map(), listeners=new Set();
    let ready=false,closed=false,idleTimer;
    const send=message=>socket.send(JSON.stringify(message));
    const close=error=>{
      if(closed)return;closed=true;clearTimeout(idleTimer);
      if(liveConnections.get(key)===connection)liveConnections.delete(key);
      socket.onopen=socket.onmessage=socket.onerror=socket.onclose=null;
      for(const entry of entries.values())for(const waiter of entry.waiters){clearTimeout(waiter.timer);waiter.reject(error);}
      entries.clear();for(const listener of listeners)listener(null);listeners.clear();try{socket.close();}catch{}
    };
    const idle=()=>{clearTimeout(idleTimer);if(!entries.size&&!listeners.size)idleTimer=setTimeout(()=>close(Error("Idle connection")),30000);};
    const remove=(id,entry)=>{
      if(entry.waiters.size)return;
      entries.delete(id);
      if(ready&&!entry.terminal){try{send({type:"unsubscribe",execution_id:id});}catch(e){close(e);}}
      idle();
    };
    connection={url:server.url,token:server.token,close,listen(listener){
      clearTimeout(idleTimer);const first=!listeners.size;listeners.add(listener);
      if(ready&&first){try{send({type:"subscribe_events"});}catch(e){close(e);}}
      return ()=>{listeners.delete(listener);if(ready&&!closed&&!listeners.size){try{send({type:"unsubscribe_events"});}catch(e){close(e);}}idle();};
    },wait(id,previous){
      if(closed)return Promise.reject(Error("WebSocket closed"));
      clearTimeout(idleTimer);
      let entry=entries.get(id);
      const fresh=!entry;
      if(fresh){entry={waiters:new Set(),terminal:false};entries.set(id,entry);}
      return new Promise((resolve,reject)=>{
        const waiter={resolve,reject,previous,timer:null};
        entry.waiters.add(waiter);
        waiter.timer=setTimeout(()=>{entry.waiters.delete(waiter);reject(Error("WebSocket wait expired"));remove(id,entry);},20000);
        if(ready&&fresh){try{send({type:"subscribe",execution_id:id});}catch(e){close(e);}}
      });
    }};
    liveConnections.set(key,connection);
    socket.onopen=()=>{try{send({token:server.token});}catch(e){close(e);}};
    socket.onerror=socket.onclose=()=>close(Error("WebSocket unavailable"));
    socket.onmessage=event=>{
      try{
        if(typeof event.data!=="string"||event.data.length>1048576)throw Error("Invalid WebSocket response");
        const message=JSON.parse(event.data);
        if(message.type==="ready"&&!ready){ready=true;for(const id of entries.keys())send({type:"subscribe",execution_id:id});if(listeners.size)send({type:"subscribe_events"});return;}
        if(!ready)throw Error("WebSocket not authenticated");
        if(message.type==="heartbeat"){send({type:"ping"});return;}
        if(message.type==="pong")return;
        if(["state.invalidated","session.created","session.updated","session.closed","execution.started","execution.output","execution.completed"].includes(message.type)){for(const listener of listeners)listener(message);return;}
        const snapshot=message.execution,id=message.type==="error"?message.execution_id:snapshot?.execution_id;
        const entry=entries.get(id);if(!entry)return;
        if(message.type==="error"){for(const waiter of entry.waiters){clearTimeout(waiter.timer);waiter.reject(Error("Subscription unavailable"));}entry.waiters.clear();entry.terminal=true;remove(id,entry);return;}
        if(message.type!=="execution.snapshot"||typeof snapshot.output!=="string"||!["running","ok","error","timeout","cancelled"].includes(snapshot.status))throw Error("Invalid WebSocket snapshot");
        entry.terminal=snapshot.status!=="running";
        for(const waiter of entry.waiters){
          if(entry.terminal||snapshot.output.slice(0,64000)!==waiter.previous){entry.waiters.delete(waiter);clearTimeout(waiter.timer);waiter.resolve(snapshot);}
        }
        remove(id,entry);
      }catch(e){close(e);}
    };
  }
  return connection;
}
function waitForSnapshot(server, executionId, previousOutput) {
  return connectionFor(server).wait(executionId,previousOutput);
}
const ready = chrome.storage.local.setAccessLevel({accessLevel:"TRUSTED_CONTEXTS"});
async function handle(m, sender) {
  await ready;
  if(m.type==="getSidebarWidth"){const {sidebarWidth=420}=await chrome.storage.local.get(["sidebarWidth"]);return Number.isInteger(sidebarWidth)&&sidebarWidth>=1&&sidebarWidth<=16384?sidebarWidth:420;}
  if(m.type==="setSidebarWidth"){if(!Number.isInteger(m.width)||m.width<1||m.width>16384)throw Error("Invalid sidebar width");await chrome.storage.local.set({sidebarWidth:m.width});return {ok:true};}
  const {servers=[], selected=null, sessionMode=true, sessionEpoch=0, sessionSalt=""} = await chrome.storage.local.get(["servers","selected","sessionMode","sessionEpoch","sessionSalt"]);
  if(m.type==="targets")return {selected,targets:servers.flatMap(s=>s.repls.map(r=>({serverId:s.id,replId:r.id,label:s.name+" / "+r.name,...(["available","unavailable","disabled"].includes(r.sudo_status)?{sudoStatus:r.sudo_status}:{})})))};
  if(m.type==="selectTarget"){
    if(!servers.some(s=>s.id===m.serverId&&s.repls.some(r=>r.id===m.replId)))throw Error("Unknown target");
    await chrome.storage.local.set({selected:{serverId:m.serverId,replId:m.replId}});return {ok:true};
  }
  const server = servers.find(s => s.id === selected?.serverId);
  const repl = server?.repls.find(r => r.id === selected?.replId);
  if (!server || !repl) throw Error("Choose a REPL in the Mentor popup first.");
  const conversation = new URL(sender.url).pathname.match(/\/c\/([^/]+)/)?.[1];
  const scope = conversation ? "chat:"+conversation : "tab:"+sender.tab.id;
  const persistent = sessionMode && repl.persistent === true;
  if (persistent && !sessionSalt) throw Error("Open Mentor popup to initialize sessions.");
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([sessionSalt,server.id,repl.id,scope,sessionEpoch])));
  const sessionId = persistent ? Array.from(new Uint8Array(bytes), b=>b.toString(16).padStart(2,"0")).join("") : null;
  const configBytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([server.url,server.name,repl.name,persistent,repl.async_execution===true,repl.web_terminal===true,repl.websocket_execution===true,repl.session_events===true,repl.default_timeout_seconds,repl.max_timeout_seconds])));
  const targetVersion = Array.from(new Uint8Array(configBytes), b=>b.toString(16).padStart(2,"0")).join("");
  const target = {defaultTimeout:repl.default_timeout_seconds??null,maxTimeout:repl.max_timeout_seconds??null,asyncExecution:repl.async_execution===true,webTerminal:repl.web_terminal===true,websocketExecution:repl.websocket_execution===true,sessionEvents:repl.session_events===true,targetVersion,url:server.url,sessionId,persistent,serverId:server.id, replId:repl.id, label:server.name+" / "+repl.name};
  if (m.type === "target") return target;
  if (!["execute","reset","poll","cancel","list","metadata","openTerminal"].includes(m.type) || m.serverId !== server.id || m.replId !== repl.id || m.sessionId !== sessionId || m.targetVersion !== targetVersion) throw Error("Target changed; try again.");
  if (m.type === "reset" && !persistent) throw Error("No persistent session");
  if (m.type === "execute" && (typeof m.code !== "string" || !m.code.trim() || m.code.length > 65536)) throw Error("Invalid or oversized code.");
  if (m.type==="execute" && m.timeoutSeconds!==undefined && (!target.asyncExecution || !Number.isInteger(m.timeoutSeconds) || m.timeoutSeconds<1 || m.timeoutSeconds>(target.maxTimeout||0))) throw Error("Invalid execution timeout");
  const url = new URL(server.url);
  if (!["http:","https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw Error("Invalid server URL.");
  if(m.type==="openTerminal"){
    if(!persistent||!target.asyncExecution||!target.webTerminal)throw Error("Server does not advertise Web Terminal; refresh server discovery in the popup");
    const terminal=new URL(server.url.replace(/\/$/,"")+"/terminal");
    terminal.hash=new URLSearchParams({session:sessionId,repl:repl.id}).toString();
    await chrome.tabs.create({url:terminal.href});return {ok:true};
  }
  if (["poll","cancel"].includes(m.type) && (!target.asyncExecution || !/^[a-f0-9]{64}$/.test(m.executionId))) throw Error("Invalid execution ID");
  if (m.type==="list" && (!persistent || !target.asyncExecution)) return {executions:[]};
  if(m.type==="metadata"&&!persistent)return {status:"stateless",pid:null,cwd:null};
  const endpoint=m.type==="metadata"?"/v1/sessions/"+sessionId:m.type==="list"?"/v1/executions":m.type==="cancel"?"/v1/executions/"+m.executionId+"/cancel":m.type==="poll"?"/v1/executions/"+m.executionId:m.type==="reset"?"/v1/sessions/reset":target.asyncExecution?"/v1/executions":"/v1/execute";
  let result;
  if(m.type==="poll"&&m.wait===true&&target.websocketExecution&&typeof m.previousOutput==="string"&&m.previousOutput.length<=64000){
    try{result=await waitForSnapshot(server,m.executionId,m.previousOutput);}catch{
      await new Promise(resolve=>setTimeout(resolve,1000));
    }
  }
  if(result===undefined){
  const response = await fetch(server.url.replace(/\/$/,"")+endpoint, {
    method:["poll","list","metadata"].includes(m.type)?"GET":"POST", headers:{"Content-Type":"application/json","Authorization":"Bearer "+server.token},
    body:["poll","cancel","list","metadata"].includes(m.type)?undefined:JSON.stringify({repl_id:repl.id,code:m.code,...(m.type==="execute"&&m.timeoutSeconds!==undefined?{timeout_seconds:m.timeoutSeconds}:{}),...(persistent?{session_id:sessionId}:{})}), redirect:"error", credentials:"omit",
    signal:AbortSignal.timeout(25000)
  });
  if (!response.ok) throw Error("REPL server HTTP "+response.status);
  if (m.type==="reset") return target;
  const reader = response.body.getReader(); let size=0; const decoder=new TextDecoder(); let raw="";
  try { while(true){const {done,value}=await reader.read(); if(done)break; size+=value.byteLength; if(size>1048576)throw Error("Response too large"); raw+=decoder.decode(value,{stream:true});} raw+=decoder.decode(); } finally { await reader.cancel().catch(()=>{}); }
  result=JSON.parse(raw);
  }
  if(m.type==="metadata"){
    if(!["idle","running","not_started"].includes(result.status)||result.repl_id&&result.repl_id!==repl.id)throw Error("Invalid session metadata");
    return {status:result.status,pid:Number.isSafeInteger(result.pid)&&result.pid>0?result.pid:null,cwd:typeof result.cwd==="string"?result.cwd.slice(0,16384):null};
  }
  if(m.type==="list"){
    if(!Array.isArray(result.executions)) throw Error("Invalid execution list");
    return {executions:result.executions.filter(j=>j && j.session_id===sessionId && j.repl_id===repl.id && typeof j.execution_id==="string" && /^[a-f0-9]{64}$/.test(j.execution_id) && ["running","ok","error","timeout","cancelled"].includes(j.status)).slice(0,128).map(j=>({executionId:j.execution_id,status:j.status,startedAt:Number(j.started_at)||0,finishedAt:Number(j.finished_at)||0}))};
  }
  if(target.asyncExecution && (!/^[a-f0-9]{64}$/.test(result.execution_id) || (["poll","cancel"].includes(m.type) && result.execution_id!==m.executionId) || result.repl_id!==repl.id || result.session_id!==sessionId)) throw Error("Invalid execution response");
  if(target.asyncExecution && result.status==="running") return {...target,executionId:result.execution_id,running:true,output:typeof result.output==="string"?result.output.slice(0,64000):""};
  if(typeof result.output!=="string" || !["ok","error","timeout","cancelled"].includes(result.status)) throw Error("Invalid REPL response");
  return {...target,...(target.asyncExecution?{executionId:result.execution_id}:{}), result:{status:result.status,exitCode:Number.isInteger(result.exit_code)?result.exit_code:null,output:result.output.slice(0,64000),sessionLost:!!result.session_lost,sessionCreated:!!result.session_created,truncated:!!result.truncated||result.output.length>64000}};
}
chrome.runtime.onMessage.addListener((m,sender,reply)=>{
  if(sender.id!==chrome.runtime.id || !sender.tab || sender.frameId!==0 || !sender.url?.startsWith("https://chatgpt.com/")) return;
  handle(m,sender).then(value=>reply({value}),e=>reply({error:String(e.message||e)})); return true;
});


// A port is scoped to a trusted top-level ChatGPT tab. Events are filtered
// to its current conversation target before crossing the content-script boundary.
chrome.runtime.onConnect?.addListener(port=>{
  const sender=port.sender;
  if(port.name!=="mentor-events"||sender?.id!==chrome.runtime.id||!sender.tab||sender.frameId!==0||!sender.url?.startsWith("https://chatgpt.com/"))return;
  let stop, disconnected=false, generation=0;
  const cleanup=()=>{if(stop){stop();stop=null;}};
  port.onDisconnect.addListener(()=>{disconnected=true;generation++;cleanup();});
  const post=value=>{if(!disconnected){try{port.postMessage(value);}catch{disconnected=true;cleanup();}}};
  port.onMessage.addListener(async message=>{
    const g=++generation;cleanup();
    try{
      if(message?.type!=="subscribe")return;
      const target=await handle({type:"target"},sender);
      if(disconnected||g!==generation)return;
      if(!target.sessionEvents||!target.persistent||message.sessionId!==target.sessionId||message.targetVersion!==target.targetVersion)throw Error("Event target unavailable");
      const {servers=[]}=await chrome.storage.local.get(["servers"]);
      const server=servers.find(s=>s.id===target.serverId);
      if(disconnected||g!==generation)return;
      if(!server||server.url!==target.url)throw Error("Server changed");
      const unsubscribe=connectionFor(server).listen(event=>{
        if(disconnected||g!==generation)return;
        if(!event){post({type:"unavailable"});return;}
        if(event.type==="state.invalidated"||event.session_id===target.sessionId)post({type:"changed"});
      });
      if(disconnected||g!==generation)unsubscribe();else stop=unsubscribe;
    }catch{if(g===generation)post({type:"unavailable"});}
  });
});
