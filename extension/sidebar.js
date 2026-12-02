/* Page-local execution monitor. Never sends commands or accesses server credentials. */
const MentorSidebar = (() => {
  const records = [];
  let host, shadow, panel, list, selected, timer;
  const el = (tag, text) => { const node = document.createElement(tag); if(text !== undefined) node.textContent = text; return node; };
  const key = target => JSON.stringify([target.serverId,target.replId,target.sessionId]);
  function begin({target,code,page}) {
    const record = {target:{label:target.label,serverId:target.serverId,replId:target.replId,sessionId:target.sessionId},code,page,started:Date.now(),status:"Pending response"};
    records.unshift(record);
    const completed = records.filter(r=>r.durationMs !== undefined);
    if(completed.length>50) records.splice(records.indexOf(completed.at(-1)),1);
    render(); return record;
  }
  function progress(record,reply) {
    record.status="running";record.executionId=reply.executionId;record.output=String(reply.output??"").slice(0,64000);render();
  }
  function finish(record,result,durationMs) {
    record.status = result.unconfirmed ? "Outcome unknown" : result.status;
    record.durationMs = durationMs;
    record.output = String(result.output ?? "").slice(0,64000);
    record.sessionLost = !!result.sessionLost;
    render();
  }
  function render() {
    if(!list) return;
    const expanded=new Set([...list.querySelectorAll("details[open]")].map(d=>d.dataset.record));
    list.replaceChildren();
    if(selected) {
      const current = el("section");
      current.append(el("strong","Selected target"),el("div",selected.label),el("small",selected.sessionId ? "Session "+selected.sessionId.slice(0,12) : "Stateless"));
      list.append(current);
    }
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
        details.dataset.record=String(record.started)+":"+records.indexOf(record);details.open=expanded.has(details.dataset.record);
        if(record.executionId) summary.textContent+=" · "+record.executionId.slice(0,8);
        details.append(summary,el("small",new URL(record.page).pathname),el("pre",record.code));
        if(record.sessionLost) details.append(el("p","Session lost; next execution starts fresh."));
        if(record.output !== undefined) details.append(el("pre",record.output));
        group.append(details);
      }
      list.append(group);
    }
  }
  async function refresh() {
    const page=location.href;
    try {
      const response=await chrome.runtime.sendMessage({type:"target"});
      if(page!==location.href) return;
      selected=response?.error ? null : response?.value;
    } catch { selected=null; }
    render();
  }
  function mount() {
    if(host?.isConnected) return;
    host=el("div"); host.style.cssText="position:fixed;right:12px;top:64px;z-index:2147483646;";
    shadow=host.attachShadow({mode:"closed"});
    const style=el("style",":host{font:14px system-ui;color-scheme:light dark}button{font:inherit;cursor:pointer;background:Canvas;color:CanvasText;border:1px solid GrayText;border-radius:8px;padding:8px}aside{position:fixed;right:0;top:0;bottom:0;width:min(360px,90vw);box-sizing:border-box;background:Canvas;color:CanvasText;border-left:1px solid GrayText;padding:16px;overflow:auto;box-shadow:0 0 20px #0003}aside[hidden]{display:none}header{display:flex;justify-content:space-between;align-items:center}section{border:1px solid GrayText;border-radius:8px;padding:12px;margin:12px 0;overflow-wrap:anywhere}small{display:block;color:GrayText;margin:4px 0}pre{white-space:pre-wrap;overflow-wrap:anywhere;font:12px monospace;background:color-mix(in srgb,CanvasText 7%,Canvas);padding:8px}details{margin-top:10px}summary{cursor:pointer}");
    const toggle=el("button","Mentor"); toggle.setAttribute("aria-expanded","false");
    panel=el("aside"); panel.hidden=true; panel.setAttribute("aria-label","Mentor execution monitor");
    const header=el("header"), close=el("button","Close"), reload=el("button","Refresh target");
    header.append(el("strong","Mentor · Sessions"),close);
    list=el("div"); panel.append(header,el("small","This tab · client-observed activity"),reload,list);
    function setOpen(open) {panel.hidden=!open;toggle.hidden=open;toggle.setAttribute("aria-expanded",String(open)); if(open) {render();refresh();} }
    toggle.addEventListener("click",e=>{if(e.isTrusted)setOpen(true);});
    close.addEventListener("click",e=>{if(e.isTrusted){setOpen(false);toggle.focus();}});
    reload.addEventListener("click",e=>{if(e.isTrusted)refresh();});
    shadow.append(style,toggle,panel);document.body.append(host);
  }
  if(typeof document!=="undefined") {
    if(document.body) mount(); else document.addEventListener("DOMContentLoaded",mount,{once:true});
  }
  return {begin,progress,finish};
})();
