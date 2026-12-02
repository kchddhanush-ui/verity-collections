/* Reads the text of an eCourts order PDF and says how a private complaint ended.
   Only the order's wording is used; nothing from the PDF is stored except the outcome
   and the short phrase that decided it. */
(() => {
  const latin1 = (bytes) => {
    let s = "";
    for (let i = 0; i < bytes.length; i += 0x8000)
      s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return s;
  };
  const toBytes = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0) & 0xff);

  async function inflate(bytes) {
    // zlib (FlateDecode). Some writers leave trailing bytes after the data, which
    // makes the stream reader throw at the end; keep whatever was decoded.
    const chunks = [];
    const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate")).getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
      }
    } catch {
      if (!chunks.length) return null;
    }
    const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
    let at = 0;
    for (const c of chunks) { out.set(c, at); at += c.length; }
    return out;
  }

  // Every "N G obj … endobj" with its dictionary and (decoded) stream text.
  async function objects(pdf) {
    const map = new Map();
    const re = /(\d+)\s+(\d+)\s+obj\b([\s\S]*?)endobj/g;
    let m;
    while ((m = re.exec(pdf))) {
      const body = m[3];
      const s = body.search(/stream\r?\n/);
      let dict = body, stream = null;
      if (s >= 0) {
        dict = body.slice(0, s);
        const start = s + body.slice(s).match(/stream\r?\n/)[0].length;
        const end = body.lastIndexOf("endstream");
        let raw = body.slice(start, end < 0 ? undefined : end).replace(/\r?\n$/, "");
        if (/\/FlateDecode/.test(dict)) {
          const out = await inflate(toBytes(raw));
          raw = out ? latin1(out) : "";
        } else if (/\/Filter/.test(dict)) raw = ""; // images and other encodings are skipped
        stream = raw;
      }
      map.set(Number(m[1]), { dict, stream });
    }
    return map;
  }

  const hexToCodes = (hex, width) => {
    const clean = hex.replace(/\s+/g, "");
    const codes = [];
    for (let i = 0; i < clean.length; i += width * 2) codes.push(parseInt(clean.slice(i, i + width * 2).padEnd(width * 2, "0"), 16));
    return codes;
  };
  const utf16 = (hex) => {
    const clean = hex.replace(/\s+/g, "");
    const units = [];
    for (let i = 0; i < clean.length; i += 4) units.push(parseInt(clean.slice(i, i + 4), 16));
    return String.fromCharCode(...units);
  };

  // ToUnicode CMap: glyph code -> text.
  function cmap(text) {
    const map = new Map();
    let width = 1;
    const range = text.match(/begincodespacerange\s*<([0-9a-fA-F]+)>/);
    if (range) width = range[1].length / 2;
    for (const block of text.matchAll(/beginbfchar([\s\S]*?)endbfchar/g))
      for (const [, src, dst] of block[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]*)>/g))
        map.set(parseInt(src, 16), utf16(dst));
    for (const block of text.matchAll(/beginbfrange([\s\S]*?)endbfrange/g))
      for (const [, lo, hi, rest] of block[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*(<[0-9a-fA-F]*>|\[[^\]]*\])/g)) {
        const a = parseInt(lo, 16), b = parseInt(hi, 16);
        if (rest.startsWith("[")) {
          const list = [...rest.matchAll(/<([0-9a-fA-F]*)>/g)].map((x) => utf16(x[1]));
          for (let c = a; c <= b && c - a < list.length; c++) map.set(c, list[c - a]);
        } else {
          const base = rest.slice(1, -1);
          const last = parseInt(base.slice(-4), 16);
          for (let c = a; c <= b && c - a < 65536; c++)
            map.set(c, utf16(base.slice(0, -4) + (last + c - a).toString(16).padStart(4, "0")));
        }
      }
    return { map, width };
  }

  const literal = (s) =>
    s.replace(/\\([nrtbf()\\]|[0-7]{1,3})/g, (_, e) =>
      /[0-7]/.test(e) ? String.fromCharCode(parseInt(e, 8)) : { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f" }[e] ?? e);

  async function pdfText(input) {
    const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
    const pdf = latin1(bytes);
    if (!pdf.startsWith("%PDF")) return "";
    const objs = await objects(pdf);
    const ref = (s) => (s ? objs.get(Number(s)) : null);
    // Font resource name -> its ToUnicode map, collected from every page's resources.
    const fonts = new Map();
    const fontObject = (n) => {
      const font = ref(n);
      const tu = font?.dict.match(/\/ToUnicode\s+(\d+)\s+\d+\s+R/);
      return tu && ref(tu[1])?.stream ? cmap(ref(tu[1]).stream) : null;
    };
    for (const { dict } of objs.values()) {
      const inline = dict.match(/\/Font\s*<<([\s\S]*?)>>/);
      let entries = inline?.[1];
      const indirect = !inline && dict.match(/\/Font\s+(\d+)\s+\d+\s+R/);
      if (indirect) entries = ref(indirect[1])?.dict;
      if (!entries) continue;
      for (const [, name, n] of entries.matchAll(/\/([\w.+-]+)\s+(\d+)\s+\d+\s+R/g))
        if (!fonts.has(name)) fonts.set(name, fontObject(n));
    }
    // Page content streams in page order.
    const contents = [];
    for (const { dict } of objs.values()) {
      if (!/\/Type\s*\/Page\b/.test(dict)) continue;
      const c = dict.match(/\/Contents\s*(\[[^\]]*\]|\d+\s+\d+\s+R)/);
      if (!c) continue;
      for (const [, n] of c[1].matchAll(/(\d+)\s+\d+\s+R/g)) contents.push(ref(n)?.stream || "");
    }
    let out = "";
    for (const content of contents) {
      let font = null;
      const ops = /\/([\w.+-]+)\s+[\d.]+\s+Tf|<([0-9a-fA-F\s]*)>|\(((?:\\.|[^\\)])*)\)|(-?[\d.]+)\s+(-?[\d.]+)\s+T[dD](?=\s|$)|\b(T\*|Tm|ET|')(?=\s|$)|(-?\d+\.?\d*)\s*(?=[(<])/g;
      let m;
      while ((m = ops.exec(content))) {
        if (m[1]) font = fonts.get(m[1]) || null;
        else if (m[2] !== undefined) {
          if (!font) continue;
          out += hexToCodes(m[2], font.width).map((c) => font.map.get(c) ?? "").join("");
        } else if (m[3] !== undefined) {
          const raw = literal(m[3]);
          out += font ? [...raw].map((ch) => font.map.get(ch.charCodeAt(0)) ?? ch).join("") : raw;
        } else if (m[5] !== undefined) {
          // Moving down starts a new line; a move along the same line continues the word.
          out += Math.abs(Number(m[5])) > 0.01 ? "\n" : Number(m[4]) > 20 ? " " : "";
        } else if (m[6]) out += m[6] === "ET" ? "" : m[6] === "Tm" ? " " : "\n";
        else if (m[7] && Number(m[7]) < -200) out += " "; // wide kerning gap inside TJ = word break
      }
      out += "\n";
    }
    return out.replace(/[ \t]+/g, " ").replace(/ *\n */g, "\n").replace(/\n{2,}/g, "\n").trim();
  }

  // How a private complaint (P.C.R.) ended, from its final order.
  // "converted": the court took cognizance and told the office to register a C.C.
  // "closed": dismissed, withdrawn, settled/compounded or otherwise ended.
  // null: the wording did not match either; leave it for a person to read.
  const rules = [
    ["closed", "compounded", /\bcompound(?:ed|ing)\b|\bcompromise[ds]?\b|\bsettled\b|\bsettlement\b|\bamicabl/i],
    ["closed", "withdrawn", /\bwithdra(?:wn|w|wal)\b|\bnot\s+pressed\b/i],
    ["closed", "dismissed", /\bdismiss(?:ed|al)\b|\brejected\b|\bacquitt(?:ed|al)\b|\bdischarged\b/i],
    ["converted", "converted to C.C.", /register(?:ed)?\s+(?:it\s+)?as\s+(?:a\s+)?(?:criminal\s+case|C\.?\s*C\.?)|register\s+(?:the\s+)?(?:case|complaint)\s+(?:in|as)|issue\s+(?:summons|process|NBW|warrant)|cognizance\s+(?:is\s+)?taken|take[sn]?\s+cognizance|U\/S\s*204/i],
  ];
  function classify(text) {
    const source = String(text || "");
    // PDFs often break a line inside a word ("a / nd"), so try line breaks both as
    // spaces and as nothing.
    for (const flat of [source.replace(/\s+/g, " "), source.replace(/[ \t]*\n[ \t]*/g, "").replace(/\s+/g, " ")]) {
      // Judge only the operative part when the order has one ("ORDER" heading).
      const at = flat.search(/\bORDER\b(?!\s+sheet)/);
      const operative = at >= 0 ? flat.slice(at) : flat;
      for (const [outcome, reason, re] of rules) {
        const hit = operative.match(re);
        if (hit) return { outcome, reason, phrase: hit[0].replace(/\s+/g, " ").slice(0, 120) };
      }
    }
    return null;
  }

  // ---- Reading the final order from the open eCourts case page ----

  // "27-03-2026", "27/03/2026" or "27th March 2026" -> "2026-03-27".
  const months = ["jan","feb","mar","apr","may","jun","jul","aug","sep","oct","nov","dec"];
  function isoDate(value) {
    const s = String(value || "");
    let m = s.match(/\b(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})\b/);
    if (m) return `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
    m = s.match(/\b(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]{3})[a-z]*\.?,?\s+(\d{4})\b/);
    const month = m && months.indexOf(m[2].toLowerCase());
    return m && month >= 0 ? `${m[3]}-${String(month + 1).padStart(2, "0")}-${m[1].padStart(2, "0")}` : null;
  }

  // Arguments of displayPdf(…) exactly as written in the link.
  function pdfArgs(onclick) {
    const call = String(onclick || "").match(/displayPdf\s*\(([\s\S]*)\)/);
    if (!call) return null;
    const args = [...call[1].matchAll(/'((?:\\.|[^'\\])*)'|"((?:\\.|[^"\\])*)"|([^,\s]+)/g)]
      .map((m) => m[1] ?? m[2] ?? m[3]);
    return args.length >= 4 ? args : null;
  }

  // The order that disposed the case: the one dated on the decision date, else the latest.
  function finalOrderLink(doc, decisionDate) {
    const links = [...doc.querySelectorAll(".order_table a, .orders_table a, a[onclick*='displayPdf']")]
      .filter((a) => pdfArgs(a.getAttribute("onclick")));
    if (!links.length) return null;
    // Read cell by cell: a row's text runs its cells together ("1" + "27-03-2026").
    const rowDate = (a) => {
      const cells = [...(a.closest("tr")?.querySelectorAll("td, th") || [])].map((c) => c.textContent);
      for (const text of [...cells, a.textContent]) { const d = isoDate(text); if (d) return d; }
      return null;
    };
    const dated = links.map((a, i) => ({ a, i, date: rowDate(a) }));
    const wanted = isoDate(decisionDate);
    const exact = wanted && dated.filter((d) => d.date === wanted).at(-1);
    if (exact) return exact;
    return dated.sort((x, y) => (x.date || "").localeCompare(y.date || "") || x.i - y.i).at(-1);
  }

  // eCourts rotates #app_token on every request; keep the page's copy current so the
  // user's own next click still works. The token is never stored or sent anywhere else.
  function keepToken(doc, token) {
    const field = doc.getElementById("app_token");
    if (field && token) field.value = token;
  }

  // Many courts already state the outcome in "Nature of Disposal"
  // (e.g. "Uncontested--REGISTERED AS CC"); that needs no PDF.
  function fromNature(data) {
    const nature = String(data?.nature_of_disposal || "");
    const hit = /register(?:ed)?\s+as\s+(?:a\s+)?(?:C\.?\s*C\b|criminal\s+case)/i.test(nature)
      ? ["converted", "converted to C.C."]
      : rules.find(([outcome, , re]) => outcome === "closed" && re.test(nature))?.slice(0, 2);
    if (!hit) return null;
    const order_date = isoDate(data?.decision_date || data?.disposal_date);
    return { outcome: hit[0], reason: hit[1], phrase: `Nature of disposal: ${nature}`.slice(0, 120), ...(order_date ? { order_date } : {}) };
  }

  async function readFinalOrder(doc, data, { fetchImpl = globalThis.fetch, timeoutMs = 30000 } = {}) {
    const stated = fromNature(data);
    if (stated) return stated;
    const found = finalOrderLink(doc, data?.decision_date || data?.disposal_date);
    // The court often uploads the final order days after disposal: say so, but do not
    // record an outcome, so the case is checked again on a later fetch.
    if (!found) throw Object.assign(new Error("no final order uploaded on eCourts yet"), { retryLater: true });
    const [normal_v, case_val, court_code, filename, appFlag = ""] = pdfArgs(found.a.getAttribute("onclick"));
    const base = doc.getElementById("base_url")?.value || "/ecourtindia_v6";
    const origin = doc.location?.origin || "https://services.ecourts.gov.in";
    // Same request the page's own displayPdf() sends (values unencoded, as eCourts does).
    const body = `&normal_v=${normal_v}&case_val=${case_val}&court_code=${court_code}&filename=${filename}&appFlag=${appFlag}` +
      `&ajax_req=true&app_token=${doc.getElementById("app_token")?.value || ""}`;
    const reply = await fetchImpl(`${origin}${base}/?p=home/display_pdf`, {
      method: "POST", credentials: "include", body,
      headers: { "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
        "X-Requested-With": "XMLHttpRequest", delimeter: "hjc3784r", J273rftg: "hjc3784r" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const raw = await reply.text();
    let json = null;
    try { json = JSON.parse(raw); } catch { /* error replies are "message#####token" */ }
    keepToken(doc, json?.app_token || raw.split("#####")[1]?.trim());
    if (!json?.status || typeof json.order !== "string")
      throw new Error(`eCourts did not return the order (${(json?.errormsg || raw.split("#####")[0] || reply.status).toString().replace(/<[^>]*>/g, "").trim().slice(0, 80)})`);
    const pdfUrl = new URL(json.order, `${origin}${base}/`);
    if (pdfUrl.origin !== origin) throw new Error("Order PDF is on an unexpected site");
    const pdf = await fetchImpl(pdfUrl.href, { credentials: "include", signal: AbortSignal.timeout(timeoutMs) });
    const bytes = new Uint8Array(await pdf.arrayBuffer());
    if (bytes.length > 8_000_000) return { outcome: "unavailable", reason: "order PDF too large", order_date: found.date };
    const text = await pdfText(bytes);
    if (text.replace(/\s/g, "").length < 40)
      return { outcome: "unavailable", reason: "order has no readable text (scanned)", order_date: found.date };
    const verdict = classify(text);
    return verdict
      ? { ...verdict, order_date: found.date }
      : { outcome: "unclear", reason: "order wording not recognised", order_date: found.date };
  }

  // Disposed private complaints are the ones whose final order says how they ended.
  const needsOrder = (data) =>
    data?.case_status === "Disposed" && /^\s*P\.?\s*C\.?\s*R\b/i.test(data?.case_type || "") && !data?.disposal_outcome;

  globalThis.VerityOrderText = { pdfText, classify, isoDate, pdfArgs, finalOrderLink, fromNature, readFinalOrder, needsOrder };
})();
