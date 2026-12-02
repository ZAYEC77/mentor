const test=require("node:test");const assert=require("node:assert/strict");const fs=require("node:fs");const vm=require("node:vm");
test("monitor distinguishes confirmed and unknown execution outcomes",()=>{
 const ctx={}; vm.createContext(ctx);vm.runInContext(fs.readFileSync(require("node:path").join(__dirname,"../extension/sidebar.js"),"utf8"),ctx);
 const result=vm.runInContext(`(()=>{const target={label:"server / Bash",serverId:"s",replId:"bash",sessionId:"abc",token:"secret"};const a=MentorSidebar.begin({target,code:"pwd",page:"https://chatgpt.com/c/a"});const b=MentorSidebar.begin({target,code:"ls",page:"https://chatgpt.com/c/b"});MentorSidebar.finish(a,{status:"ok",output:"/tmp"},12);MentorSidebar.finish(b,{status:"request failed",unconfirmed:true},20);return JSON.stringify([a,b]);})()`,ctx);
 const [a,b]=JSON.parse(result);assert.equal(a.status,"ok");assert.equal(a.output,"/tmp");assert.equal(b.status,"Outcome unknown");assert.equal(a.target.token,undefined);assert.notEqual(a.page,b.page);
});
