(() => {
  const controls=new WeakMap();
  async function request(message){const reply=await chrome.runtime.sendMessage(message); if(!reply||reply.error)throw Error(reply?.error||"No response");return reply.value;}
  function insert(text){
    const editor=document.querySelector('#prompt-textarea[contenteditable="true"], textarea#prompt-textarea');
    if(!editor || !editor.isConnected) return false;
    editor.focus();
    if(editor instanceof HTMLTextAreaElement){editor.setSelectionRange(editor.value.length,editor.value.length);}
    else {const range=document.createRange();range.selectNodeContents(editor);range.collapse(false);const selection=getSelection();selection.removeAllRanges();selection.addRange(range);}
    return document.execCommand("insertText",false,text);
  }
  function scan(){
    for(const pre of document.querySelectorAll("main pre")){
      const code=pre.querySelector("code"); if(!code||controls.get(pre)?.isConnected)continue;
      const bar=document.createElement("div");bar.className="mentor-controls";
      const run=document.createElement("button");run.type="button";run.textContent="▶";run.title="Run with Mentor";run.setAttribute("aria-label","Run code with Mentor");
      const status=document.createElement("span");status.setAttribute("role","status");
      const reset=document.createElement("button");reset.type="button";reset.textContent="↻";reset.title="Reset current persistent REPL";reset.setAttribute("aria-label","Reset current persistent REPL");
      reset.addEventListener("click",async e=>{
        if(!e.isTrusted||run.disabled||reset.disabled)return;
        reset.disabled=true;run.disabled=true;
        try{
          const target=await request({type:"target"});
          if(!target.persistent)throw Error("Persistent mode is unavailable");
          if(!confirm("Reset "+target.label+" for this conversation? Interpreter state will be lost."))return;
          await request({type:"reset",serverId:target.serverId,replId:target.replId,sessionId:target.sessionId});
          status.textContent="Session reset";
        }catch(e){status.textContent=e.message;}finally{reset.disabled=false;run.disabled=false;}
      });
      bar.append(run,reset,status);pre.before(bar);controls.set(pre,bar);
      run.addEventListener("click",async event=>{
        if(!event.isTrusted||run.disabled)return;
        run.disabled=true;const page=location.href;
        try {
          const target=await request({type:"target"});
          const source=code.textContent;
          if(!source.trim())throw Error("Empty code block");
          if(!confirm("Execute this code on "+target.label+(target.persistent?" (persistent session)":" (stateless)")+"?\n\n"+source))return;
          status.textContent="Running…";
          const {result,autoInsert,label}=await request({type:"execute",serverId:target.serverId,replId:target.replId,sessionId:target.sessionId,code:source});
          const text="\n\nMentor result ("+label+", "+result.status+"):\n"+result.output+(result.sessionCreated?"\n[new session]":"")+(result.sessionLost?"\n[session lost; next execution starts fresh]":"")+(result.truncated?"\n[output truncated]":"");
          status.textContent=result.status;
          const output=document.createElement("details");const summary=document.createElement("summary");summary.textContent="REPL output";const body=document.createElement("pre");body.textContent=text;output.append(summary,body);
          const add=document.createElement("button");add.type="button";add.textContent="Insert result";
          add.addEventListener("click",e=>{if(e.isTrusted&&location.href===page)status.textContent=insert(text)?"Inserted":"Composer unavailable";});
          output.append(add);bar.append(output);
          if(autoInsert&&location.href===page&&bar.isConnected)status.textContent=insert(text)?"Inserted":"Use Insert result";
        }catch(e){status.textContent=String(e.message||e);}finally{run.disabled=false;}
      });
    }
  }
  let scheduled=false;new MutationObserver(()=>{if(!scheduled){scheduled=true;requestAnimationFrame(()=>{scheduled=false;scan();});}}).observe(document.body,{childList:true,subtree:true});scan();
})();

