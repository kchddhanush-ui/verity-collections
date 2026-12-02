import test from "node:test";
import assert from "node:assert/strict";
import { stateOf, zonesOf } from "../src/lib/zonalActions.js";
import { dummyZonalRows } from "../src/lib/zonalDummy.js";

test("cases are grouped by the state in their CNR", () => {
  assert.equal(stateOf("KABC0C0045152026"), "Karnataka");
  assert.equal(stateOf("WBCS023534582026"), "West Bengal");
  const item = (cnr, status) => ({ cnr, hasDetails: true, data: { filing_number: "1/2026", respondents: ["1) A TRADERS"], case_status: status, case_stage: "Summons" } });
  const rows = dummyZonalRows([item("KABC0C0000012026", "Pending"), item("WBCS000000012026", "Pending"), item("WBCS000000022026", "Disposed")], { byState: true });
  assert.deepEqual(zonesOf(rows, []), ["Karnataka", "West Bengal"]);
  assert.equal(rows.filter((row) => row.zone === "West Bengal").length, 2);
});
