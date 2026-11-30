import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { updatePolicies, updatePolicyDescriptions, updatePolicyLabels } from "../src/app/model";

test("the Set's options menu offers the three ways a Set takes updates, Automatic first, only where the owner can edit it", () => {
  const source = readFileSync(new URL("../src/app/unified/UnifiedApp.tsx", import.meta.url), "utf8");
  // Tucked into the "..." menu, not the header.
  assert.doesNotMatch(source, /<Menu theme=\{theme\} label="Set updates"/);
  assert.match(source, /label="Set options"[\s\S]*\{editable && set\.updatePolicy && management\.updatePolicy && <DropdownMenu\.Sub>[\s\S]*Set history<\/MenuItem>/);
  assert.match(source, /\{updatePolicies\.map\(value => <MenuItem key=\{value\} disabled=\{disabled\}\s+onSelect=\{\(\) => management\.updatePolicy!\(set, value\)\}>/);
  assert.deepEqual([...updatePolicies], ["auto", "review", "frozen"]);
  assert.equal(updatePolicyLabels.auto, "Automatic");
  assert.match(updatePolicyDescriptions.auto, /^Recommended\./);
  for (const policy of updatePolicies) assert.ok(updatePolicyLabels[policy] && updatePolicyDescriptions[policy]);
});
