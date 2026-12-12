const $=id=>document.getElementById(id);
let servers=[],selected=null;
async function save(){await chrome.storage.local.set({servers,selected});render();}
async function discover(base,token){
  const res=await fetch(base+"/v1/repls",{headers:{Authorization:"Bearer "+token},redirect:"error",credentials:"omit",signal:AbortSignal.timeout(10000)});
  if(!res.ok)throw Error("Discovery HTTP "+res.status);
  const {repls}=await res.json();
  if(!Array.isArray(repls)||!repls.length||repls.some(r=>typeof r.id!=="string"||!r.id||typeof r.name!=="string")||new Set(repls.map(r=>r.id)).size!==repls.length)throw Error("Invalid REPL list");
  return repls.map(({id,name,persistent,async_execution,web_terminal,websocket_execution,session_events,sudo_status,default_timeout_seconds,max_timeout_seconds})=>({id,name,persistent:persistent===true,async_execution:async_execution===true,web_terminal:web_terminal===true,websocket_execution:websocket_execution===true,session_events:session_events===true,...(['available','unavailable','disabled'].includes(sudo_status)?{sudo_status}:{}),...(Number.isInteger(default_timeout_seconds)&&Number.isInteger(max_timeout_seconds)&&default_timeout_seconds>=1&&default_timeout_seconds<=max_timeout_seconds&&max_timeout_seconds<=1800?{default_timeout_seconds,max_timeout_seconds}:{})}));
}
async function refreshServer(id){
  const original=servers.find(s=>s.id===id);
  if(!original)throw Error("Server no longer exists");
  const repls=await discover(original.url,original.token);
  const latest=await chrome.storage.local.get(["servers","selected"]);
  const current=(latest.servers||[]).find(s=>s.id===id);
  if(!current||current.url!==original.url||current.token!==original.token)throw Error("Server changed during discovery");
  servers=latest.servers.map(s=>s.id===id?{...s,repls}:s);
  selected=latest.selected||null;
  if(selected?.serverId===id&&!repls.some(r=>r.id===selected.replId))selected=null;
  await save();
}
function render(){
  $("target").replaceChildren(new Option("Choose REPL",""));
  $("servers").replaceChildren();
  for(const s of servers){
    for(const r of s.repls){const value=JSON.stringify({serverId:s.id,replId:r.id});$("target").add(new Option(s.name+" / "+r.name+(r.persistent?" (persistent available)":"")+(r.sudo_status==="available"?" · sudo probe OK":r.sudo_status==="unavailable"?" · sudo probe failed":""),value));}
    const row=document.createElement("div");const label=document.createElement("span");label.textContent=s.name;
    const remove=document.createElement("button");remove.textContent="Remove";remove.onclick=async()=>{servers=servers.filter(x=>x.id!==s.id);if(selected?.serverId===s.id)selected=null;await save();};const refresh=document.createElement("button");refresh.textContent="Refresh";refresh.title="Discover capabilities without changing session identity";refresh.onclick=async()=>{refresh.disabled=true;try{await refreshServer(s.id);$("status").textContent="Server capabilities updated";}catch(e){$("status").textContent=e.message;}finally{refresh.disabled=false;}};row.append(label,refresh,remove);$("servers").append(row);
  }
  $("target").value=selected?JSON.stringify(selected):"";
}
$("target").onchange=async()=>{selected=$("target").value?JSON.parse($("target").value):null;await save();};
$("persistent").onchange=()=>chrome.storage.local.set({sessionMode:$("persistent").checked});
$("form").onsubmit=async e=>{
  e.preventDefault();const button=e.target.querySelector("button");button.disabled=true;
  try{
    const url=new URL($("url").value);if(!["http:","https:"].includes(url.protocol)||url.username||url.password||url.search||url.hash)throw Error("Use an HTTP(S) base URL without credentials, query or fragment.");
    if(url.protocol==="http:"&&!confirm("HTTP transmits the token and code without TLS. Use only a trusted private network. Continue?"))return;
    const origin=url.protocol+"//"+url.hostname+"/*";
    if(!await chrome.permissions.request({origins:[origin]}))throw Error("Host permission denied");
    const base=url.href.replace(/\/$/,"");const token=$("token").value;
    const repls=await discover(base,token);
    const s={id:crypto.randomUUID(),name:$("name").value,url:base,token,repls};servers.push(s);selected={serverId:s.id,replId:s.repls[0].id};await save();e.target.reset();$("status").textContent="Server added";
  }catch(e){$("status").textContent=e.message;}finally{button.disabled=false;}
};
(async()=>{await chrome.storage.local.setAccessLevel({accessLevel:"TRUSTED_CONTEXTS"});const data=await chrome.storage.local.get(["servers","selected","sessionMode","sessionSalt"]);if(!data.sessionSalt)await chrome.storage.local.set({sessionSalt:crypto.randomUUID()});$("persistent").checked=data.sessionMode!==false;servers=data.servers||[];selected=data.selected||null;render();})().catch(e=>$("status").textContent=e.message);

