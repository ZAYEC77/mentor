const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const {webcrypto} = require("node:crypto");
const source = fs.readFileSync(require.resolve("../extension/background.js"), "utf8");

function harness() {
  let listener;
  const calls = [];
  const state = {
    servers: [{id:"s", name:"Server", url:"http://localhost:8080", token:"test", repls:[{id:"bash",name:"Bash",persistent:true}]}],
    selected:{serverId:"s",replId:"bash"}, sessionSalt:"test-salt", sessionMode:true
  };
  const chrome = {runtime:{id:"mentor",onMessage:{addListener(fn){listener=fn;}}},
    storage:{local:{setAccessLevel:async()=>{},get:async()=>structuredClone(state)}}};
  vm.runInNewContext(source,{chrome,crypto:webcrypto,TextEncoder,TextDecoder,URL,AbortSignal,
    fetch:async (url,options)=>{calls.push({url,options});return new Response(JSON.stringify({status:"ok",output:"hello",exit_code:0}));}});
  const sender={id:"mentor",tab:{id:1},frameId:0,url:"https://chatgpt.com/c/test"};
  const send=(m,s=sender)=>new Promise(resolve=>listener(m,s,resolve));
  return {state,calls,send,sender};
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
