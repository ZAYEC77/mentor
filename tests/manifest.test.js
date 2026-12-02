const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const root = path.join(__dirname,"../extension");
const manifest = JSON.parse(fs.readFileSync(path.join(root,"manifest.json"),"utf8"));
test("manifest references existing files in correct load order",()=>{
  assert.equal(manifest.manifest_version,3);
  const scripts=manifest.content_scripts.flatMap(s=>s.js||[]);
  assert.ok(scripts.includes("execution.js"));
  assert.ok(scripts.indexOf("execution.js")<scripts.indexOf("content.js"));
  assert.ok(scripts.includes("content.js"));
  for(const file of [manifest.background.service_worker,manifest.action.default_popup,...scripts,...manifest.content_scripts.flatMap(s=>s.css||[])])
    assert.ok(fs.statSync(path.join(root,file)).isFile(),file);
});
