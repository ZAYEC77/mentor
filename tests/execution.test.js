const test = require("node:test");
const assert = require("node:assert/strict");
const {fence, format} = require("../extension/execution.js");

test("ordinary fences and trailing newline", () => {
  assert.equal(fence("echo hi", "bash"), "\x60\x60\x60bash\necho hi\n\x60\x60\x60");
  assert.equal(fence("hi\n"), "\x60\x60\x60\nhi\n\x60\x60\x60");
});
test("nested fences cannot terminate output", () => {
  const ticks = "\x60".repeat(5);
  assert.equal(fence(ticks + "\nhello"), ticks + "\x60\n" + ticks + "\nhello\n" + ticks + "\x60");
});
test("record reflects edited command and failure", () => {
  const text = format({label:"tmp / Bash",code:"false",modified:true,durationMs:12,language:"bash",result:{status:"error",exitCode:1,output:"oops",sessionLost:true}});
  assert.ok(text.includes("Command edited before execution"));
  assert.ok(text.includes("Exit code: 1"));
  assert.ok(text.includes(fence("false","bash")));
  assert.ok(text.includes(fence("oops","text")));
  assert.ok(text.includes("Session lost"));
});

test("transport errors do not claim execution", () => {
  const text = format({label:"test",code:"echo hi",durationMs:25,result:{status:"request failed",output:"network error",unconfirmed:true}});
  assert.match(text,/Execution outcome unknown/);
  assert.match(text,/Requested code:/);
  assert.match(text,/Request error:/);
  assert.doesNotMatch(text,/Executed code:/);
});

test("ordinary result stays compact and is never logged", () => {
  const original = console.log;
  let logged = false;
  console.log = () => { logged = true; };
  try {
    const text = format({result:{status:"ok",output:"hello",exitCode:0},code:"echo hello",language:"bash"});
    assert.equal(text, "\n\nExecuted code:\n" + fence("echo hello","bash") + "\n\nOutput:\n" + fence("hello","text") + "\nExit code: 0\n");
    assert.equal(logged,false);
  } finally { console.log = original; }
});
