const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const {webcrypto} = require("node:crypto");
const source = fs.readFileSync(require.resolve("../extension/background.js"), "utf8");

function harness(responder = () => ({status:"ok",output:"hello",exit_code:0})) {
  let listener;
  const calls = [], tabs = [];
  const state = {
    servers: [{id:"s", name:"Server", url:"http://localhost:8080", token:"test", repls:[{id:"bash",name:"Bash",persistent:true}]}],
    selected:{serverId:"s",replId:"bash"}, sessionSalt:"test-salt", sessionMode:true
  };
  const chrome = {tabs:{create:async options=>{tabs.push(options);}},runtime:{id:"mentor",onMessage:{addListener(fn){listener=fn;}}},
    storage:{local:{setAccessLevel:async()=>{},get:async()=>structuredClone(state),set:async values=>Object.assign(state,values)}}};
  vm.runInNewContext(source,{chrome,crypto:webcrypto,TextEncoder,TextDecoder,URL,URLSearchParams,AbortSignal,
    fetch:async (url,options)=>{calls.push({url,options});return new Response(JSON.stringify(responder(url,options)));}});
  const sender={id:"mentor",tab:{id:1},frameId:0,url:"https://chatgpt.com/c/test"};
  const send=(m,s=sender)=>new Promise(resolve=>listener(m,s,resolve));
  return {state,calls,tabs,send,sender};
}
function execute(target,code="echo hello") {
  return {type:"execute",serverId:target.serverId,replId:target.replId,sessionId:target.sessionId,targetVersion:target.targetVersion,code};
}
test("approved target executes exactly the edited code",async()=>{
  const h=harness();
  const {value:t}=await h.send({type:"target"});
  assert.equal(t.url,h.state.servers[0].url);
  assert.equal(Object.hasOwn(t,"token"),false);
  const reply=await h.send(execute(t,"echo edited"));
  assert.equal(reply.value.result.exitCode,0);
  assert.equal(h.calls.length,1);
  assert.equal(JSON.parse(h.calls[0].options.body).code,"echo edited");
});
test("changed URL rejects stale approval without contacting server",async()=>{
  const h=harness();
  const {value:t}=await h.send({type:"target"});
  h.state.servers[0].url="http://localhost:8081";
  assert.match((await h.send(execute(t))).error,/Target changed/);
  assert.equal(h.calls.length,0);
});
test("conversation change rejects persistent approval",async()=>{
  const h=harness();
  const {value:t}=await h.send({type:"target"});
  assert.match((await h.send(execute(t),{...h.sender,url:"https://chatgpt.com/c/other"})).error,/Target changed/);
  assert.equal(h.calls.length,0);
});
test("changed persistent mode and oversized code are rejected",async()=>{
  const h=harness();
  const {value:t}=await h.send({type:"target"});
  h.state.sessionMode=false;
  assert.match((await h.send(execute(t))).error,/Target changed/);
  const {value:next}=await h.send({type:"target"});
  assert.match((await h.send(execute(next,"x".repeat(65537)))).error,/oversized/);
  assert.equal(h.calls.length,0);
});

test("async execution sends per-run timeout and polls existing execution",async()=>{
  const id="a".repeat(64); let session;
  const h=harness((url,options)=>{
    if(options.method==="POST" && url.endsWith("/executions")){
      session=JSON.parse(options.body).session_id;
      return {execution_id:id,repl_id:"bash",session_id:session,status:"running",output:""};
    }
    return {execution_id:id,repl_id:"bash",session_id:session,status:"ok",output:"done",exit_code:0};
  });
  Object.assign(h.state.servers[0].repls[0],{async_execution:true,default_timeout_seconds:300,max_timeout_seconds:1800});
  const {value:t}=await h.send({type:"target"});
  const start=await h.send({...execute(t),timeoutSeconds:900});
  assert.equal(start.value.executionId,id);
  assert.equal(start.value.running,true);
  assert.equal(JSON.parse(h.calls[0].options.body).timeout_seconds,900);
  const finish=await h.send({...execute(t),type:"poll",executionId:id});
  assert.equal(finish.value.result.output,"done");
  assert.equal(h.calls[1].options.method,"GET");
  assert.equal(h.calls[1].url,"http://localhost:8080/v1/executions/"+id);
  assert.equal(h.calls.length,2);
  assert.match((await h.send({...execute(t),timeoutSeconds:1801})).error,/timeout/);
});

test("reconnect lists only current persistent session executions",async()=>{
  let session;
  const id="a".repeat(64);
  const h=harness(()=>({executions:[
    {execution_id:id,repl_id:"bash",session_id:session,status:"running",started_at:123},
    {execution_id:"b".repeat(64),repl_id:"bash",session_id:"other",status:"running"},
    {execution_id:"c".repeat(64),repl_id:"python",session_id:session,status:"running"},
    {execution_id:"d".repeat(64),repl_id:"bash",session_id:null,status:"running"}
  ]}));
  Object.assign(h.state.servers[0].repls[0],{async_execution:true});
  const {value:t}=await h.send({type:"target"});
  session=t.sessionId;
  const reply=await h.send({...execute(t),type:"list"});
  assert.equal(reply.value.executions.length,1);
  assert.equal(reply.value.executions[0].executionId,id);
  assert.equal(h.calls.length,1);
  assert.equal(h.calls[0].options.method,"GET");
  assert.equal(h.calls[0].options.body,undefined);
  h.state.sessionMode=false;
  const {value:stateless}=await h.send({type:"target"});
  const empty=await h.send({...execute(stateless),type:"list"});
  assert.equal(empty.value.executions.length,0);
  assert.equal(h.calls.length,1);
});

test("session metadata uses only the selected session and a read-only request",async()=>{
  const h=harness(()=>({status:"idle",pid:42,cwd:"/tmp",repl_id:"bash"}));
  const {value:t}=await h.send({type:"target"});
  const reply=await h.send({...execute(t),type:"metadata"});
  assert.equal(reply.value.cwd,"/tmp");
  assert.equal(reply.value.pid,42);
  assert.equal(h.calls[0].url,"http://localhost:8080/v1/sessions/"+t.sessionId);
  assert.equal(h.calls[0].options.method,"GET");
  assert.equal(h.calls[0].options.body,undefined);
  assert.match((await h.send({...execute(t),type:"metadata",sessionId:"b".repeat(64)})).error,/Target changed/);
  assert.equal(h.calls.length,1);
});
test("target selector returns no credentials and rejects unknown targets",async()=>{
  const h=harness();
  h.state.servers[0].repls.push({id:"python",name:"Python",persistent:true});
  const {value}=await h.send({type:"targets"});
  assert.equal(value.targets.length,2);
  assert.equal(Object.hasOwn(value.targets[0],"token"),false);
  assert.match((await h.send({type:"selectTarget",serverId:"unknown",replId:"bash"})).error,/Unknown target/);
  await h.send({type:"selectTarget",serverId:"s",replId:"python"});
  assert.equal((await h.send({type:"target"})).value.replId,"python");
  assert.equal(h.calls.length,0);
});

test("open terminal preserves session identity without exposing token or executing code",async()=>{
  const h=harness();
  h.state.servers[0].repls[0].async_execution=true;
  const {value:legacy}=await h.send({type:"target"});
  assert.match((await h.send({...execute(legacy),type:"openTerminal"})).error,/does not advertise/);
  h.state.servers[0].repls[0].web_terminal=true;
  const {value:t}=await h.send({type:"target"});
  const reply=await h.send({...execute(t),type:"openTerminal"});
  assert.equal(reply.value.ok,true);
  assert.equal(h.tabs.length,1);
  const url=new URL(h.tabs[0].url);
  assert.equal(url.origin,"http://localhost:8080");
  assert.equal(url.pathname,"/terminal");
  assert.equal(url.search,"");
  const fragment=new URLSearchParams(url.hash.slice(1));
  assert.equal(fragment.get("session"),t.sessionId);
  assert.equal(fragment.get("repl"),"bash");
  assert.equal(fragment.has("token"),false);
  assert.equal(h.calls.length,0);
  assert.match((await h.send({...execute(t),type:"openTerminal",sessionId:"b".repeat(64)})).error,/Target changed/);
  assert.equal(h.tabs.length,1);
});

 test("target list exposes only recognized sudo discovery status",async()=>{
   const h=harness();
   h.state.servers[0].repls[0].sudo_status="available";
   assert.equal((await h.send({type:"targets"})).value.targets[0].sudoStatus,"available");
   h.state.servers[0].repls[0].sudo_status="unexpected";
   assert.equal((await h.send({type:"targets"})).value.targets[0].sudoStatus,undefined);
 });
