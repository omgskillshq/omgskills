import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { updatePolicies, updatePolicyDescriptions, updatePolicyLabels } from "../src/app/model";

test("the owner's Set header offers the three ways a Set takes updates, only where the owner can edit it", () => {
  const source = readFileSync(new URL("../src/app/unified/UnifiedApp.tsx", import.meta.url), "utf8");
  assert.match(source, /\{editable && set\.updatePolicy && management\.updatePolicy && <Menu theme=\{theme\} label="Set updates"/);
  assert.match(source, /\{updatePolicies\.map\(value => <MenuItem key=\{value\} disabled=\{disabled\}\s+onSelect=\{\(\) => management\.updatePolicy!\(set, value\)\}>/);
  assert.deepEqual([...updatePolicies], ["review", "auto", "frozen"]);
  for (const policy of updatePolicies) assert.ok(updatePolicyLabels[policy] && updatePolicyDescriptions[policy]);
});
