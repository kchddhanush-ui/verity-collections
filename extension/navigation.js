/* Targeted navigation only: use an existing View control for one requested CNR. */
(() => {
  const valid = (cnr) =>
    typeof cnr === "string" && /^[A-Z]{4}[A-Z0-9]{2}\d{10}$/.test(cnr);
  function findLink(doc, cnr) {
    return [
      ...doc.querySelectorAll('#dispTable a[onclick*="viewHistory"]'),
    ].find(
      (a) =>
        a.getAttribute("onclick")?.match(/['"]([A-Z]{4}[A-Z0-9]{2}\d{10})['"]/)?.[1] ===
        cnr,
    );
  }
  function probe(doc, cnr, isVisible = VerityParser.visible) {
    if (!valid(cnr)) return { available: false };
    const current = VerityParser.extract(doc, isVisible);
    return {
      available: Boolean(findLink(doc, cnr) || current?.cnr === cnr),
      hasLink: Boolean(findLink(doc, cnr)),
      isCurrent: current?.cnr === cnr,
    };
  }
  async function load(
    doc,
    cnr,
    {
      force = false,
      isVisible = VerityParser.visible,
      timeoutMs = 25000,
      settleMs = 350,
    } = {},
  ) {
    if (!valid(cnr)) throw new Error("Invalid CNR");
    const current = VerityParser.extract(doc, isVisible),
      link = findLink(doc, cnr);
    if (current?.cnr === cnr && !force) return current;
    if (!link)
      throw new Error(
        "Action needed on eCourts: repeat the search containing this case, then retry from Lawcovery.",
      );
    const before = [...doc.querySelectorAll(".case_details_table")].find(
        isVisible,
      ),
      beforeText = before?.textContent;
    return await new Promise((resolve, reject) => {
      let settle, deadline;
      const observer = new MutationObserver(check);
      function finish(error, capture) {
        clearTimeout(settle);
        clearTimeout(deadline);
        observer.disconnect();
        error ? reject(error) : resolve(capture);
      }
      // eCourts ends the search session with an "Oops! Session timeout" box.
      // Every later case would fail too, so stop at once with a message the
      // queue treats as a session problem (it pauses instead of skipping cases).
      function sessionEnded() {
        return [...doc.querySelectorAll(".modal, .alert, .alert-danger, #msg-danger, #validateError, .errormsg")]
          .some((el) => { try { return isVisible(el) && /session\s*time\s*-?\s*out|session\s*(?:has\s*)?expired|invalid\s*request/i.test(el.textContent || ""); } catch { return false; } });
      }
      function check() {
        clearTimeout(settle);
        if (sessionEnded()) {
          finish(new Error("eCourts session timed out. Run the search again on eCourts (new CAPTCHA), then choose Fetch missing details to continue."));
          return;
        }
        const capture = VerityParser.extract(doc, isVisible),
          table = [...doc.querySelectorAll(".case_details_table")].find(
            isVisible,
          );
        const fresh =
          !force ||
          !before?.isConnected ||
          table !== before ||
          table?.textContent !== beforeText;
        if (capture?.cnr === cnr && fresh)
          settle = setTimeout(() => {
            const latest = VerityParser.extract(doc, isVisible);
            if (latest?.cnr === cnr) finish(null, latest);
          }, settleMs);
      }
      observer.observe(doc.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["style", "class", "hidden", "aria-hidden"],
      });
      // Chrome slows background tabs sharply (timers and page animations run
      // about once a second, or once a minute after a few minutes hidden), so a
      // case that loads in 2 s on screen can take far longer in the background.
      // While the tab is hidden and eCourts shows no error, keep waiting
      // (up to about 3 minutes) instead of failing and stopping the queue.
      let extensions = 0;
      const shownError = () => [...doc.querySelectorAll("#msg-danger, .alert-danger, .modal.show, .modal.in, #validateError, .errormsg")]
        .some((el) => { try { return isVisible(el) && (el.textContent || "").trim(); } catch { return false; } });
      function onDeadline() {
        if (doc.visibilityState === "hidden" && extensions < 6 && !shownError()) {
          extensions++;
          deadline = setTimeout(onDeadline, timeoutMs);
          return;
        }
        expire();
      }
      const expire = () => {
        // Report what eCourts is showing (session expired, invalid request…).
        const shown = [...doc.querySelectorAll("#msg-danger, .alert-danger, .modal.show, .modal.in, #validateError, .errormsg")]
          .filter((el) => { try { return isVisible(el); } catch { return false; } })
          .map((el) => (el.textContent || "").replace(/\s+/g, " ").trim())
          .filter(Boolean)[0];
        // The case page opened but a required field could not be read.
        VerityParser.extract(doc, isVisible);
        const gap = VerityParser.lastMissing;
        const unreadable = gap && (!gap.cnr || gap.cnr === cnr);
        finish(new Error(shown
          ? `eCourts said: "${shown.slice(0, 160)}"`
          : unreadable
            ? `eCourts opened this case, but Lawcovery could not read its ${gap.missing.join(", ")} from the page.`
            : doc.visibilityState === "hidden"
            ? "eCourts did not load this case while its tab was in the background. Keep the eCourts tab as the open tab in its own window, then resume."
            : "eCourts did not finish loading this case in time. Retry, or open the eCourts tab to see whether it shows a message."));
      };
      deadline = setTimeout(onDeadline, timeoutMs);
      try {
        // viewHistory handles the AJAX load. Do not also follow the tokenised href,
        // which can reload the document and disconnect the extension response.
        link.addEventListener("click", (event) => event.preventDefault(), {
          once: true,
          capture: true,
        });
        link.click();
        check();
      } catch {
        finish(
          new Error("Unable to open the case. Reopen it on eCourts and retry."),
        );
      }
    });
  }
  globalThis.VerityNavigation = { probe, load };
})();
