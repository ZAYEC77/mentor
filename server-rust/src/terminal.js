"use strict";
const $=id=>document.getElementById(id);
let token="", generation=0, timer=null, busy=false, active=null, selected="", localSessions=new Map(), preferred=new URLSearchParams(location.hash.slice(1)).get("session");
const preferredRepl=new URLSearchParams(location.hash.slice(1)).get("repl");
if(!/^[a-f0-9]{64}$/.test(preferred||""))preferred=null;
history.replaceState(null,"",location.pathname);
const status=(s)=>{$("status").textContent=s;};
const validId=s=>typeof s==="string"&&/^[a-f0-9]{64}$/.test(s);
async function api(path,body){
 const response=await fetch("v1/"+path,{method:body===undefined?"GET":"POST",headers:{Authorization:"Bearer "+token,"Content-Type":"application/json"},body:body===undefined?undefined:JSON.stringify(body),cache:"no-store",credentials:"omit",redirect:"error",signal:AbortSignal.timeout(10000)});
 if(!response.ok)throw Error("Server HTTP "+response.status);
 return response.json();
}
function addSession(id,repl){if(validId(id)&&["bash","python"].includes(repl))localSessions.set(id,repl);}
function updateOptions(){
 const repl=$("repl").value;
 const ids=[...localSessions].filter(([,r])=>r===repl).map(([id])=>id);
 if(!ids.includes(selected))selected=ids[0]||"";
 const signature=ids.join(",");
 if($("session").dataset.signature!==signature){
  $("session").replaceChildren(new Option("Select or create a session",""));
  for(const id of ids)$("session").add(new Option(id.slice(0,16)+"…",id));
  $("session").dataset.signature=signature;
 }
 $("session").value=selected;
 $("sessioninfo").textContent=selected?"Session ID: "+selected+(sessionMeta?" · "+sessionMeta.status+(sessionMeta.pid?" · PID "+sessionMeta.pid:"")+(sessionMeta.cwd?" · "+sessionMeta.cwd:""):""):"No session selected";
 $("run").disabled=busy||!selected||!!active||!verified;
 $("stop").disabled=!active||!verified;
 $("new").disabled=busy;
 $("repl").disabled=busy;
 $("session").disabled=busy;
}
function render(jobs){
 const node=$("transcript"), pinned=node.scrollHeight-node.scrollTop-node.clientHeight<50, scroll=node.scrollTop;
 const fragment=document.createDocumentFragment();
 for(const job of jobs){
  const block=document.createElement("div"), prompt=document.createElement("div"), output=document.createElement("div"), meta=document.createElement("div");
  prompt.className="prompt";prompt.textContent=($("repl").value==="python"?">>> ":"$ ")+(typeof job.code==="string"?job.code:"[command unavailable]");
  output.textContent=typeof job.output==="string"?job.output:"";
  meta.className=job.status==="error"?"meta error":"meta";meta.textContent=job.status+(job.session_lost?" · Session lost":"")+(job.truncated?" · Output truncated":"");
  block.append(prompt,output,meta);fragment.append(block);
 }
 node.replaceChildren(fragment);node.scrollTop=pinned?node.scrollHeight:scroll;
}
let refreshing=false, refreshPending=false, revision=0, verified=false;
let liveSocket=null, liveExecution=null, websocketSupported=false;
function closeLive(){const socket=liveSocket;liveSocket=null;liveExecution=null;if(socket){socket.onopen=socket.onmessage=socket.onclose=socket.onerror=null;try{socket.close();}catch{}}}
function followExecution(id){
 if(!websocketSupported||!validId(id)){closeLive();return;}
 if(liveSocket&&liveExecution===id)return;
 closeLive();const g=generation,url=new URL("ws/v1",location.href);url.protocol=location.protocol==="https:"?"wss:":"ws:";
 let socket;try{socket=new WebSocket(url.href);}catch{return;}
 liveSocket=socket;liveExecution=id;
 socket.onopen=()=>{if(g===generation&&socket===liveSocket)socket.send(JSON.stringify({token,execution_id:id}));};
 socket.onmessage=event=>{if(g!==generation||socket!==liveSocket)return;try{const message=JSON.parse(event.data);if(message.type!=="execution.snapshot"||message.execution?.execution_id!==id)return;refresh();}catch{closeLive();}};
 socket.onclose=socket.onerror=()=>{if(socket===liveSocket)closeLive();};
}
const completedCache=new Map();
let sessionMeta=null;
async function refresh(){
 if(!token)return;
 if(refreshing){refreshPending=true;return;}
 refreshing=true;const g=generation, rev=revision;
 try{
  const {executions}=await api("executions");
  if(g!==generation||rev!==revision)return;
  for(const j of executions)addSession(j.session_id,j.repl_id);
  if(preferred&&!localSessions.has(preferred)&&["bash","python"].includes(preferredRepl))addSession(preferred,preferredRepl);
  if(preferred&&localSessions.has(preferred)){$("repl").value=localSessions.get(preferred);selected=preferred;preferred=null;}
  updateOptions();
  const id=selected;
  const repl=$("repl").value;
  const jobs=executions.filter(j=>j.session_id===id&&j.repl_id===repl).sort((a,b)=>a.started_at-b.started_at);
  if(!busy)active=jobs.find(j=>j.status==="running")?.execution_id||null;
  followExecution(active);
  // Load bounded snapshots for the most recent commands, including active output.
  const [snapshots,meta]=await Promise.all([Promise.all(jobs.slice(-20).map(async j=>{
    if(j.status!=="running"&&completedCache.has(j.execution_id))return completedCache.get(j.execution_id);
    try{const snapshot=await api("executions/"+j.execution_id);
      if(g===generation&&snapshot.status!=="running"){completedCache.set(j.execution_id,snapshot);while(completedCache.size>128)completedCache.delete(completedCache.keys().next().value);}
      return snapshot;
    }catch{return j;}
  })),id?api("sessions/"+id).catch(()=>null):null]);
  if(g!==generation||rev!==revision||id!==selected||repl!==$("repl").value)return;
  sessionMeta=meta;render(snapshots);verified=true;status("Connected");updateOptions();
 }catch(e){if(g===generation){verified=false;status(e.message+" · reconnecting");updateOptions();}}
 finally{refreshing=false;if(refreshPending){refreshPending=false;queueMicrotask(refresh);}}
}
$("connect").onclick=async()=>{
 const candidate=$("token").value.trim();if(!candidate)return;
 $("connect").disabled=true;token=candidate;
 try{const {repls}=await api("repls");if(!Array.isArray(repls))throw Error("Invalid server response");
  $("token").value="";$("login").hidden=true;$("console").hidden=false;
  websocketSupported=repls.some(r=>r.websocket_execution===true);
  $("timeout").value=repls.find(r=>r.id==="bash")?.default_timeout_seconds||300;
  const g=generation;status("Connected");await refresh();if(g===generation&&token)timer=setInterval(refresh,1500);
 }catch(e){token="";status(e.message);}finally{$("connect").disabled=false;}
};
$("disconnect").onclick=()=>{generation++;revision++;verified=false;closeLive();websocketSupported=false;refreshPending=false;clearInterval(timer);timer=null;token="";selected="";active=null;busy=false;localSessions.clear();completedCache.clear();sessionMeta=null;$("transcript").replaceChildren();$("code").value="";$("console").hidden=true;$("login").hidden=false;status("Disconnected");};
$("repl").onchange=()=>{revision++;verified=false;closeLive();sessionMeta=null;selected="";active=null;render([]);updateOptions();refresh();};
$("session").onchange=()=>{revision++;verified=false;closeLive();sessionMeta=null;selected=$("session").value;active=null;render([]);updateOptions();refresh();};
$("new").onclick=()=>{revision++;verified=false;closeLive();sessionMeta=null;const id=Array.from(crypto.getRandomValues(new Uint8Array(32)),b=>b.toString(16).padStart(2,"0")).join("");addSession(id,$("repl").value);selected=id;active=null;render([]);updateOptions();refresh();};
async function run(){
 const code=$("code").value, timeout=Number($("timeout").value), id=selected, repl=$("repl").value,g=generation;
 if(busy||active||!verified||!validId(id)||!code.trim()||code.length>65536||!Number.isInteger(timeout)||timeout<1||timeout>1800)return;
 if(!confirm("Execute this command in "+repl+" session "+id.slice(0,12)+"?"))return;
 revision++;busy=true;verified=false;updateOptions();
 try{const job=await api("executions",{repl_id:repl,session_id:id,code,timeout_seconds:timeout});if(g!==generation)return;active=job.execution_id;followExecution(active);$("code").value="";status("Execution started");}
 catch(e){if(g===generation)status(e.message+" · outcome unknown; do not retry automatically");}
 finally{if(g===generation){revision++;busy=false;updateOptions();refresh();}}
}
$("run").onclick=run;
$("code").onkeydown=e=>{if((e.ctrlKey||e.metaKey)&&e.key==="Enter"){e.preventDefault();run();}};
$("stop").onclick=async()=>{if(!validId(active)||!confirm("Cancel active execution? Session state may be lost."))return;try{await api("executions/"+active+"/cancel",{});refresh();}catch(e){status(e.message);}};
