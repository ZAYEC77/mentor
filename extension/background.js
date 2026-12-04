// Wait for a changed cumulative snapshot. Never send execution commands over a
// reconnecting socket: HTTP POST remains the only submission path.
function waitForSnapshot(server, executionId, previousOutput) {
  return new Promise((resolve,reject)=>{
    const url=new URL(server.url.replace(/\/$/,"")+"/ws/v1");
    url.protocol=url.protocol==="https:"?"wss:":"ws:";
    let socket, timer, settled=false;
    const finish=(error,value)=>{
      if(settled)return;settled=true;clearTimeout(timer);
      if(socket){socket.onopen=socket.onmessage=socket.onerror=socket.onclose=null;try{socket.close();}catch{}}
      if(error)reject(error);else resolve(value);
    };
    try{socket=new WebSocket(url.href);}catch(e){finish(e);return;}
    timer=setTimeout(()=>finish(Error("WebSocket wait expired")),20000);
    socket.onopen=()=>{try{socket.send(JSON.stringify({token:server.token,execution_id:executionId}));}catch(e){finish(e);}};
    socket.onerror=socket.onclose=()=>finish(Error("WebSocket unavailable"));
    socket.onmessage=event=>{
      try{
        if(typeof event.data!=="string"||event.data.length>1048576)throw Error("Invalid WebSocket response");
        const message=JSON.parse(event.data), snapshot=message.execution;
        if(message.type!=="execution.snapshot"||snapshot?.execution_id!==executionId||typeof snapshot.output!=="string")throw Error("Invalid WebSocket snapshot");
        if(snapshot.status!=="running"||snapshot.output.slice(0,64000)!==previousOutput)finish(null,snapshot);
      }catch(e){finish(e);}
    };
  });
}
const ready = chrome.storage.local.setAccessLevel({accessLevel:"TRUSTED_CONTEXTS"});
async function handle(m, sender) {
  await ready;
  if(m.type==="getSidebarWidth"){const {sidebarWidth=420}=await chrome.storage.local.get(["sidebarWidth"]);return Number.isInteger(sidebarWidth)&&sidebarWidth>=1&&sidebarWidth<=16384?sidebarWidth:420;}
  if(m.type==="setSidebarWidth"){if(!Number.isInteger(m.width)||m.width<1||m.width>16384)throw Error("Invalid sidebar width");await chrome.storage.local.set({sidebarWidth:m.width});return {ok:true};}
  const {servers=[], selected=null, sessionMode=true, sessionEpoch=0, sessionSalt=""} = await chrome.storage.local.get(["servers","selected","sessionMode","sessionEpoch","sessionSalt"]);
  if(m.type==="targets")return {selected,targets:servers.flatMap(s=>s.repls.map(r=>({serverId:s.id,replId:r.id,label:s.name+" / "+r.name})))};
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
  const configBytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([server.url,server.name,repl.name,persistent,repl.async_execution===true,repl.web_terminal===true,repl.websocket_execution===true,repl.default_timeout_seconds,repl.max_timeout_seconds])));
  const targetVersion = Array.from(new Uint8Array(configBytes), b=>b.toString(16).padStart(2,"0")).join("");
  const target = {defaultTimeout:repl.default_timeout_seconds??null,maxTimeout:repl.max_timeout_seconds??null,asyncExecution:repl.async_execution===true,webTerminal:repl.web_terminal===true,websocketExecution:repl.websocket_execution===true,targetVersion,url:server.url,sessionId,persistent,serverId:server.id, replId:repl.id, label:server.name+" / "+repl.name};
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

