import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { deflateSync } from "node:zlib";
import { parseHTML } from "linkedom";
import { PGlite } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";

await import("../extension/order-text.js");
const { pdfText, classify, isoDate, pdfArgs, finalOrderLink, fromNature, readFinalOrder, needsOrder } = globalThis.VerityOrderText;

// A small PDF built like eCourts orders: subset font, glyph codes in hex strings,
// a ToUnicode map and Flate-compressed streams.
function orderPdf(lines) {
  const alphabet = [...new Set(lines.join(""))];
  const code = (ch) => (alphabet.indexOf(ch) + 3).toString(16).padStart(4, "0");
  const show = lines.map((line, i) => `${i ? "0 -14 Td " : ""}<${[...line].map(code).join("")}> Tj`).join("\n");
  const content = `BT\n/F1 12 Tf\n72 700 Td\n${show}\nET`;
  const cmap = `/CIDInit /ProcSet findresource begin\nbegincmap\n1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n${alphabet.length} beginbfchar\n${alphabet
    .map((ch) => `<${code(ch)}> <${ch.charCodeAt(0).toString(16).padStart(4, "0")}>`).join("\n")}\nendbfchar\nendcmap`;
  const stream = (n, text) => {
    const z = deflateSync(Buffer.from(text, "latin1"));
    return Buffer.concat([Buffer.from(`${n} 0 obj\n<</Length ${z.length}/Filter/FlateDecode>>\nstream\n`), z, Buffer.from("\nendstream\nendobj\n")]);
  };
  return new Uint8Array(Buffer.concat([
    Buffer.from("%PDF-1.4\n"),
    Buffer.from("1 0 obj\n<</Type/Catalog/Pages 2 0 R>>\nendobj\n"),
    Buffer.from("2 0 obj\n<</Type/Pages/Kids[3 0 R]/Count 1>>\nendobj\n"),
    Buffer.from("3 0 obj\n<</Type/Page/Parent 2 0 R/Resources<</Font<</F1 4 0 R>>>>/Contents 5 0 R>>\nendobj\n"),
    Buffer.from("4 0 obj\n<</Type/Font/Subtype/Type0/BaseFont/AAAAAA+DejaVuSans/Encoding/Identity-H/ToUnicode 6 0 R>>\nendobj\n"),
    stream(5, content),
    stream(6, cmap),
    Buffer.from("trailer\n<</Root 1 0 R>>\n%%EOF\n"),
  ]));
}

const CONVERTED = [
  "Heard counsel for complainant. Perused the documents, affidavit.",
  "ORDER",
  "Office to register as Criminal Case U/S 204 of Cr.P.C in the",
  "concerned register for the offence punishable U/S 138 of NI Act.",
  "Issue summons to accused through court and RPAD.",
];

test("reads text from an order PDF with a subset font", async () => {
  const text = await pdfText(orderPdf(CONVERTED));
  assert.match(text, /Office to register as Criminal Case U\/S 204/);
  assert.match(text, /Issue summons to accused/);
  assert.equal(await pdfText(new TextEncoder().encode("<html>not a pdf</html>")), "");
});

test("classifies how a private complaint ended", () => {
  assert.deepEqual(classify(CONVERTED.join("\n")),
    { outcome: "converted", reason: "converted to C.C.", phrase: "register as Criminal Case" });
  // A line break inside a word does not hide the operative words.
  assert.equal(classify("ORDER\nOffice to regi\nster as Criminal Case")?.outcome, "converted");
  assert.equal(classify("ORDER\nComplainant reports the matter is settled. Complaint closed.")?.reason, "compounded");
  assert.equal(classify("ORDER\nThe complaint is withdrawn as not pressed.")?.reason, "withdrawn");
  assert.equal(classify("ORDER\nComplainant absent. Complaint is dismissed for default.")?.reason, "dismissed");
  // Only the operative part counts: a dismissal mentioned in the reasoning is ignored.
  assert.equal(classify("A prior complaint was dismissed in 2019.\nORDER\nIssue summons to accused.")?.outcome, "converted");
  assert.equal(classify("ORDER\nCall on 12-05-2026."), null);
});

test("finds the final order link and its displayPdf arguments", () => {
  assert.deepEqual(pdfArgs("displayPdf('a1','b/2=','300','path/x.pdf','1')"), ["a1", "b/2=", "300", "path/x.pdf", "1"]);
  assert.equal(pdfArgs("viewHistory(1,'X')"), null);
  assert.equal(isoDate("27th March 2026"), "2026-03-27");
  assert.equal(isoDate("27-03-2026"), "2026-03-27");
  const { document } = parseHTML(`<table class="order_table"><tbody>
    <tr><td>1</td><td>12-02-2026</td><td><a onclick="displayPdf('n','c1','3','early.pdf','')">Orders</a></td></tr>
    <tr><td>2</td><td>27-03-2026</td><td><a onclick="displayPdf('n','c2','3','final.pdf','')">Orders</a></td></tr>
    <tr><td>3</td><td>02-04-2026</td><td><a onclick="displayPdf('n','c3','3','later.pdf','')">Orders</a></td></tr>
  </tbody></table>`);
  assert.equal(pdfArgs(finalOrderLink(document, "27th March 2026").a.getAttribute("onclick"))[3], "final.pdf");
  assert.equal(pdfArgs(finalOrderLink(document, null).a.getAttribute("onclick"))[3], "later.pdf");
});

test("fetches the order the same way the page does and keeps the page token current", async () => {
  const { document } = parseHTML(`<html><body><input id="base_url" value="/ecourtindia_v6"><input id="app_token" value="tok1">
    <table class="order_table"><tr><td>27-03-2026</td><td><a onclick="displayPdf('nv','cv','cc','fn','')">Orders</a></td></tr></table></body></html>`);
  Object.defineProperty(document, "location", { value: { origin: "https://services.ecourts.gov.in" } });
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (url.includes("display_pdf"))
      return new Response(JSON.stringify({ status: 1, order: "reports/abc.pdf", app_token: "tok2" }));
    return new Response(orderPdf(CONVERTED));
  };
  const result = await readFinalOrder(document, { decision_date: "27th March 2026" }, { fetchImpl });
  assert.deepEqual(result, { outcome: "converted", reason: "converted to C.C.", phrase: "register as Criminal Case", order_date: "2026-03-27" });
  assert.equal(calls[0].url, "https://services.ecourts.gov.in/ecourtindia_v6/?p=home/display_pdf");
  assert.match(calls[0].init.body, /normal_v=nv&case_val=cv&court_code=cc&filename=fn&appFlag=&ajax_req=true&app_token=tok1$/);
  assert.equal(calls[1].url, "https://services.ecourts.gov.in/ecourtindia_v6/reports/abc.pdf");
  assert.equal(document.getElementById("app_token").value, "tok2");
  assert.ok(!JSON.stringify(result).includes("tok"));

  // An error reply still hands back the next token and does not invent an outcome.
  const failing = async () => new Response("Session expired#####tok3");
  await assert.rejects(readFinalOrder(document, {}, { fetchImpl: failing }), /did not return the order \(Session expired\)/);
  assert.equal(document.getElementById("app_token").value, "tok3");

  // A PDF on another site is refused.
  const offsite = async () => new Response(JSON.stringify({ status: 1, order: "https://example.com/x.pdf" }));
  await assert.rejects(readFinalOrder(document, {}, { fetchImpl: offsite }), /unexpected site/);

  const { document: empty } = parseHTML("<html><body><p>No orders</p></body></html>");
  await assert.rejects(readFinalOrder(empty, {}, { fetchImpl }), /no final order uploaded/);
});

test("uses the outcome eCourts states in Nature of Disposal without fetching the order", async () => {
  const data = { decision_date: "27th March 2026", nature_of_disposal: "Uncontested--REGISTERED AS CC" };
  const noFetch = () => { throw new Error("fetched"); };
  assert.deepEqual(await readFinalOrder(parseHTML("<p></p>").document, data, { fetchImpl: noFetch }), {
    outcome: "converted", reason: "converted to C.C.", phrase: "Nature of disposal: Uncontested--REGISTERED AS CC", order_date: "2026-03-27" });
  assert.equal(fromNature({ nature_of_disposal: "Uncontested--WITHDRAWN" })?.reason, "withdrawn");
  assert.equal(fromNature({ nature_of_disposal: "Contested--DISMISSED" })?.outcome, "closed");
  assert.equal(fromNature({ nature_of_disposal: "Uncontested--OTHERS" }), null);
});

// Mayo Hall labels Case Status and Nature of Disposal with <td>, not <th>.
test("reads td-labelled status rows on the Mayo Hall case page", async () => {
  await import("../extension/parser.js");
  const { document } = parseHTML(`<div><h2 id="chHeading">ADDL. CHIEF METROPOLITAN MAGISTRATES, MAYO HALL, BENGALURU</h2>
    <table class="table case_details_table"><tbody>
      <tr><th>Case Type</th><td colspan="3">P.C.R. - PRIVATE COMPLAINTS</td></tr>
      <tr><th>Registration Number</th><td>52452/2026</td><th>Registration Date</th><td>21-02-2026</td></tr>
      <tr><th><b>CNR Number</b></th><td colspan="2"><span>KABC0C0082472026</span></td></tr></tbody></table>
    <table class="table case_status_table"><tbody>
      <tr><th scope="row">First Hearing Date</th><td>27th March 2026</td></tr>
      <tr><th scope="row">Decision Date</th><td><strong>27th March 2026</strong></td></tr>
      <tr><td id="cs3"><strong>Case Status </strong></td><td headers="cs3"><strong>Case disposed</strong></td></tr>
      <tr><td id="cs4"><strong>Nature of Disposal</strong></td><td headers="cs4"><strong>Uncontested--REGISTERED AS CC</strong></td></tr>
      <tr><th scope="row">Court Number and Judge</th><td><strong> 1346-XXXIV ADDL CJM</strong></td></tr></tbody></table></div>`);
  const { data } = globalThis.VerityParser.extract(document, () => true);
  assert.equal(data.case_status, "Disposed");
  assert.equal(data.nature_of_disposal, "Uncontested--REGISTERED AS CC");
  assert.equal(fromNature(data)?.outcome, "converted");
});

test("only disposed private complaints without an outcome need their order read", () => {
  assert.equal(needsOrder({ case_status: "Disposed", case_type: "P.C.R. - PRIVATE COMPLAINTS" }), true);
  assert.equal(needsOrder({ case_status: "Disposed", case_type: "P.C.R. - PRIVATE COMPLAINTS", disposal_outcome: "converted" }), false);
  assert.equal(needsOrder({ case_status: "Pending", case_type: "P.C.R. - PRIVATE COMPLAINTS" }), false);
  assert.equal(needsOrder({ case_status: "Disposed", case_type: "C.C. - CRIMINAL CASES" }), false);
});

test("server stores order outcomes and re-queues disposed complaints without one", async () => {
  const db = new PGlite({ extensions: { pgcrypto } });
  try {
    const user = "00000000-0000-4000-8000-000000000001";
    await db.exec(`create role anon; create role authenticated; create schema auth;
      create table auth.users(id uuid primary key);
      create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
      insert into auth.users values('${user}');
      select set_config('request.jwt.claim.sub','${user}',false);`);
    for (const name of ["202610280001_case_capture_audit", "202610290002_search_result_capture", "202610290003_decision_date_capture",
      "202610300004_case_fetch_modes", "202612010009_alphanumeric_cnr_establishment", "202612020010_pcr_order_outcome", "202612020010_pcr_order_outcome"])
      await db.exec(await readFile(new URL(`../supabase/migrations/${name}.sql`, import.meta.url), "utf8"));
    const q = async (sql, args = []) => (await db.query(sql, args)).rows;
    const rpc = async (name, args) => (await q(`select public.${name}(${args.map((_, i) => `$${i + 1}`).join(",")}) as result`, args))[0].result;
    const ws = await rpc("create_workspace", ["Alpha"]);
    const conn = await rpc("create_capture_connection", [ws, "Chrome"]);
    let offset = -60000;
    const send = (cnr, data) => rpc("ingest_case_capture", [conn.token, {
      id: crypto.randomUUID(), captured_at: new Date(Date.now() + (offset += 1000)).toISOString(), cnr,
      parser_version: "1.1.0", source_url: "https://services.ecourts.gov.in/ecourtindia_v6/?p=casestatus/index",
      data: { registration_number: "52452/2026", court: "XXXIV ADDL CJM", case_type: "P.C.R. - PRIVATE COMPLAINTS", ...data },
    }]);
    const pcr = "KABC0C0082472026", cc = "KABC0C0146042026";
    await send(pcr, { case_status: "Disposed", decision_date: "27th March 2026" });
    await send(cc, { case_status: "Pending", case_stage: "SUMMONS", case_type: "C.C. - CRIMINAL CASES", registration_number: "59849/2026" });
    const coverage = async () => Object.fromEntries((await rpc("get_case_capture_coverage", [conn.token, [pcr, cc]])).map((r) => [r.cnr, r.has_details]));
    assert.deepEqual(await coverage(), { [pcr]: false, [cc]: true });

    await send(pcr, { case_status: "Disposed", disposal_outcome: "converted", disposal_reason: "converted to C.C.",
      disposal_order_date: "2026-03-27", disposal_order_phrase: "register as Criminal Case" });
    assert.deepEqual(await coverage(), { [pcr]: true, [cc]: true });
    // A later capture without the outcome (e.g. the case opened by hand) keeps it.
    await send(pcr, { case_status: "Disposed" });
    const [saved] = await q("select data from court_cases where cnr=$1", [pcr]);
    assert.equal(saved.data.disposal_outcome, "converted");
    assert.equal(saved.data.disposal_order_date, "2026-03-27");

    await assert.rejects(send(pcr, { case_status: "Disposed", disposal_outcome: "recovered" }), /Invalid order outcome/);
    await assert.rejects(send(pcr, { case_status: "Disposed", disposal_outcome: "closed", disposal_order_date: "27-03-2026" }), /Invalid order outcome/);

    // Restored to pending: the old outcome no longer applies.
    await send(pcr, { case_status: "Pending", case_stage: "SWORN STATEMENT" });
    const [restored] = await q("select data from court_cases where cnr=$1", [pcr]);
    assert.equal(restored.data.disposal_outcome, undefined);
  } finally {
    await db.close();
  }
});
