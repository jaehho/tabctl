// The panel that the toolbar button opens while a question waits for the
// user (handover.js, `question`). All text goes in as text: names in it
// come from the page.
"use strict";

const tabId = Number(new URLSearchParams(location.search).get("tab"));
const tell = (message) => browser.runtime.sendMessage({ tabId, ...message });
const part = (id) => document.getElementById(id);

async function show() {
  const question = await tell({ what: "question" });
  if (!question) {
    part("lead").textContent = "Nothing waits for you in this tab.";
    part("allow").hidden = part("refuse").hidden = true;
  } else {
    part("text").textContent = question.text;
    part("why").textContent = question.why ?? "";
    part("allow").addEventListener("click", async () => {
      // Firefox's prompt may close this panel, so the background is told
      // first and goes on once the permission is there. The request has to
      // start before anything is awaited, or Firefox refuses it.
      const told = tell({ what: "allow", id: question.id });
      const granted =
        !question.access ||
        (await browser.permissions.request(question.access));
      await told;
      if (!granted) {
        await tell({ what: "refuse", id: question.id });
      }
      window.close();
    });
    part("refuse").addEventListener("click", async () => {
      await tell({ what: "refuse", id: question.id });
      window.close();
    });
  }
  part("take-back").addEventListener("click", async () => {
    await tell({ what: "take-back" });
    window.close();
  });
}

show();
