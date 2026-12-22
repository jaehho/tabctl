// Runs first thing in every frame of a site that a tab is handed over on,
// also in a blank one that a page's script has just made, before that
// script can go on. page.js, if it watches over the page, then listens
// inside the frame too.
"use strict";

if (window !== window.top) {
  try {
    window.top.document.dispatchEvent(new Event("tabctl-frame"));
  } catch {
    // The page around it is another site's.
  }
}
