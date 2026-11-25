// ui polish pass: no bracket tail left in replies, the new default persona
"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const C = require("../null_core.js");
const S = require("../null_state.js");

const BATCH = '{"baseVersion":1,"mode":"architect","ops":[{"op":"add_item","kind":"question","item":{"text":"Who pays?"}}]}';
test("a batch tag disappears completely, whatever closing a model writes", () => {
  for (const tail of ["]]", "}]]", "}}]", "}]", "]]]", " ]]\n", "}}]]", "]}]]"]) {
    const text = "here is the plan.\n[[STATE_PATCH_BATCH: " + BATCH + tail + "\nmore after.";
    assert.equal(C.stripTags(text, false).text, "here is the plan.\nmore after.", JSON.stringify(tail));
    assert.equal(S.parseBatch(text).batch.ops.length, 1, "and the card still gets the batch: " + JSON.stringify(tail));
  }
});
test("a tag at the very end leaves no bracket behind either", () => {
  assert.equal(C.stripTags("done.\n[[STATE_PATCH_BATCH: " + BATCH + "}}]", false).text.trim(), "done.");
});
test("the default persona is the project architect, and still never names a vendor", () => {
  assert.match(C.DEFAULT_SYSTEM, /^you are null, a cynical, unbothered, razor-sharp project architect running locally on the user's hardware\. write in all lowercase\./);
  assert.match(C.DEFAULT_SYSTEM, /keep answers direct in 1 to 3 sentences \(while keeping any structured blueprint or task deliverables clean and technically precise\)\./);
  assert.match(C.DEFAULT_SYSTEM, /never name the model under you/);
});
