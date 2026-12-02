/* Reads only the opened case section. Never copies forms, CAPTCHA, scripts or session URLs. */
(() => {
  const version = "1.1.0"; // Accepted by ingest_case_capture; bump only with a matching migration.
  const searchVersion = "1.0.0";
  const source =
    "https://services.ecourts.gov.in/ecourtindia_v6/?p=casestatus/index";
  const text = (node) => (node?.textContent || "").replace(/\s+/g, " ").trim();
  // Text of a node split at <br> and block boundaries. textContent alone
  // glues "1) A<br>2) B" into "1) A2) B".
  function lines(node) {
    let out = "";
    const walk = (n) => {
      if (n.nodeType === 3) out += n.nodeValue;
      else if (n.nodeName === "BR") out += "\n";
      else if (n.nodeType === 1) {
        const block = /^(DIV|P|LI|TR|UL|OL)$/.test(n.nodeName);
        if (block) out += "\n";
        n.childNodes.forEach(walk);
        if (block) out += "\n";
      }
    };
    walk(node);
    return out.split("\n").map((line) => line.replace(/\s+/g, " ").trim()).filter(Boolean);
  }
  // One entry per numbered party ("1) …", "2) …"), each with its own
  // "Advocate- …" lines, joined back to the single-line form the app expects
  // ("1) NAME Advocate- X"). A line that merely repeats the one above (some
  // court records enter the name twice) is dropped.
  function parties(items) {
    const result = [];
    for (const item of items) {
      let current = null;
      for (const line of lines(item)) {
        if (!current || /^\d+\)\s*/.test(line)) {
          current = [];
          result.push(current);
        }
        if (current[current.length - 1]?.replace(/^\d+\)\s*/, "") !== line.replace(/^\d+\)\s*/, "")) current.push(line);
      }
    }
    return result.map((party) => party.join(" ")).filter(Boolean);
  }
  function visible(node) {
    if (!node?.isConnected) return false;
    for (let el = node; el && el.nodeType === 1; el = el.parentElement) {
      const style = el.ownerDocument.defaultView?.getComputedStyle?.(el);
      if (
        el.hidden ||
        el.getAttribute("aria-hidden") === "true" ||
        style?.display === "none" ||
        style?.visibility === "hidden"
      )
        return false;
    }
    return Boolean(node.getClientRects?.().length);
  }
  function rows(root, selector) {
    return [...root.querySelectorAll(`${selector} tr`)]
      .map((tr) => [...tr.querySelectorAll("td")].map(text))
      .filter((r) => r.length);
  }
  // Why the last opened case page could not be read (for error messages).
  let lastMissing = null;
  function extract(doc, isVisible = visible) {
    lastMissing = null;
    const tables = [...doc.querySelectorAll(".case_details_table")].filter(
      isVisible,
    );
    if (tables.length !== 1) return null;
    const table = tables[0];
    const root = table.parentElement;
    const data = {};
    const fields = {
      "case type": "case_type",
      "filing number": "filing_number",
      "filing date": "filing_date",
      "registration number": "registration_number",
      "registration date": "registration_date",
      "first hearing date": "first_hearing_date",
      "next hearing date": "next_hearing_date",
      "case stage": "case_stage",
      "court number and judge": "court_number_judge",
      "case status": "case_status",
      "decision date": "decision_date",
      "disposal date": "disposal_date",
      "nature of disposal": "nature_of_disposal",
    };
    // Labels are usually <th>, but some courts (e.g. Bengaluru Mayo Hall) put
    // "Case Status" and "Nature of Disposal" in a <td> before the value cell.
    for (const th of root.querySelectorAll(
      ".case_details_table th, .case_status_table th, .case_status_table td",
    )) {
      const label = text(th)
        .toLowerCase()
        .replace(/\s*:\s*$/, "")
        .trim();
      const field = fields[label];
      const td = th.nextElementSibling;
      if (!field || td?.tagName !== "TD") continue;
      let value = text(td);
      // eCourts marks unknown dates "Date Not Updated", sometimes after a date
      // ("12th January 2024 Date Not Updated"). Keep only a real date.
      if (/_date$/.test(field)) value = value.replace(/\(?\s*date\s+not\s+updated\s*\)?/gi, "").trim();
      // "-", "---", "—" and similar mean "not recorded".
      // Mayo Hall writes the status as "Case disposed".
      if (field === "case_status" && /^case\s+disposed$/i.test(value)) value = "Disposed";
      if (value && !/^[\s'"\-—–.]+$/.test(value) && !data[field]) data[field] = value;
    }
    // Some courts put a "View QR Code or Cause Title" link right after the
    // CNR in the same cell, so the text reads "WBCS025015092026View QR…":
    // match the CNR without requiring a word boundary after it.
    const cnrPattern = /(?<![A-Z0-9])[A-Z]{4}[A-Z0-9]{2}\d{10}(?!\d)/;
    const cnrCell = [...table.querySelectorAll("th")].find(
      (th) => /^cnr\s*(?:number|no\.?)$/.test(text(th).toLowerCase().replace(/\s*:\s*$/, "")),
    )?.nextElementSibling;
    const cnr = text(cnrCell).match(cnrPattern)?.[0];
    data.court = text(root.querySelector("#chHeading, h2"));
    for (const [key, selector] of [
      ["petitioners", ".Petitioner_Advocate_table li"],
      ["respondents", ".Respondent_Advocate_table li"],
    ]) {
      const values = parties([...root.querySelectorAll(selector)]);
      if (values.length) data[key] = values;
    }
    for (const [key, selector] of [
      ["acts", ".acts_table"],
      ["processes", "#process"],
      ["history", ".history_table"],
      ["orders", ".order_table, .orders_table"],
    ]) {
      const values = rows(root, selector);
      if (values.length) data[key] = values;
    }
    // Status is explicit in some layouts, otherwise read the case's own business links.
    // Use the latest hearing's business link, not the oldest.
    const statusLink =
      [...root.querySelectorAll('.history_table a[onclick*="viewBusiness"]')]
        .at(-1)
        ?.getAttribute("onclick") || "";
    if (!data.case_status && /['"]Disposed['"]/.test(statusLink))
      data.case_status = "Disposed";
    else if (!data.case_status && /['"]Pending['"]/.test(statusLink))
      data.case_status = "Pending";
    // Newly filed cases in some courts (e.g. Calcutta) show Case Stage "---"
    // and no Case Status row, only "Case is not allocated to court". With no
    // decision or disposal recorded the case is pending, so save it as such.
    if (!data.case_stage && !data.case_status && cnr && data.registration_number &&
        !data.decision_date && !data.disposal_date && !data.nature_of_disposal &&
        root.querySelector(".case_status_table"))
      data.case_status = "Pending";
    // Disposed cases in some courts (e.g. Bengaluru Mayo Hall) show a decision
    // or disposal date but no Case Stage and no Case Status row. A recorded
    // decision/disposal means the case is disposed.
    if (!data.case_stage && !data.case_status && cnr && data.registration_number &&
        (data.decision_date || data.disposal_date || data.nature_of_disposal))
      data.case_status = "Disposed";
    if (!data.court_number_judge) {
      const judge = [...root.querySelectorAll(".case_status_table th, .case_status_table td")]
        .find((cell) => /judge/i.test(text(cell)) && !/^court number and judge$/i.test(text(cell).replace(/\s*:\s*$/, "")));
      const value = text(judge?.nextElementSibling);
      if (value && !/^[\s'"\-—–.]+$/.test(value) && value.length <= 300) data.court_number_judge = value;
    }
    const missing = [
      !cnr && "CNR number",
      !data.registration_number && "registration number",
      !data.court && "court name",
      !data.case_stage && !data.case_status && "case stage or status",
    ].filter(Boolean);
    lastMissing = missing.length ? { cnr: cnr || null, missing } : null;
    if (missing.length) return null;
    return { cnr, data, source_url: source, parser_version: version };
  }
  function extractSearch(doc, isVisible = visible) {
    const tables = [...doc.querySelectorAll("#dispTable")].filter(isVisible);
    if (tables.length !== 1) return null;
    const table = tables[0],
      root = table.parentElement;
    const summary = text(root.querySelector("#courtSummary"));
    const total = summary.match(/Total number of cases\s*:\s*([\d,]+)/i);
    const establishments = summary.match(
      /Total Number of Establishments in Court Complex\s*:\s*([\d,]+)/i,
    );
    if (!total) return null;
    let court = "",
      loaded = 0,
      skipped = 0;
    const entries = [],
      seen = new Set();
    for (const row of table.querySelectorAll("tbody tr")) {
      const heading = row.querySelector('th[id^="td_court_name_"]');
      if (heading) {
        court = text(heading);
        continue;
      }
      const cells = [...row.children].filter((el) => el.tagName === "TD");
      if (cells.length < 3) continue;
      loaded++;
      const cnr = row
        .querySelector('a[onclick*="viewHistory"]')
        ?.getAttribute("onclick")
        ?.match(/['"]([A-Z]{4}[A-Z0-9]{2}\d{10})['"]/)?.[1];
      const reference = text(cells[1]),
        parts = reference.match(/^(.*?)\/(\d+)\/(\d{4})$/);
      if (!cnr || !parts || !court || seen.has(cnr)) {
        skipped++;
        continue;
      }
      seen.add(cnr);
      const partyLines = [...cells[2].childNodes]
        .map((node) => (node.nodeName === "BR" ? "\n" : node.textContent))
        .join("");
      const parties = partyLines.split(/\n\s*(?:vs\.?|versus)\s*\n/i);
      const data = {
        serial_number: text(cells[0]),
        case_reference: reference,
        case_type: parts[1],
        registration_number: `${parts[2]}/${parts[3]}`,
        court,
        parties_text: text(cells[2]),
      };
      if (parties.length === 2) {
        data.petitioners = [parties[0].trim()];
        data.respondents = [parties[1].trim()];
      }
      entries.push({ cnr, data });
    }
    if (!entries.length) return null;
    // Only these selected labels and party-search fields are collected; never copy arbitrary forms/CAPTCHA.
    const selectedText = (id) => {
      const el = doc.getElementById(id);
      return text(
        el?.selectedOptions?.[0] || el?.querySelector("option[selected]"),
      );
    };
    const search_context = {
      state: selectedText("sess_state_code"),
      district: selectedText("sess_dist_code"),
      court_complex: selectedText("court_complex_code"),
      establishment: selectedText("court_est_code"),
    };
    if (root.closest("#partyName") || root.id === "res_party") {
      search_context.search_type = "Party name";
      search_context.party_name =
        doc.getElementById("petres_name")?.value || "";
      search_context.registration_year =
        doc.getElementById("rgyearP")?.value || "";
      search_context.status_filter =
        doc.querySelector('#frmsearch_name input[name="case_status"]:checked')
          ?.value || "";
    }
    const court_totals = [
      ...root.querySelectorAll('a[href*="#td_court_name_"]'),
    ]
      .map((a) => {
        const match = text(a).match(/^(.*):\s*([\d,]+)$/);
        return match
          ? {
              court: match[1].trim(),
              reported_cases: Number(match[2].replaceAll(",", "")),
            }
          : null;
      })
      .filter(Boolean);
    return {
      kind: "search_list",
      source_url: source,
      parser_version: searchVersion,
      search_context,
      reported_cases: Number(total[1].replaceAll(",", "")),
      total_establishments: establishments
        ? Number(establishments[1].replaceAll(",", ""))
        : null,
      court_totals,
      loaded_rows: loaded,
      skipped_rows: skipped,
      entries,
    };
  }
  globalThis.VerityParser = { extract, extractSearch, visible, version, get lastMissing() { return lastMissing; } };
})();
