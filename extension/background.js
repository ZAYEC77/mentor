const ready = chrome.storage.local.setAccessLevel({accessLevel:"TRUSTED_CONTEXTS"});
async function handle(m) {
  await ready;
  const {servers=[], selected=null, autoInsert=true} = await chrome.storage.local.get(["servers","selected","autoInsert"]);
  const server = servers.find(s => s.id === selected?.serverId);
  const repl = server?.repls.find(r => r.id === selected?.replId);
  if (!server || !repl) throw Error("Choose a REPL in the Mentor popup first.");
  const target = {serverId:server.id, replId:repl.id, label:server.name+" / "+repl.name, autoInsert};
  if (m.type === "target") return target;
  if (m.type !== "execute" || m.serverId !== server.id || m.replId !== repl.id) throw Error("Target changed; try again.");
  if (typeof m.code !== "string" || !m.code.trim() || m.code.length > 65536) throw Error("Invalid or oversized code.");
  const url = new URL(server.url);
  if (!["http:","https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw Error("Invalid server URL.");
  const response = await fetch(server.url.replace(/\/$/,"")+"/v1/execute", {
    method:"POST", headers:{"Content-Type":"application/json","Authorization":"Bearer "+server.token},
    body:JSON.stringify({repl_id:repl.id,code:m.code}), redirect:"error", credentials:"omit",
    signal:AbortSignal.timeout(25000)
  });
  if (!response.ok) throw Error("REPL server HTTP "+response.status);
  const reader = response.body.getReader(); let size=0; const decoder=new TextDecoder(); let raw="";
  try { while(true){const {done,value}=await reader.read(); if(done)break; size+=value.byteLength; if(size>262144)throw Error("Response too large"); raw+=decoder.decode(value,{stream:true});} raw+=decoder.decode(); } finally { await reader.cancel().catch(()=>{}); }
  const result=JSON.parse(raw);
  if(typeof result.output!=="string" || !["ok","error","timeout"].includes(result.status)) throw Error("Invalid REPL response");
  return {...target, result:{status:result.status,output:result.output.slice(0,64000),truncated:!!result.truncated||result.output.length>64000}};
}
chrome.runtime.onMessage.addListener((m,sender,reply)=>{
  if(sender.id!==chrome.runtime.id || !sender.tab || sender.frameId!==0 || !sender.url?.startsWith("https://chatgpt.com/")) return;
  handle(m).then(value=>reply({value}),e=>reply({error:String(e.message||e)})); return true;
});

