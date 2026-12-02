(() => {
  const searchSession = crypto.randomUUID();
  let timer,
    previous = "",
    running = false,
    rerun = false,
    targeted = false;
  function notify(message) {
    let node = document.getElementById("verity-sync-notice");
    if (!node) {
      node = document.createElement("div");
      node.id = "verity-sync-notice";
      node.setAttribute("role", "status");
      document.body.append(node);
    }
    node.textContent = `Lawcovery · ${message}`;
  }
  async function scan() {
    if (targeted || globalThis.VerityPartySearch?.submitting || document.visibilityState !== "visible") return;
    if (running) {
      rerun = true;
      return;
    }
    let capture =
      VerityParser.extract(document) || VerityParser.extractSearch(document);
    if (!capture) {
      previous = "";
      return;
    }
    // A disposed private complaint opened by hand: read its final order once.
    if (capture.cnr && !orderTried.has(capture.cnr) && globalThis.VerityOrderText?.needsOrder(capture.data)) {
      orderTried.add(capture.cnr);
      running = true;
      try {
        capture = await withOrder(capture);
      } finally {
        running = false;
      }
    }
    try {
      await save(capture);
    } catch {
      // The save helper has already shown the connection error.
    }
  }
  const orderTried = new Set();
  let orderNote = "";
  // Adds how a disposed P.C.R. ended, from its final order. Never throws: a case
  // whose order could not be fetched is saved without it and retried later.
  async function withOrder(capture) {
    try {
      const order = await VerityOrderText.readFinalOrder(document, capture.data);
      return {
        ...capture,
        data: {
          ...capture.data,
          disposal_outcome: order.outcome,
          disposal_reason: order.reason,
          ...(order.order_date ? { disposal_order_date: order.order_date } : {}),
          ...(order.phrase ? { disposal_order_phrase: order.phrase } : {}),
        },
      };
    } catch (error) {
      orderNote = `final order not read: ${error.message}`;
      console.warn("Lawcovery: final order not read", capture.cnr, error);
      return capture;
    }
  }
  async function save(capture, force = false, captureSession = searchSession) {
    const signature = JSON.stringify(capture);
    if (!force && signature === previous) return;
    running = true;
    try {
      const result = await chrome.runtime.sendMessage({
        type: "CAPTURE",
        searchSession: captureSession,
        capture: {
          ...capture,
          id: crypto.randomUUID(),
          captured_at: new Date().toISOString(),
        },
      });
      if (result?.accepted) previous = signature;
      if (result?.message) notify(orderNote ? `${result.message} · ${orderNote}` : result.message);
      orderNote = "";
      return result;
    } catch (error) {
      notify("Extension reloaded — refresh this tab to reconnect.");
      throw error;
    } finally {
      running = false;
      if (rerun) {
        rerun = false;
        schedule();
      }
    }
  }
  globalThis.VerityCapture = { save };
  function schedule(records) {
    if (
      records?.length &&
      records.every(
        (r) =>
          r.target.id === "verity-sync-notice" ||
          r.target.parentElement?.id === "verity-sync-notice",
      )
    )
      return;
    clearTimeout(timer);
    timer = setTimeout(scan, 900);
  }
  new MutationObserver(schedule).observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["class", "style", "hidden", "aria-hidden"],
  });
  document.addEventListener("visibilitychange", schedule);
  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (sender.id !== chrome.runtime.id) return;
    if (message.type === "PROBE_CASE") {
      respond(VerityNavigation.probe(document, message.cnr));
      return;
    }
    if (message.type === "LOAD_CASE") {
      if (targeted) {
        respond({ error: "Another case is loading in this court tab." });
        return;
      }
      targeted = true;
      (async () => {
        try {
          let capture = await VerityNavigation.load(document, message.cnr, {
            force: Boolean(message.force),
          });
          // A disposed private complaint: read its final order to learn whether it was
          // converted to a C.C. or actually closed.
          if (globalThis.VerityOrderText?.needsOrder(capture.data)) {
            orderTried.add(capture.cnr);
            capture = await withOrder(capture);
          }
          previous = JSON.stringify(capture);
          respond({
            capture: {
              ...capture,
              id: crypto.randomUUID(),
              captured_at: new Date().toISOString(),
            },
          });
        } catch (e) {
          respond({ error: e.message });
        } finally {
          targeted = false;
        }
      })();
      return true;
    }
  });
  chrome.runtime.onMessage.addListener((message) => {
    if (message.type === "CONNECTION_CHANGED") {
      previous = "";
      schedule();
    }
  });
  async function tickBatch() {
    try {
      const result = await chrome.runtime.sendMessage({ type: "BATCH_TICK" });
      if (result?.batch) notify(`${result.batch.saved}/${result.batch.total} saved · ${result.batch.message}`);
    } catch { return; } // Reloading the extension requires refreshing this tab.
    setTimeout(tickBatch, 5000);
  }
  // The worker now paces the queue itself; this only refreshes the on-page notice
  // and nudges the queue when the tab is visible.
  setTimeout(tickBatch, 5000);
  schedule();
})();
