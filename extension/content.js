(() => {
  const controls=new WeakMap();
  async function request(message){const reply=await chrome.runtime.sendMessage(message); if(!reply||reply.error)throw Error(reply?.error||"No response");return reply.value;}
  function findComposer(){
    const candidates=[...document.querySelectorAll('[data-composer-markdown][contenteditable="true"][role="textbox"], #prompt-textarea[contenteditable="true"], textarea#prompt-textarea')].filter(el=>{
      const rect=el.getBoundingClientRect();
      return el.isConnected && !el.closest('[inert], [hidden], [aria-hidden="true"]') && rect.width>0 && rect.height>0 && getComputedStyle(el).visibility==="visible" && !el.disabled && !el.readOnly;
    });
    return candidates.find(el=>el===document.activeElement)||candidates.at(-1);
  }
  function insert(text){
    const started=performance.now();
    const editor=findComposer();
    if(!editor || !editor.isConnected) return false;
    let method="insertText", inserted=false;
    try {
      editor.focus();
      if(editor instanceof HTMLTextAreaElement){
        editor.setSelectionRange(editor.value.length,editor.value.length);
      } else {
        const range=document.createRange();range.selectNodeContents(editor);range.collapse(false);
        const selection=getSelection();selection.removeAllRanges();selection.addRange(range);
        // ProseMirror handles plain-text paste in a single editor transaction.
        // An unhandled synthetic paste has no native default action.
        if(typeof ClipboardEvent==="function" && typeof DataTransfer==="function"){
          const clipboardData=new DataTransfer();
          clipboardData.setData("text/plain",text);
          const event=new ClipboardEvent("paste",{clipboardData,bubbles:true,cancelable:true,composed:true});
          const before=editor.textContent;
          const handled=!editor.dispatchEvent(event);
          // ChatGPT may consume large pastes as document attachments instead
          // of changing the editor text. Cancellation means the host owns the
          // paste; do not retry or reopen the modal while it processes it.
          if(handled){
            method="paste";inserted=true;return true;
          }
          if(editor.textContent!==before){method="paste";inserted=true;return true;}
        }
      }
      inserted=document.execCommand("insertText",false,text);
      return inserted;
    } finally {
      console.debug("[Mentor] composer insertion",{method,inserted,characters:text.length,durationMs:Math.round(performance.now()-started)});
    }
  }
  if(typeof MentorSidebar!=="undefined")MentorSidebar.insertResult=insert;
  // Only decorate submitted messages, never the composer or an inline editor.
  const messageSelector=[
    '[data-message-author-role]',
    '[data-chatgpt-assistant-response]',
    '[data-markdown-text-style="assistant-message"]'
  ].join(', ');
  const editorSelector='[contenteditable]:not([contenteditable="false"]), [data-composer-markdown], #prompt-textarea, textarea, [role="textbox"], form';
  function eligible(block){
    return block.isConnected && !!block.closest(messageSelector) &&
      !block.closest(editorSelector) && !block.closest('.mentor-controls') &&
      (block.matches('[data-code-block="true"]') || !block.closest('[data-code-block="true"]'));
  }
  function scan(){
    const blocks=[...document.querySelectorAll('main [data-code-block="true"], main pre')].filter(eligible);
    for(const block of blocks){
      const toolbar=block.querySelector('[data-code-block-controls]');
      const code=block.querySelector('[data-code-block-source] code, pre code') || (block.matches('pre')?block.querySelector('code'):null);
      if(!code || (toolbar && toolbar.closest(editorSelector)))continue;
      const existing=controls.get(block);
      if(existing?.bar.isConnected && existing.toolbar===toolbar)continue;
      existing?.bar.remove();
      existing?.results.remove();
      const bar=document.createElement("div");bar.className="mentor-controls";
      const run=document.createElement("button");run.type="button";run.textContent="▶";run.title="Run with Mentor";run.setAttribute("aria-label","Run code with Mentor");
      const status=document.createElement("span");status.setAttribute("role","status");
      const reset=document.createElement("button");reset.type="button";reset.textContent="↻";reset.title="Reset current persistent REPL";reset.setAttribute("aria-label","Reset current persistent REPL");
      reset.addEventListener("click",async e=>{
        if(!e.isTrusted||run.disabled||reset.disabled||!eligible(block))return;
        reset.disabled=true;run.disabled=true;const page=location.href;
        try{
          const target=await request({type:"target"});
          if(!target.persistent)throw Error("Persistent mode is unavailable");
          if(!await MentorExecution.open({target,reset:true,isCurrent:()=>location.href===page&&eligible(block)}))return;
          if(location.href!==page||!eligible(block))throw Error("Conversation changed");
          await request({type:"reset",serverId:target.serverId,replId:target.replId,sessionId:target.sessionId,targetVersion:target.targetVersion});
          status.textContent="Session reset";
        }catch(e){status.textContent=e.message;}finally{reset.disabled=false;run.disabled=false;}
      });
      const results=document.createElement("div");results.className="mentor-controls mentor-results";
      bar.append(run,reset,status);
      if(toolbar)toolbar.append(bar);else block.before(bar);
      block.after(results);
      controls.set(block,{bar,toolbar,results});
      run.addEventListener("click",async event=>{
        if(!event.isTrusted||run.disabled||!eligible(block))return;
        run.disabled=true;const page=location.href;
        try {
          const liveCode=block.querySelector('[data-code-block-source] code, pre code') || (block.matches('pre')?block.querySelector('code'):null);
          if(!eligible(block)||!liveCode)throw Error("Code block unavailable");
          const source=block.closest('[data-chatgpt-copy-code]')?.getAttribute('data-chatgpt-copy-code') ?? liveCode.textContent;
          if(!source.trim())throw Error("Empty code block");
          const approval=await MentorExecution.open({loadTarget:async()=>{
            const started=performance.now();
            try{return await request({type:"target"});}
            finally{console.debug("[Mentor] REPL target lookup",{durationMs:Math.round(performance.now()-started)});}
          },source,isCurrent:()=>location.href===page&&eligible(block)&&bar.isConnected,onInsert:insert});
          if(!approval)return;
          const target=approval.target;
          if(location.href!==page||!eligible(block))throw Error("Conversation changed");
          status.textContent="Running…";
          const activity=typeof MentorSidebar!=="undefined"?MentorSidebar.begin({target,code:approval.code,page}):null;
          const started=performance.now();
          let result, label=target.label;
          try {
            const identity={serverId:target.serverId,replId:target.replId,sessionId:target.sessionId,targetVersion:target.targetVersion};
            let reply=await request({type:"execute",...identity,code:approval.code,...(approval.timeoutSeconds!==undefined?{timeoutSeconds:approval.timeoutSeconds}:{})});
            const live=document.createElement("pre");
            const stop=document.createElement("button");stop.type="button";stop.textContent="Stop";
            if(reply.running){
              approval.setStop(()=>request({type:"cancel",...identity,executionId:reply.executionId}));
              results.append(stop,live);
              stop.addEventListener("click",async e=>{if(!e.isTrusted||stop.disabled||location.href!==page)return;stop.disabled=true;try{await request({type:"cancel",...identity,executionId:reply.executionId});stop.textContent="Stopping…";}catch(error){stop.disabled=false;stop.textContent="Retry stop";status.textContent=error.message;}});
            }
            try{while(reply.running){
              live.textContent=reply.output||"";
              approval.progress(reply);
              if(activity) MentorSidebar.progress(activity,reply);
              status.textContent="Running · "+reply.executionId.slice(0,8);
              if(!reply.websocketExecution)await new Promise(resolve=>setTimeout(resolve,1000));
              if(location.href!==page) throw Error("Conversation changed; execution continues on server");
              reply=await request({type:"poll",...identity,executionId:reply.executionId,wait:true,previousOutput:reply.output||""});
            }
            }finally{stop.remove();live.remove();}
            if(activity&&reply.executionId)activity.executionId=reply.executionId;
            ({result,label}=reply);
          } catch (error) {
            result={status:"request failed",output:String(error.message||error),unconfirmed:true};
          }
          const durationMs=Math.round(performance.now()-started);
          if(activity) MentorSidebar.finish(activity,result,durationMs);
          const text=MentorExecution.format({label,result,code:approval.code,durationMs,modified:approval.code!==source,language:({bash:"bash",python:"python",zsh:"zsh"})[target.replId]||""});
          status.textContent=result.status;
          const output=document.createElement("details");const summary=document.createElement("summary");summary.textContent="Execution · "+result.status+" · "+MentorExecution.formatDuration(durationMs);const body=document.createElement("pre");body.textContent=text;output.append(summary,body);
          const add=document.createElement("button");add.type="button";add.textContent="Insert result";
          add.addEventListener("click",e=>{if(e.isTrusted&&location.href===page&&eligible(block))status.textContent=insert(text)?"Inserted":"Composer unavailable";});
          output.append(add);results.append(output);
          approval.complete({result,text,durationMs});
        }catch(e){status.textContent=String(e.message||e);}finally{run.disabled=false;}
      });
    }
  }
  function start(){
    let scheduled=false;
    new MutationObserver((records=[])=>{
      // Composer edits and Mentor's own output cannot introduce eligible blocks.
      if(!records.some(record=>{
        const target=record.target.nodeType===1?record.target:record.target.parentElement;
        if(target?.closest(editorSelector+", .mentor-controls"))return false;
        const nodes=[...record.addedNodes,...record.removedNodes];
        return nodes.some(node=>node.nodeType===1 && !node.matches(".mentor-controls") &&
          (node.matches('main, pre, code, [data-code-block="true"], [data-code-block-controls], '+messageSelector) ||
           node.querySelector('main, pre, code, [data-code-block="true"], [data-code-block-controls]'))) ||
          !!target?.closest('[data-code-block="true"], pre');
      }))return;
      if(!scheduled){scheduled=true;requestAnimationFrame(()=>{scheduled=false;scan();});}
    }).observe(document.body,{childList:true,subtree:true});scan();
  }
  if (document.body) start();
  else document.addEventListener("DOMContentLoaded", start, {once:true});
})();

