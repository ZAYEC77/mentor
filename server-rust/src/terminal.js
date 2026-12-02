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
 $("sessioninfo").textContent=selected?"Session ID: "+selected:"No session selected";
 $("run").disabled=busy||!selected||!!active;
 $("stop").disabled=!active;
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
let refreshing=false;
async function refresh(){
 if(!token||refreshing)return;
 refreshing=true;const g=generation;
 try{
  const {executions}=await api("executions");
  if(g!==generation)return;
  for(const j of executions)addSession(j.session_id,j.repl_id);
  if(preferred&&!localSessions.has(preferred)&&["bash","python"].includes(preferredRepl))addSession(preferred,preferredRepl);
  if(preferred&&localSessions.has(preferred)){$("repl").value=localSessions.get(preferred);selected=preferred;preferred=null;}
  updateOptions();
  const id=selected;
  const repl=$("repl").value;
  const jobs=executions.filter(j=>j.session_id===id&&j.repl_id===repl).sort((a,b)=>a.started_at-b.started_at);
  if(!busy)active=jobs.find(j=>j.status==="running")?.execution_id||null;
  // Load bounded snapshots for the most recent commands, including active output.
  const snapshots=await Promise.all(jobs.slice(-20).map(j=>api("executions/"+j.execution_id).catch(()=>j)));
  if(g!==generation||id!==selected||repl!==$("repl").value)return;
  render(snapshots);status("Connected");updateOptions();
 }catch(e){if(g===generation)status(e.message+" · reconnecting");}
 finally{refreshing=false;}
}
$("connect").onclick=async()=>{
 const candidate=$("token").value.trim();if(!candidate)return;
 $("connect").disabled=true;token=candidate;
 try{const {repls}=await api("repls");if(!Array.isArray(repls))throw Error("Invalid server response");
  $("token").value="";$("login").hidden=true;$("console").hidden=false;
  $("timeout").value=repls.find(r=>r.id==="bash")?.default_timeout_seconds||300;
  status("Connected");await refresh();timer=setInterval(refresh,1500);
 }catch(e){token="";status(e.message);}finally{$("connect").disabled=false;}
};
$("disconnect").onclick=()=>{generation++;clearInterval(timer);timer=null;token="";selected="";active=null;busy=false;localSessions.clear();$("transcript").replaceChildren();$("code").value="";$("console").hidden=true;$("login").hidden=false;status("Disconnected");};
$("repl").onchange=()=>{selected="";active=null;render([]);updateOptions();refresh();};
$("session").onchange=()=>{selected=$("session").value;active=null;render([]);updateOptions();refresh();};
$("new").onclick=()=>{const id=Array.from(crypto.getRandomValues(new Uint8Array(32)),b=>b.toString(16).padStart(2,"0")).join("");addSession(id,$("repl").value);selected=id;active=null;render([]);updateOptions();};
async function run(){
 const code=$("code").value, timeout=Number($("timeout").value), id=selected, repl=$("repl").value,g=generation;
 if(busy||active||!validId(id)||!code.trim()||code.length>65536||!Number.isInteger(timeout)||timeout<1||timeout>1800)return;
 if(!confirm("Execute this command in "+repl+" session "+id.slice(0,12)+"?"))return;
 busy=true;updateOptions();
 try{const job=await api("executions",{repl_id:repl,session_id:id,code,timeout_seconds:timeout});if(g!==generation)return;active=job.execution_id;$("code").value="";status("Execution started");}
 catch(e){if(g===generation)status(e.message+" · outcome unknown; do not retry automatically");}
 finally{if(g===generation){busy=false;updateOptions();refresh();}}
}
$("run").onclick=run;
$("code").onkeydown=e=>{if((e.ctrlKey||e.metaKey)&&e.key==="Enter"){e.preventDefault();run();}};
$("stop").onclick=async()=>{if(!validId(active)||!confirm("Cancel active execution? Session state may be lost."))return;try{await api("executions/"+active+"/cancel",{});refresh();}catch(e){status(e.message);}};
