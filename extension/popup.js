const $=id=>document.getElementById(id);
let servers=[],selected=null;
async function save(){await chrome.storage.local.set({servers,selected});render();}
function render(){
  $("target").replaceChildren(new Option("Choose REPL",""));
  $("servers").replaceChildren();
  for(const s of servers){
    for(const r of s.repls){const value=JSON.stringify({serverId:s.id,replId:r.id});$("target").add(new Option(s.name+" / "+r.name+(r.persistent?" (persistent available)":""),value));}
    const row=document.createElement("div");const label=document.createElement("span");label.textContent=s.name;
    const remove=document.createElement("button");remove.textContent="Remove";remove.onclick=async()=>{servers=servers.filter(x=>x.id!==s.id);if(selected?.serverId===s.id)selected=null;await save();};row.append(label,remove);$("servers").append(row);
  }
  $("target").value=selected?JSON.stringify(selected):"";
}
$("target").onchange=async()=>{selected=$("target").value?JSON.parse($("target").value):null;await save();};
$("auto").onchange=()=>chrome.storage.local.set({autoInsert:$("auto").checked});
$("persistent").onchange=()=>chrome.storage.local.set({sessionMode:$("persistent").checked});
$("form").onsubmit=async e=>{
  e.preventDefault();const button=e.target.querySelector("button");button.disabled=true;
  try{
    const url=new URL($("url").value);if(!["http:","https:"].includes(url.protocol)||url.username||url.password||url.search||url.hash)throw Error("Use an HTTP(S) base URL without credentials, query or fragment.");
    if(url.protocol==="http:"&&!confirm("HTTP transmits the token and code without TLS. Use only a trusted private network. Continue?"))return;
    const origin=url.protocol+"//"+url.hostname+"/*";
    if(!await chrome.permissions.request({origins:[origin]}))throw Error("Host permission denied");
    const base=url.href.replace(/\/$/,"");const token=$("token").value;
    const res=await fetch(base+"/v1/repls",{headers:{Authorization:"Bearer "+token},redirect:"error",credentials:"omit",signal:AbortSignal.timeout(10000)});
    if(!res.ok)throw Error("Discovery HTTP "+res.status);
    const {repls}=await res.json();
    if(!Array.isArray(repls)||!repls.length||repls.some(r=>typeof r.id!=="string"||!r.id||typeof r.name!=="string")||new Set(repls.map(r=>r.id)).size!==repls.length)throw Error("Invalid REPL list");
    const s={id:crypto.randomUUID(),name:$("name").value,url:base,token,repls:repls.map(({id,name,persistent,async_execution,web_terminal,default_timeout_seconds,max_timeout_seconds})=>({id,name,persistent:persistent===true,async_execution:async_execution===true,web_terminal:web_terminal===true,...(Number.isInteger(default_timeout_seconds)&&Number.isInteger(max_timeout_seconds)&&default_timeout_seconds>=1&&default_timeout_seconds<=max_timeout_seconds&&max_timeout_seconds<=1800?{default_timeout_seconds,max_timeout_seconds}:{})}))};servers.push(s);selected={serverId:s.id,replId:s.repls[0].id};await save();e.target.reset();$("status").textContent="Server added";
  }catch(e){$("status").textContent=e.message;}finally{button.disabled=false;}
};
(async()=>{await chrome.storage.local.setAccessLevel({accessLevel:"TRUSTED_CONTEXTS"});const data=await chrome.storage.local.get(["servers","selected","autoInsert","sessionMode","sessionSalt"]);if(!data.sessionSalt)await chrome.storage.local.set({sessionSalt:crypto.randomUUID()});$("persistent").checked=data.sessionMode!==false;servers=data.servers||[];selected=data.selected||null;$("auto").checked=data.autoInsert!==false;render();})().catch(e=>$("status").textContent=e.message);

