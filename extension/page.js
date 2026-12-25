// Runs in a page that an agent works in, in the extension's own world: it
// shares the page's elements, not its scripts. agents.js injects it
// before each call; the first copy in a document stays, with its
// references. Its functions return {error} rather than throw, so a call
// that fails otherwise means the page is gone.
"use strict";

globalThis.tabctlPage ??= (() => {
  // WeakRefs by reference, so that what a page removes is freed.
  const elements = new Map();
  const removed = new FinalizationRegistry((ref) => elements.delete(ref));
  const references = new WeakMap();
  // Fields that have been password fields, so one stays secret after a
  // "show password" button turns it into a text field.
  const passwords = new WeakSet();
  let nextRef = 1;

  function refOf(element) {
    let ref = references.get(element);
    if (!ref) {
      ref = `e${nextRef++}`;
      references.set(element, ref);
      elements.set(ref, new WeakRef(element));
      removed.register(element, ref);
    }
    return ref;
  }

  function resolve(ref) {
    const element = elements.get(ref)?.deref();
    return element?.isConnected ? element : null;
  }

  // --- What an element is ---

  const TAG_ROLES = {
    article: "article",
    aside: "complementary",
    button: "button",
    details: "group",
    dialog: "dialog",
    footer: "contentinfo",
    h1: "heading",
    h2: "heading",
    h3: "heading",
    h4: "heading",
    h5: "heading",
    h6: "heading",
    header: "banner",
    iframe: "iframe",
    img: "img",
    li: "listitem",
    main: "main",
    nav: "navigation",
    option: "option",
    summary: "button",
    textarea: "textbox",
    tr: "row",
  };
  const INPUT_ROLES = {
    button: "button",
    checkbox: "checkbox",
    color: "textbox",
    file: "file chooser",
    image: "button",
    radio: "radio",
    range: "slider",
    reset: "button",
    search: "searchbox",
    submit: "button",
  };
  const CONTROLS = new Set([
    "button",
    "checkbox",
    "combobox",
    "file chooser",
    "link",
    "listbox",
    "menuitem",
    "menuitemcheckbox",
    "menuitemradio",
    "option",
    "radio",
    "searchbox",
    "slider",
    "spinbutton",
    "switch",
    "tab",
    "textbox",
    "treeitem",
  ]);
  const NAMED_BY_CONTENT = new Set([
    "button",
    "checkbox",
    "heading",
    "link",
    "menuitem",
    "menuitemcheckbox",
    "menuitemradio",
    "option",
    "radio",
    "switch",
    "tab",
    "treeitem",
  ]);
  const NO_ROLE = new Set(["", "none", "presentation", "generic", "cell"]);
  const SKIPPED = new Set([
    "script",
    "style",
    "noscript",
    "template",
    "head",
    "link",
    "meta",
  ]);
  const NAME_LIMIT = 200;
  const SAID_LIMIT = 80;
  const AROUND_DEPTH = 40;
  const AROUND_ENOUGH = 60;
  const AROUND_LIMIT = 200;
  const VALUE_LIMIT = 2000;
  const OPTIONS_LIMIT = 50;

  // Element names and roles come from the page, and "constructor" is one.
  const lookUp = (table, key) =>
    Object.hasOwn(table, key) ? table[key] : undefined;

  function roleOf(element) {
    const [given] = (element.getAttribute("role") ?? "").trim().split(/\s+/);
    if (/^[a-z]{1,20}$/i.test(given)) {
      return NO_ROLE.has(given) ? "" : given.toLowerCase();
    }
    const tag = element.localName;
    if (tag === "input") {
      return lookUp(INPUT_ROLES, element.type) ?? "textbox";
    }
    if (tag === "select") {
      return element.multiple ? "listbox" : "combobox";
    }
    // The browser's own word for a link, whatever it is written in: in
    // MathML any element can be one.
    if (element.matches(":any-link")) {
      return "link";
    }
    if (isEditingHost(element)) {
      return "textbox";
    }
    return lookUp(TAG_ROLES, tag) ?? "";
  }

  // Where a link leads. In an SVG `href` is an object and may be written
  // xlink:href.
  function addressOf(link) {
    const given =
      link.getAttribute("href") ??
      link.getAttributeNS("http://www.w3.org/1999/xlink", "href") ??
      "";
    return URL.parse(given, link.baseURI)?.href ?? given;
  }

  // Whether what is opened in this target stays in the tab.
  function staysInTab(element, target) {
    const base = element.ownerDocument.querySelector("base[target]");
    const name = target || base?.target || "_self";
    return (
      ["_self", "_top", "_parent"].includes(name.toLowerCase()) ||
      [...document.querySelectorAll("iframe, frame")].some(
        (frame) => frame.name === name,
      )
    );
  }

  function isEditingHost(element) {
    return (
      element.isContentEditable === true &&
      !element.parentElement?.isContentEditable
    );
  }

  // Whether this is a part of the page that is typed in as a password.
  function isInSecret(node) {
    let host = node.isContentEditable ? node : null;
    while (host && !isEditingHost(host)) {
      host = host.parentElement;
    }
    return host !== null && isSecret(host);
  }

  // Without the half of a character that a cut may leave.
  const cut = (text, limit) =>
    text.length > limit
      ? `${text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "")}…`
      : text;
  // For words of the page that are quoted in tabctl's own: without what
  // would end the quote or turn the rest around.
  const plain = (text) => text.replace(/[\p{Cc}\p{Cf}]/gu, "").replace(/"/g, "'");
  const squash = (text) => (text ?? "").replace(/\s+/g, " ").trim();

  // What is shown in place of an element's children: a component's own
  // content, and in its slots what the page puts there.
  function shownIn(element) {
    const root = element.openOrClosedShadowRoot;
    if (root) {
      return [...root.childNodes];
    }
    const given = element.localName === "slot" ? element.assignedNodes() : [];
    return given.length > 0 ? given : [...element.childNodes];
  }

  // The slot that element is shown in, also in a closed component, whose
  // slots assignedSlot keeps to itself.
  function slotOf(element) {
    const root = element.parentElement?.openOrClosedShadowRoot;
    return root
      ? [...root.querySelectorAll("slot")].find((slot) =>
          slot.assignedNodes().includes(element),
        )
      : null;
  }

  // The element that element is shown in, through components and slots.
  function outwards(element) {
    return (
      slotOf(element) ??
      element.parentElement ??
      element.getRootNode().host ??
      null
    );
  }

  // What an element says: {text} as it is shown, {apart} with a space
  // between all its parts ("3Send" may be a count and a word), and the
  // labels of the parts that have one. Long texts are left off early. With
  // `own`, without the controls in it, which speak for themselves; what
  // merely takes clicks inside a control is a part of it.
  function wordsIn(element, { own = false } = {}) {
    const parts = [];
    const labels = [];
    let length = 0;
    const apartFrom = (node) =>
      isControl(node) || (!isControl(element) && isClickable(node));
    const add = (text) => {
      parts.push(text);
      length += text.trim().length;
    };

    function visit(node, seen) {
      if (length > NAME_LIMIT) {
        return;
      }
      if (node.nodeType === Node.TEXT_NODE) {
        if (seen) {
          add(node.data);
        }
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE || SKIPPED.has(node.localName)) {
        return;
      }
      const inside = node !== element;
      if (inside && isEditingHost(node) && isSecret(node)) {
        return;
      }
      const style = getComputedStyle(node);
      if (!node.checkVisibility() && style.display !== "contents") {
        return;
      }
      if ((own && apartFrom(node)) || (inside && node.localName === "textarea")) {
        return;
      }
      const picture = ["img", "svg"].includes(node.localName);
      const title = picture && node.querySelector(":scope > title");
      const label = squash(
        node.getAttribute("aria-label") ||
          node.getAttribute("alt") ||
          node.getAttribute("title") ||
          (title ? title.textContent : ""),
      );
      const hidden = node.getAttribute("aria-hidden") === "true";
      if (label && picture && !hidden) {
        add(` ${label} `);
      } else if (label) {
        labels.push(label);
      }
      const apart = !/^(inline|contents)$/.test(style.display);
      if (apart || node.localName === "br") {
        add(" ");
      }
      for (const child of shownIn(node)) {
        visit(child, style.visibility === "visible");
      }
      if (apart) {
        add(" ");
      }
    }

    for (const child of isInSecret(element) ? [] : shownIn(element)) {
      visit(child, true);
    }
    return {
      text: squash(parts.join("")),
      apart: squash(parts.join(" ")),
      labels,
    };
  }

  function contentName(element) {
    const { text, labels } = wordsIn(element);
    return text || labels[0] || "";
  }

  const TYPED_IN = "[contenteditable]:not([contenteditable=false])";

  // The names that the page gives an element, apart from what is in it; with
  // `seen`, without the type that stands in for a button's missing name.
  function givenNames(element, { seen = false } = {}) {
    const root = element.getRootNode();
    const labelledBy = (element.getAttribute("aria-labelledby") ?? "")
      .split(/\s+/)
      .map((id) => id && root.getElementById?.(id))
      // What is typed there is no name, and may be a secret.
      .filter((e) => e && !e.isContentEditable && !e.querySelector(TYPED_IN))
      .map((e) => squash(e.textContent))
      .filter(Boolean)
      .join(" ");
    const isButton = element.localName === "input" && isPressed(element);
    return [
      labelledBy,
      squash(element.getAttribute("aria-label")),
      squash(
        [...(element.labels ?? [])]
          .filter((l) => !l.querySelector(TYPED_IN))
          .map((l) => l.innerText)
          .join(" "),
      ),
      isButton
        ? squash(element.value) || element.alt || (seen ? "" : element.type)
        : "",
      squash(element.getAttribute("alt")),
    ].filter(Boolean);
  }

  // The name a person would know the element by. It follows the order of
  // the accessible name standard (accname), without its rarer cases.
  function nameOf(element, role = roleOf(element)) {
    const name =
      givenNames(element)[0] ||
      (NAMED_BY_CONTENT.has(role) && contentName(element)) ||
      squash(element.getAttribute("title")) ||
      squash(element.getAttribute("placeholder")) ||
      squash(element.getAttribute("aria-placeholder")) ||
      "";
    return cut(name, NAME_LIMIT);
  }

  const BUTTONS =
    "button, [role=button], [role=menuitem], input[type=submit], " +
    "input[type=button]";

  // Whether a part of the page says more than what its buttons say. A bare
  // number may be a count.
  function saysMore(node, element) {
    let { text } = wordsIn(node);
    for (const button of [element, ...node.querySelectorAll(BUTTONS)]) {
      text = text.replace(contentName(button), "");
    }
    return /\p{L}/u.test(text);
  }

  // The heading that a part of the page stands under, "" when it has none
  // or holds it itself.
  function headingOver(part) {
    const HEADINGS = "h1, h2, h3, h4, h5, h6, [role=heading], legend, caption";
    let node = part;
    for (let i = 0; node && i < AROUND_DEPTH; i++) {
      const over = [...node.querySelectorAll(HEADINGS)].filter(
        (h) =>
          part.compareDocumentPosition(h) & Node.DOCUMENT_POSITION_PRECEDING &&
          h.checkVisibility(),
      );
      if (over.length > 0) {
        return contentName(over.at(-1));
      }
      node = outwards(node);
    }
    return "";
  }

  // The text around an element, by which a person tells one "Delete" from
  // the next: its row's, or else that of the nearest part that says enough,
  // and the heading over it.
  function around(element) {
    const ROW =
      "li, tr, article, [role=row], [role=listitem], [role=article], " +
      "[role=option], [role=treeitem]";
    let part = null;
    let node = outwards(element);
    for (let i = 0; node && node !== document.body && i < AROUND_DEPTH; i++) {
      const { text } = wordsIn(node);
      // A list of buttons has rows too, which say nothing but the buttons.
      if (saysMore(node, element)) {
        part = node;
        if (node.matches(ROW) || text.length >= AROUND_ENOUGH) {
          const all = node.closest("tr, [role=row], article");
          part = text.length < AROUND_ENOUGH && all ? all : node;
          break;
        }
      }
      node = outwards(node);
    }
    const words = part
      ? [headingOver(part), ...givenNames(part), wordsIn(part).text]
      : [headingOver(element)];
    const text = words.filter(Boolean).join(" ");
    return text ? `, in "${cut(plain(text), AROUND_LIMIT)}"` : "";
  }

  const isFileChooser = (element) =>
    element.localName === "input" && element.type === "file";

  // Whether a field's value is its label, not something typed in.
  function isPressed({ type }) {
    return ["button", "submit", "reset", "image"].includes(type);
  }

  const SECRET_AUTOCOMPLETE = /(^|\s)(one-time-code|(current|new)-password)/i;
  // Matched against a field's names, as separate words.
  const SECRET_NAME = new RegExp(
    "passw|passcode|passphrase|senha|contrase|mot de passe|kennwort|" +
      "비밀번호|암호|\\botp|otp\\b|pin ?code|" +
      "\\b(pwd|pin|2 ?fa|mfa|" +
      "(security|verification|authentication|auth|login) ?code|" +
      "one ?time ?(code|password|pin))\\b",
    "i",
  );
  const CARD_AUTOCOMPLETE = /(^|\s)cc-/i;
  const CARD_NAME =
    /cvv|cvc|card ?(number|num\b|no\b|nr\b)|\b(csc|cc ?(number|num|no|nr))\b/i;
  const inWords = (name) =>
    name
      .replace(/([a-z])([A-Z])|([A-Z])(?=[A-Z][a-z])/g, "$1$3 $2")
      .replace(/(\p{L})(?=\p{N})|(\p{N})(?=\p{L})/gu, "$1$2 ")
      .replace(/[^\p{L}\p{N}]+/gu, " ");

  const isField = (element) =>
    ["input", "select", "textarea"].includes(element.localName) ||
    isEditingHost(element);

  // Whether what a field is for matches, by its markup and its names.
  function isMeantFor(element, autocomplete, names) {
    return (
      autocomplete.test(element.getAttribute("autocomplete") ?? "") ||
      (isField(element) &&
        !isPressed(element) &&
        namesOf(element).some((name) => names.test(name)))
    );
  }

  // Whether a field holds a password or a code, which must not leave the page.
  function isSecret(element) {
    const isDotted = () =>
      !["", "none"].includes(getComputedStyle(element).webkitTextSecurity);
    if (element.type === "password" || (isField(element) && isDotted())) {
      passwords.add(element);
    }
    return (
      passwords.has(element) ||
      isMeantFor(element, SECRET_AUTOCOMPLETE, SECRET_NAME)
    );
  }

  // Whether what is typed in a field stays out of the record.
  function isPrivate(element) {
    return (
      isSecret(element) || isMeantFor(element, CARD_AUTOCOMPLETE, CARD_NAME)
    );
  }

  function describe(element) {
    if (element === element.ownerDocument.body && !element.isContentEditable) {
      // Its content is the page's text, which stays out of the record.
      return "the page";
    }
    const role = roleOf(element);
    const isRow = ["row", "listitem", "article"].includes(role);
    const name =
      nameOf(element) || (role && !isRow ? "" : contentName(element));
    // Said outside the quotes, where a page's own words do not belong.
    const tag = /^[a-z0-9]{1,20}$/.test(element.localName)
      ? element.localName
      : "element";
    const kind = role || tag;
    // Shorter than in the page's text, since this is said outside it.
    return name
      ? `${kind} "${cut(plain(name), SAID_LIMIT)}"`
      : `${kind} with no name`;
  }

  function isControl(element) {
    return (
      CONTROLS.has(roleOf(element)) ||
      ["button", "summary"].includes(element.localName)
    );
  }

  // Whether something that is no control by its role takes clicks.
  function isClickable(element) {
    const hasPointer = (e) => e && getComputedStyle(e).cursor === "pointer";
    return (
      element.hasAttribute("onclick") ||
      (element.hasAttribute("tabindex") && element.tabIndex >= 0) ||
      Boolean(hasPointer(element) && !hasPointer(outwards(element)))
    );
  }

  function isDisabled(element) {
    return (
      element.matches(":disabled") ||
      element.closest('[aria-disabled="true"]') !== null
    );
  }

  // --- The page as text ---

  const FLAGS = ["expanded", "selected", "pressed", "invalid"];

  function statesOf(element, role) {
    const states = [];
    const checked = element.checked ?? element.getAttribute("aria-checked");
    if (["checkbox", "radio", "switch"].includes(role)) {
      states.push(String(checked) === "true" ? "checked" : "unchecked");
    }
    for (const flag of FLAGS) {
      const value = element.getAttribute(`aria-${flag}`);
      if (value === "true" || (value === "false" && flag === "expanded")) {
        states.push(value === "true" ? flag : "collapsed");
      }
    }
    if (!["false", null].includes(element.getAttribute("aria-current"))) {
      states.push("current");
    }
    if (isDisabled(element)) {
      states.push("disabled");
    }
    if (element.required) {
      states.push("required");
    }
    if (element.readOnly) {
      states.push("read-only");
    }
    if (element.localName === "input" && lookUp(FORMS, element.type)) {
      states.push(`takes ${FORMS[element.type]}`);
    }
    if (isFileChooser(element)) {
      const many = element.multiple ? "takes files" : "takes a file";
      states.push(element.webkitdirectory ? "takes a folder" : many);
    }
    return states;
  }

  const UNSEEN = "not visible on the page";

  // Whether an element hides the text in it from the user, by one of the
  // ways that can be told for sure; the text's colour is not among them,
  // since what lies behind it may be a picture.
  function hidesText(element, style) {
    const { width, height } = element.getBoundingClientRect();
    const isClipped =
      width <= 1 && height <= 1 && style.overflow !== "visible" && width + height > 0;
    const isTransparent =
      /^rgba\(.*, 0\)$/.test(style.color) &&
      !/^rgba\(.*, [^0]/.test(style.webkitTextFillColor);
    // Text that shows a gradient is transparent itself.
    const isCutOut = (e) => e && getComputedStyle(e).backgroundClip === "text";
    return (
      style.opacity === "0" ||
      isClipped ||
      parseFloat(style.fontSize) < 2 ||
      (isTransparent && !isCutOut(element) && !isCutOut(outwards(element)))
    );
  }

  // Whether an element lies where scrolling does not reach.
  function isOutside(element) {
    const { right, bottom, width } = element.getBoundingClientRect();
    const view = element.ownerDocument.defaultView;
    return (
      width > 0 && (right + view.scrollX <= 0 || bottom + view.scrollY <= 0)
    );
  }

  // Lines {depth, role, name, ref, value, url, states}, in page order.
  // With `controls`, only what an agent can act on, without indentation.
  function outline({ controls }) {
    const lines = [];
    let text = "";

    function flush(depth) {
      const all = squash(text);
      const isEdge = (at) => all[at] === " " || all[at] === "|";
      let from = 0;
      let to = all.length;
      // A pattern takes seconds for a long row of bars.
      while (from < to && isEdge(from)) {
        from++;
      }
      while (to > from && isEdge(to - 1)) {
        to--;
      }
      const line = all.slice(from, to);
      text = "";
      if (line && !controls) {
        lines.push({ depth, role: "text", name: line });
      }
    }

    // Pages mostly hide their file choosers behind a button of their own.
    function addHiddenChoosers(node, depth) {
      const inside = [node, ...placesIn(node)].flatMap((place) => [
        ...(place.document ?? place).querySelectorAll("input[type=file]"),
      ]);
      for (const each of isFileChooser(node) ? [node] : inside) {
        flush(depth);
        const role = roleOf(each);
        const states = [...statesOf(each, role), UNSEEN];
        const line = { depth, role, name: nameOf(each, role), states };
        line.ref = refOf(each);
        addDetails(line, each, role);
        lines.push(line);
      }
    }

    // `named` is set inside an element that is named by its content, whose
    // text has been said already, and `unseen` in one that hides its own.
    function visitChildren(element, depth, named, unseen) {
      for (const child of shownIn(element)) {
        visit(child, depth, named, unseen);
      }
    }

    function visitFrame(element, depth) {
      const inner = documentIn(element);
      const src = element.src ? URL.parse(element.src)?.origin : null;
      if (inner?.body) {
        lines.push({ depth, role: "iframe", name: nameOf(element) });
        visitChildren(inner.body, depth + 1, false, false);
        flush(depth + 1);
      } else if (!controls) {
        const states = [`from ${src ?? "another site"}, not read`];
        lines.push({ depth, role: "iframe", name: nameOf(element), states });
      }
    }

    function visit(node, depth, named, unseen) {
      if (node.nodeType === Node.TEXT_NODE) {
        if (!named) {
          const isMarked = unseen && /\S/.test(node.data);
          text += isMarked ? ` [${UNSEEN}: ${squash(node.data)}] ` : node.data;
        }
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE || SKIPPED.has(node.localName)) {
        return;
      }
      const style = node.ownerDocument.defaultView.getComputedStyle(node);
      // An element with display: contents has no box of its own to be
      // visible, but what is in it has.
      if (
        node.getAttribute("aria-hidden") === "true" ||
        (!node.checkVisibility() && style.display !== "contents")
      ) {
        addHiddenChoosers(node, depth);
        return;
      }
      const block = !/^(inline|contents)/.test(style.display);
      if (style.visibility !== "visible" && isFileChooser(node)) {
        addHiddenChoosers(node, depth);
        return;
      }
      if (style.visibility !== "visible") {
        // An element in a hidden one may be visible; its text is not.
        for (const child of node.children) {
          visit(child, depth, named, unseen);
        }
        return;
      }
      const hides = unseen || hidesText(node, style);
      const isUnseen = hides || isOutside(node);
      const role = roleOf(node);
      if (named && role === "img") {
        return;
      }
      if (role === "iframe") {
        flush(depth);
        visitFrame(node, depth);
        return;
      }
      const clickable =
        (!named || named === WRAPPED) &&
        !CONTROLS.has(role) &&
        isClickable(node);
      if (!role && isEditingHost(node) && isSecret(node)) {
        text += " [secret: its content is not shown] ";
        return;
      }
      if (!role && !clickable) {
        const cell = node.localName === "td" || node.localName === "th";
        if (block && !cell) {
          flush(depth);
        }
        // A label's text is the name of its control, which says it.
        visitChildren(node, depth, named || Boolean(node.control), isUnseen);
        if (cell) {
          text += " | ";
        } else if (block) {
          flush(depth);
        } else if (node.localName === "br") {
          text += " ";
        }
        return;
      }
      flush(depth);
      const line = { depth, role: role || "clickable" };
      line.name = nameOf(node, role);
      const content = line.name || clickable ? contentName(node) : "";
      if (!line.name && content.length <= NAME_LIMIT) {
        line.name = content;
      }
      const control = clickable || CONTROLS.has(role);
      if (control) {
        line.ref = refOf(node);
      }
      line.states = statesOf(node, role);
      // A control is often unseen under a drawing that stands for it.
      if (isUnseen && line.name && node.localName !== "input") {
        line.states.push(UNSEEN);
      }
      addDetails(line, node, role);
      if (!controls || control) {
        lines.push(line);
      }
      if (["textbox", "searchbox", "combobox", "img"].includes(role) && !node.childElementCount) {
        return;
      }
      if (node.localName === "select" || isEditingHost(node)) {
        return;
      }
      const isSaid = content !== "" && line.name.includes(content);
      const said = named || (isSaid && (clickable ? WRAPPED : true));
      visitChildren(node, controls ? depth : depth + 1, said, isUnseen);
      flush(depth + 1);
    }

    if (document.body) {
      visit(document.body, 0, false, false);
      flush(0);
    }
    return lines;
  }

  // Said already by the name of a part that takes clicks, but is no control
  // of its own: what takes clicks inside it is still listed.
  const WRAPPED = "wrapped";

  function innerOfEmbed(embed) {
    const { frames } = embed.ownerDocument.defaultView;
    for (let i = 0; i < frames.length; i++) {
      try {
        if (frames[i].frameElement === embed) {
          return frames[i].document;
        }
      } catch {
        // Another site's.
      }
    }
    return null;
  }

  // The document in a frame, null when it is another site's.
  function documentIn(frame) {
    try {
      // An <embed> gives only its window, and only by its place.
      const inner =
        frame.localName === "embed"
          ? innerOfEmbed(frame)
          : frame.contentDocument;
      const own = [location.origin, "null"].includes(inner?.location.origin);
      return own ? inner : null;
    } catch {
      return null;
    }
  }

  function addDetails(line, element, role) {
    if (role === "heading") {
      line.states.push(
        `level ${element.getAttribute("aria-level") ?? element.localName.slice(1)}`,
      );
    }
    const address = role === "link" ? addressOf(element) : null;
    if (address) {
      const { origin } = location;
      line.url = address.startsWith(`${origin}/`)
        ? address.slice(origin.length)
        : address;
    }
    const holds =
      element.localName === "select" ||
      element.localName === "textarea" ||
      (element.localName === "input" &&
        !["checkbox", "radio"].includes(element.type) &&
        !isPressed(element));
    if ((holds || isEditingHost(element)) && isSecret(element)) {
      line.states.push("secret: its content is not shown");
      return;
    }
    if (element.localName === "select") {
      const options = [...element.options].map((o) => squash(o.label));
      line.value = squash(
        [...element.selectedOptions].map((o) => o.label).join(", "),
      );
      line.options = options.slice(0, OPTIONS_LIMIT);
      line.moreOptions = Math.max(options.length - OPTIONS_LIMIT, 0);
      return;
    }
    if (isFileChooser(element)) {
      const names = [...element.files].map(({ name }) => name).join(", ");
      line.value = cut(names, VALUE_LIMIT);
    } else if (holds) {
      line.value = cut(element.value, VALUE_LIMIT);
    } else if (isEditingHost(element)) {
      line.value = cut(squash(element.innerText), VALUE_LIMIT);
    }
  }

  // {url, whole, lines}: the page as text, and of it what was asked for.
  function read({ controls = false }) {
    const whole = outline({ controls: false });
    const lines = controls ? outline({ controls }) : whole;
    return { url: document.URL, whole, lines };
  }

  // element and everything a click on it reaches, outwards, through the
  // shadow roots and slots that a page's own components are made of.
  function reachedFrom(element) {
    const reached = [];
    for (let node = element; node; ) {
      reached.push(node);
      const { control } = node.localName === "label" ? node : {};
      if (control && !reached.includes(control)) {
        reached.push(...reachedFrom(control));
      }
      node = outwards(node);
    }
    return reached;
  }

  // What a click that lands on the first of `reached` presses: the
  // innermost thing there that takes clicks.
  function pressedIn(reached) {
    return reached.find((e) => isControl(e) || isClickable(e));
  }

  function isSubmitter(element) {
    return (
      ["button", "input"].includes(element.localName) &&
      ["submit", "image"].includes(element.type) &&
      element.form !== null
    );
  }

  function defaultButton(form) {
    return (
      [...form.getRootNode().querySelectorAll("button, input")].find(
        (e) => isSubmitter(e) && e.form === form,
      ) ?? null
    );
  }

  function isTypedIn(element) {
    return (
      element.localName === "textarea" ||
      element.isContentEditable === true ||
      (element.localName === "input" &&
        !["checkbox", "radio", "range", "color", "file"].includes(
          element.type,
        ) &&
        !isPressed(element))
    );
  }

  // --- Acting ---

  // Every event made here is an ordinary scripted one, which the page can
  // tell from the user's own (isTrusted is false). That is meant: nothing
  // here may pass for the user.

  // Firefox holds a microtask back while the page shows a dialog, so a pause
  // lasts as long as the dialog does, and the action is told as unanswered.
  const pause = async (ms) => {
    await browser.runtime.sendMessage({ pauseMs: ms });
    await new Promise((resolve) => queueMicrotask(resolve));
  };
  const NOTICE_MS = 400;
  const LOOK_MS = 150;

  // Does `action`, then says whether anything on the page changed soon
  // after.
  async function watching(element, action) {
    let changed = false;
    const url = document.URL;
    // An element whose frame has loaded another page cannot be asked.
    const look = () => {
      try {
        return [
          element.checked,
          element.value,
          isTypedIn(element) &&
            element.ownerDocument.activeElement === element,
        ].join();
      } catch {
        return "gone";
      }
    };
    const before = look();
    const observer = new MutationObserver(() => {
      changed = true;
    });
    observer.observe(element.getRootNode(), {
      subtree: true,
      childList: true,
      attributes: true,
      characterData: true,
    });
    if (element.getRootNode() !== document) {
      observer.observe(document, {
        subtree: true,
        childList: true,
        attributes: true,
      });
    }
    if (isLate()) {
      throw new Error("the page was busy for too long");
    }
    browser.runtime.sendMessage({ begins: true });
    action();
    await pause(NOTICE_MS);
    observer.disconnect();
    return changed || document.URL !== url || look() !== before;
  }

  // The windows of the frames in root and the shadow roots of its
  // components, however deep.
  const FRAMES = ["iframe", "frame", "object", "embed"];

  function placesIn(root) {
    const places = [];
    for (const element of [root, ...root.querySelectorAll("*")]) {
      const shadow = element.openOrClosedShadowRoot;
      if (shadow) {
        places.push(shadow, ...placesIn(shadow));
      }
      const inner = FRAMES.includes(element.localName) && documentIn(element);
      if (inner) {
        places.push(inner.defaultView, ...placesIn(inner));
      }
    }
    return places;
  }

  function deepElementAt(view, x, y) {
    let hit = view.document.elementFromPoint(x, y);
    for (;;) {
      const inner = hit?.openOrClosedShadowRoot?.elementFromPoint(x, y);
      if (!inner || inner === hit) {
        return hit;
      }
      hit = inner;
    }
  }

  const contains = (outer, inner) => {
    for (let node = inner; node; node = outwards(node)) {
      if (node === outer) {
        return true;
      }
    }
    return false;
  };

  // The box of an element, or of what is in one that has none itself.
  function boxOf(element) {
    const { display } = getComputedStyle(element);
    if (display === "inline") {
      // The middle of a link that wraps may lie on another link.
      const area = ({ width, height }) => width * height;
      const lines = [...element.getClientRects()];
      if (lines.length > 1) {
        return lines.reduce((a, b) => (area(b) > area(a) ? b : a));
      }
    }
    if (display !== "contents") {
      return element.getBoundingClientRect();
    }
    const range = element.ownerDocument.createRange();
    range.selectNodeContents(element);
    return range.getBoundingClientRect();
  }

  // The element to press for `element` and the point to press it at, or
  // why a person could not press it. At the edge of the page a fixed header
  // or footer may lie over it, and a box may lie under other parts, where
  // its label does the same.
  function pressPoint(element) {
    const near = pressPointAt(element, "nearest", false);
    if (!near.covered) {
      return near;
    }
    const centred = pressPointAt(element, "center", false);
    return centred.covered ? pressPointAt(element, "center", true) : centred;
  }

  // What takes a click for itself, inside a label too.
  const OWN_CLICK = "a[href], button, input, select, textarea";

  function pressPointAt(element, block, byLabel) {
    let target = element;
    const label = element.labels?.[0];
    if (["checkbox", "radio"].includes(element.type) && label) {
      const { width, height } = element.getBoundingClientRect();
      const { opacity, visibility } = getComputedStyle(element);
      const hidden = opacity === "0" || visibility === "hidden";
      if (byLabel || !width || !height || hidden) {
        target = label;
      }
    }
    const view = target.ownerDocument.defaultView;
    target.scrollIntoView({ block, behavior: "instant" });
    const box = boxOf(target);
    if (!box.width || !box.height) {
      return { error: `${describe(element)} is not visible` };
    }
    const x = Math.min(box.left + box.width / 2, view.innerWidth - 1);
    const y = Math.min(box.top + box.height / 2, view.innerHeight - 1);
    const hit = deepElementAt(view, x, y);
    // An unseen checkbox may lie over the label that shows it.
    const isIt = hit === element || (hit && contains(target, hit));
    if (hit && !isIt && !contains(hit, target)) {
      return {
        covered: true,
        error:
          `${describe(element)} is covered by ` +
          `${describe(hit.closest("button, a[href], [role]") ?? hit)}: close or move that first`,
      };
    }
    // Such as a link to the terms: a click on the label itself ticks the box.
    const inner = target === label && isIt && hit.closest(OWN_CLICK);
    const isOther = inner && inner !== element && contains(label, inner);
    return { target: isIt && !isOther ? hit : target, x, y };
  }

  function press({ target, x, y }) {
    const view = target.ownerDocument.defaultView;
    const shared = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view,
      clientX: x,
      clientY: y,
      detail: 1,
    };
    const pointer = { ...shared, pointerType: "mouse", isPrimary: true };
    target.dispatchEvent(new PointerEvent("pointerover", pointer));
    target.dispatchEvent(new MouseEvent("mouseover", shared));
    target.dispatchEvent(
      new PointerEvent("pointerdown", { ...pointer, buttons: 1 }),
    );
    const down = new MouseEvent("mousedown", { ...shared, buttons: 1 });
    if (target.dispatchEvent(down)) {
      focusFrom(target);
    }
    target.dispatchEvent(new PointerEvent("pointerup", pointer));
    target.dispatchEvent(new MouseEvent("mouseup", shared));
    target.dispatchEvent(new MouseEvent("click", shared));
  }

  function focusFrom(target) {
    for (let node = target; node; node = node.parentElement) {
      if (node.tabIndex >= 0 || node.isContentEditable) {
        node.focus({ preventScroll: true });
        return;
      }
    }
  }

  // Where a form goes when this button, or none, submits it.
  function goalOf(form, submitter = null) {
    const { URL: here } = form.ownerDocument;
    const itself = /^https?:/.test(here) ? here : form.baseURI;
    const action =
      submitter?.getAttribute("formaction") ?? form.getAttribute("action");
    return URL.parse(action || itself, form.baseURI)?.href ?? null;
  }

  // Firefox lets no scripted submit open a new tab, so it stays in this one.
  function keepInTab(form, submitter) {
    const target =
      submitter?.getAttribute("formtarget") ?? form.getAttribute("target");
    if (staysInTab(form, target)) {
      return;
    }
    const were = [
      [form, "target"],
      [submitter, "formtarget"],
    ].map(([element, name]) => [element, name, element?.getAttribute(name)]);
    for (const [element, name] of were) {
      element?.setAttribute(name, "_self");
    }
    // The user's own click goes where the page meant it to. The page may send
    // the form some time after the agent's.
    const view = form.ownerDocument.defaultView;
    const putBack = (event) => {
      if (!event.isTrusted) {
        return;
      }
      view.removeEventListener("pointerdown", putBack, true);
      view.removeEventListener("keydown", putBack, true);
      for (const [element, name, value] of were) {
        if (value === null) {
          element.removeAttribute(name);
        } else {
          element?.setAttribute(name, value);
        }
      }
    };
    view.addEventListener("pointerdown", putBack, true);
    view.addEventListener("keydown", putBack, true);
  }

  async function click(element) {
    if (isDisabled(element)) {
      return { error: `${describe(element)} is disabled` };
    }
    const point = pressPoint(element);
    if (point.error) {
      return point;
    }
    const reached = reachedFrom(point.target);
    const chooser = reached.find(isFileChooser);
    if (chooser) {
      return {
        error: `this chooses a file: \`tabctl page upload ${refOf(chooser)} FILE\` does`,
      };
    }
    const link = reached.find((e) => e.matches(":any-link"));
    const address = link ? addressOf(link) : null;
    if (link && !(/^(https?|javascript):/.test(address) && URL.canParse(address))) {
      const to = cut(plain(address), SAID_LIMIT);
      return { error: `the link leads out of the page, to "${to}"` };
    }
    // What is really pressed may be something inside the element.
    const pressed = pressedIn(reached);
    const outcome = clickOutcome(element, reached);
    const nameFor = (e) => nameOf(e) || contentName(e);
    const inner =
      pressed &&
      pressed !== element &&
      contains(element, pressed) &&
      nameFor(pressed) !== nameFor(element);
    const done =
      `clicked ${describe(element)}` +
      (inner ? `, on its ${describe(pressed)}` : "");
    const submitter = reached.find(isSubmitter);
    // Firefox opens no new tab for a scripted click, so agents.js does.
    if (
      link &&
      /^https?:/.test(address) &&
      !staysInTab(link, link.getAttribute("target"))
    ) {
      return { ...outcome, effect: "follow", to: address, opens: address, done };
    }
    if (submitter) {
      const missing = missingIn(submitter);
      if (missing) {
        return missing;
      }
    }
    const asks = outcome.effect === "press" ? null : asksToStay();
    if (asks) {
      return { error: asks };
    }
    if (submitter) {
      keepInTab(submitter.form, submitter);
    }
    const role = roleOf(element);
    const changed = await watching(element, () => press(point));
    const now = ["checkbox", "radio", "switch"].includes(role)
      ? `, now ${statesOf(element, role)[0]}`
      : "";
    return { ...outcome, done: done + now, changed };
  }

  // What a click on what is in `reached` does, as far as the markup tells.
  function clickOutcome(element, reached) {
    const pressed = pressedIn(reached) ?? element;
    const submitter = reached.find(isSubmitter);
    const link = reached.find((e) => e.matches(":any-link"));
    const address = link ? addressOf(link) : null;
    return {
      element: describe(pressed),
      around: around(pressed),
      effect: submitter ? "submit" : leadsAway(link, address) ? "follow" : "press",
      to: submitter ? goalOf(submitter.form, submitter) : address,
    };
  }

  // What a key does in element.
  function keyOutcome(element, key) {
    const form = key === "Enter" && element.localName === "input" && element.form;
    return {
      element: describe(element),
      effect: form ? "submit" : key === "Enter" ? "press" : "key",
      to: form ? goalOf(form, defaultButton(form)) : null,
    };
  }

  // Why the page is not to be left, or null. Where the user has clicked or
  // typed, a page may have Firefox ask whether to leave it, in a dialog that
  // brings its tab forward and takes the next key the user presses. This asks
  // the page as Firefox would.
  function asksToStay() {
    if (!navigator.userActivation?.hasBeenActive) {
      return null;
    }
    // Firefox asks each frame, such as one with an editor in it.
    const frames = placesIn(document).filter((place) => place.document);
    const wouldAsk = [window, ...frames].some((view) => {
      const event = view.document.createEvent("BeforeUnloadEvent");
      event.initEvent("beforeunload", false, true);
      view.dispatchEvent(event);
      return event.defaultPrevented || event.returnValue !== "";
    });
    return wouldAsk
      ? "the user has worked in this page, and it would ask them before it is " +
          "left, since it may hold something unsaved"
      : null;
  }

  const readyToLeave = () => ({
    isUserAtWork: navigator.userActivation?.isActive === true,
    asks: asksToStay(),
  });

  // Whether a link only opens another page, as far as its markup tells.
  function leadsAway(link, address) {
    const withoutHash = (url) => url.split("#")[0];
    return (
      link &&
      /^https?:/.test(address) &&
      withoutHash(address) !== withoutHash(document.URL) &&
      !link.matches("[onclick], [data-method], [role=button]")
    );
  }

  // The browser does not submit a form with such a field.
  function missingIn(submitter) {
    const { form } = submitter;
    const field =
      !form.noValidate &&
      !submitter.formNoValidate &&
      [...form.elements].find((e) => e.willValidate && !e.validity.valid);
    return field
      ? {
          error:
            `${describe(field)} is not filled in as the page wants it: ` +
            `"${cut(plain(squash(field.validationMessage)), SAID_LIMIT)}"`,
        }
      : null;
  }

  // Sets a field's text and tells the page as typing would.
  function setText(element, text) {
    element.focus({ preventScroll: true });
    // Through the extension's view of the element this is Firefox's own
    // setter, not one that the page (React does) has put over it.
    element.value = text;
    element.dispatchEvent(
      new InputEvent("input", {
        bubbles: true,
        composed: true,
        inputType: "insertText",
        data: text,
      }),
    );
    element.dispatchEvent(new Event("change", { bubbles: true }));
    // Older filters listen to this alone.
    element.dispatchEvent(
      new KeyboardEvent("keyup", {
        bubbles: true,
        composed: true,
        key: "Unidentified",
      }),
    );
  }

  // The place in a rich editor where text then goes.
  async function selectText(element, append) {
    element.focus({ preventScroll: true });
    const selection = element.ownerDocument.getSelection();
    const range = element.ownerDocument.createRange();
    range.selectNodeContents(element);
    if (append) {
      range.collapse(false);
    }
    selection.removeAllRanges();
    selection.addRange(range);
    // Editors learn of the selection from an event that comes later.
    await pause(50);
    return range;
  }

  function writeRichText(element, range, text) {
    const typing = {
      bubbles: true,
      cancelable: true,
      composed: true,
      inputType: "insertText",
      data: text,
    };
    if (element.dispatchEvent(new InputEvent("beforeinput", typing))) {
      range.deleteContents();
      const written = element.ownerDocument.createDocumentFragment();
      text.split("\n").forEach((line, i) => {
        written.append(...(i > 0 ? [document.createElement("br")] : []), line);
      });
      range.insertNode(written);
      range.collapse(false);
      element.dispatchEvent(
        new InputEvent("input", { ...typing, cancelable: false }),
      );
    }
  }

  const FORMS = {
    date: "a date as 2027-01-31",
    time: "a time as 09:30",
    "datetime-local": "a date and time as 2027-01-31T09:30",
    month: "a month as 2027-01",
    week: "a week as 2027-W05",
    number: "a number",
  };

  async function type(element, { text, append }) {
    if (!isTypedIn(element)) {
      return { error: `${describe(element)} is not a text field` };
    }
    if (isSecret(element)) {
      return {
        error:
          `${describe(element)} takes a password or code, which ` +
          "agents do not type: `tabctl page login` fills in a saved login",
      };
    }
    if (isDisabled(element) || element.readOnly) {
      return { error: `${describe(element)} cannot be edited` };
    }
    const done = `typed into ${describe(element)}`;
    const rich = element.isContentEditable;
    const wanted = append && !rich ? element.value + text : text;
    const range = rich && (await selectText(element, append));
    await watching(element, () =>
      rich ? writeRichText(element, range, text) : setText(element, wanted),
    );
    const form = FORMS[element.type];
    if (!rich && form && element.value === "" && wanted !== "") {
      return { error: `${describe(element)} takes ${form}` };
    }
    const taken = rich
      ? squash(element.innerText).includes(squash(text))
      : element.value !== "" || wanted === "";
    if (!taken) {
      return {
        error:
          `${describe(element)} did not take the text: some editors ` +
          "ignore scripted typing, and only the user can type there",
      };
    }
    const holds = rich ? element.innerText : element.value;
    const reads =
      rich || holds === wanted ? null : cut(plain(holds), NAME_LIMIT);
    return { effect: "type", done, reads, changed: true };
  }

  async function select(element, { option }) {
    if (element.localName !== "select") {
      return {
        error:
          `${describe(element)} is not a plain list: click it, read the ` +
          "page and click the choice",
      };
    }
    const wanted = squash(option).toLowerCase();
    const choice = [...element.options].find(
      (o) => squash(o.label).toLowerCase() === wanted || o.value === option,
    );
    if (!choice || choice.disabled || isDisabled(element)) {
      return { error: `${describe(element)} has no choice "${cut(plain(option), SAID_LIMIT)}"` };
    }
    const label = `"${cut(plain(squash(choice.label)), SAID_LIMIT)}"`;
    await watching(element, () => {
      element.focus({ preventScroll: true });
      if (element.multiple) {
        choice.selected = true;
      } else {
        element.selectedIndex = choice.index;
      }
      element.dispatchEvent(new Event("input", { bubbles: true }));
      element.dispatchEvent(new Event("change", { bubbles: true }));
    });
    // A page may put another choice back, some once they have acted on it.
    const [now] = element.selectedOptions;
    const isKept = element.multiple || now === choice || now?.label === choice.label;
    const shown = `"${cut(plain(squash(now?.label)), SAID_LIMIT)}"`;
    return {
      effect: "choose",
      done:
        `chose ${label} in ${describe(element)}` +
        (isKept ? "" : `, which now shows ${shown}`),
      changed: true,
    };
  }

  // Gives a file chooser the files that agents.js holds under `upload`.
  async function upload(element, { upload, count }) {
    const chooser = reachedFrom(element).find(isFileChooser);
    if (!chooser) {
      return {
        error:
          `${describe(element)} takes no files: read the page for a file ` +
          "chooser, which some pages only add after a click",
      };
    }
    if (isDisabled(chooser)) {
      return { error: `${describe(chooser)} is disabled` };
    }
    if (chooser.webkitdirectory) {
      return { error: `${describe(chooser)} takes a folder, which tabctl cannot give` };
    }
    if (count > 1 && !chooser.multiple) {
      return { error: `${describe(chooser)} takes one file` };
    }
    const given = await browser.runtime.sendMessage({ takeFiles: { upload, count } });
    if (!given) {
      return { error: "the files did not arrive whole: upload them again" };
    }
    const view = chooser.ownerDocument.defaultView;
    const chosen = new view.DataTransfer();
    for (const { data, name, ...how } of given) {
      // Made by the page's own window, so that the page may read it.
      chosen.items.add(new view.File([data], name, how));
    }
    // If the page is left from here on, agents.js takes the upload for done.
    await browser.runtime.sendMessage({ filesArrived: upload });
    if (!chooser.isConnected) {
      return { error: "the page has just changed: read it again" };
    }
    await watching(chooser, () => {
      chooser.files = chosen.files;
      chooser.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
      chooser.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const names = given.map(({ name }) => cut(plain(name), SAID_LIMIT)).join(", ");
    return {
      effect: "upload",
      done: `gave ${names} to ${describe(chooser)}`,
      changed: true,
    };
  }

  function canScroll(element) {
    return (
      element.scrollHeight > element.clientHeight + 1 &&
      /auto|scroll|overlay/.test(getComputedStyle(element).overflowY)
    );
  }

  // What scrolls around `element`; without one the page, or in a page that
  // does not scroll itself the largest part that does.
  function scrollerFor(element) {
    for (let node = element; node; node = node.parentElement) {
      if (canScroll(node)) {
        return node;
      }
    }
    // There is none in an old-style page whose body does not scroll.
    const page = document.scrollingElement ?? document.documentElement;
    if (element || page.scrollHeight > page.clientHeight + 1) {
      return page;
    }
    const area = (e) => e.clientWidth * e.clientHeight;
    return [...document.querySelectorAll("*")]
      .filter(canScroll)
      .reduce(
        (best, e) => (best === page || area(e) > area(best) ? e : best),
        page,
      );
  }

  async function scroll(element, { to }) {
    const scroller = scrollerFor(element);
    if (to === "here") {
      await watching(element, () =>
        element.scrollIntoView({ block: "center", behavior: "instant" }),
      );
      const done = `scrolled to ${describe(element)}`;
      return { done, changed: true };
    }
    const before = scroller.scrollTop;
    const page = scroller.clientHeight * 0.9;
    const top = {
      up: before - page,
      down: before + page,
      top: 0,
      bottom: scroller.scrollHeight,
    }[to];
    await watching(scroller, () =>
      scroller.scrollTo({ top, behavior: "instant" }),
    );
    const room = scroller.scrollHeight - scroller.clientHeight;
    const share = room > 0 ? Math.round((scroller.scrollTop / room) * 100) : 100;
    return {
      done: `scrolled ${to}, now at ${share}%`,
      changed: scroller.scrollTop !== before,
    };
  }

  const KEYS = {
    Enter: 13,
    Escape: 27,
    ArrowLeft: 37,
    ArrowUp: 38,
    ArrowRight: 39,
    ArrowDown: 40,
  };

  // The element with the focus, inside the page's own components too.
  function focused() {
    let element = document.activeElement ?? document.body;
    for (;;) {
      const inner = element.openOrClosedShadowRoot?.activeElement;
      if (!inner) {
        return element;
      }
      element = inner;
    }
  }

  async function pressKey(element, { key }) {
    if (!Object.hasOwn(KEYS, key)) {
      return { error: `no such key: ${key}` };
    }
    if (key === "Enter") {
      // The page would ignore a scripted Enter elsewhere.
      if (!isTypedIn(element)) {
        return {
          error:
            `${describe(element)} is not a text field: click what you want ` +
            "to press, or name the field",
        };
      }
      const form = element.localName === "input" ? element.form : null;
      if (form) {
        const button = defaultButton(form);
        const asks = asksToStay();
        if (asks) {
          return { error: asks };
        }
        keepInTab(form, button);
      }
    }
    const done = `pressed ${key} in ${describe(element)}`;
    const outcome = keyOutcome(element, key);
    let isPages = false;
    const changed = await watching(element, () => {
      isPages = !pressOn(element, key);
    });
    // Where the page has a use of its own for Enter, tabctl sent no form.
    const its = isPages && outcome.effect === "submit" && { effect: "press", to: null };
    return { ...outcome, ...its, done, changed };
  }

  // Whether the page left the key to Firefox.
  function pressOn(element, key) {
    const init = {
      key,
      code: key,
      keyCode: KEYS[key],
      which: KEYS[key],
      bubbles: true,
      cancelable: true,
      composed: true,
    };
    element.focus?.({ preventScroll: true });
    const goesOn =
      element.dispatchEvent(new KeyboardEvent("keydown", init)) &&
      (key !== "Enter" ||
        element.dispatchEvent(new KeyboardEvent("keypress", init)));
    if (goesOn && key === "Enter" && element.localName === "input") {
      submitFrom(element);
    }
    element.dispatchEvent(new KeyboardEvent("keyup", init));
    return goesOn;
  }

  // What Firefox does for a real Enter in a field.
  function submitFrom({ form }) {
    if (!form) {
      return;
    }
    const button = defaultButton(form);
    if (button) {
      button.click();
    } else {
      form.requestSubmit();
    }
  }

  // --- Logging in ---

  const CODE_NAME =
    /\b(otp|totp|2 ?fa|mfa|(verification|authentication|authenticator|auth|login|security) ?code|one ?time ?(code|password))\b|인증 ?(번호|코드)/i;
  const USER_NAME = /user|login|e ?mail|account|identifier|아이디|이메일/i;
  const namesOf = (field) =>
    [
      field.name,
      field.id,
      field.placeholder,
      field.getAttribute("title"),
      ...givenNames(field),
    ].map((name) => inWords(name ?? ""));
  const isNamed = (field, pattern) =>
    namesOf(field).some((name) => pattern.test(name));
  const isFor = (field, use) =>
    (field.getAttribute("autocomplete") ?? "").split(/\s+/).includes(use);

  function seenFields() {
    // Of the page itself and its components, not of its frames.
    const roots = [
      document,
      ...placesIn(document).filter((place) => place.ownerDocument === document),
    ];
    return roots
      .flatMap((root) => [...root.querySelectorAll("input, textarea")])
      .filter((e) => {
        const { width, height } = e.getBoundingClientRect();
        const isSeen = e.checkVisibility({
          opacityProperty: true,
          visibilityProperty: true,
        });
        return isSeen && width > 1 && height > 1;
      });
  }

  const shownFields = () =>
    seenFields().filter((e) => !isDisabled(e) && !e.readOnly);

  // What of a login the page asks for: {user, password, codes, form}, each
  // null or a field of it, or {error}.
  function findLogin() {
    // Such as somebody's file: location still names the site.
    if (self.origin !== location.origin) {
      return {
        error: "the site keeps this page apart from itself: no login is for it",
      };
    }
    const fields = shownFields();
    const takesText = (e) => ["text", "email", "tel", "number"].includes(e.type);
    const together = (a, b) => a.form === b.form;
    const secrets = fields.filter((e) => e.type === "password");
    const candidates = secrets.filter(
      (e) =>
        !isFor(e, "new-password") &&
        secrets.filter((other) => together(e, other)).length === 1,
    );
    const marked = candidates.filter((e) => isFor(e, "current-password"));
    const [password, another] = marked.length > 0 ? marked : candidates;
    if (another) {
      return { error: "the page shows several forms that take a password" };
    }
    if (password) {
      const before = fields.slice(0, fields.indexOf(password));
      const user = before.findLast(
        (e) => together(e, password) && takesText(e) && !isPrivate(e),
      );
      return { user: user ?? null, password, codes: null, form: password.form };
    }
    if (secrets.length > 0) {
      return {
        error: "the page asks for a new password, which only the user sets",
      };
    }
    const takesCard = fields.some((e) =>
      /(^|\s)cc-/.test(e.getAttribute("autocomplete") ?? ""),
    );
    const code = fields.find(
      (e) =>
        takesText(e) &&
        (isFor(e, "one-time-code") || (!takesCard && isNamed(e, CODE_NAME))),
    );
    if (code) {
      // Some pages take each digit in a box of its own.
      const boxes = fields.filter(
        (e) => together(e, code) && takesText(e) && e.maxLength === 1,
      );
      const codes = code.maxLength === 1 ? boxes : [code];
      return { user: null, password: null, codes, form: code.form };
    }
    const users = fields.filter(
      (e) =>
        takesText(e) &&
        (isFor(e, "username") ||
          (e.form?.querySelector('input[type="password"]') &&
            isNamed(e, USER_NAME))),
    );
    if (users.length === 1) {
      return { user: users[0], password: null, codes: null, form: users[0].form };
    }
    return {
      error:
        "no login form is on show in this page. If it asks for the user name " +
        "first, type that, go on to its next step and run this again",
    };
  }

  const wantsOf = (found) =>
    [
      found.user && "user",
      found.password && "password",
      found.codes && "code",
    ].filter(Boolean);

  // What may name another machine: db.example, //db, ::1, or 1.2.3.4 as one
  // number, but neither db:3306 nor "Acme Inc.".
  const PLACE =
    /^\S*[.\u3002%]\S*$|^\S*\/\/|^(\d{8,10}|0x[\da-f]+|0[0-7]{8,11})(?=$|[:/])|^\S*:(?!\d{1,5}$)/i;
  const LOCAL = /^(localhost|127(\.\d+){3}|\[::1\])(:\d{1,5})?$/i;

  function namesPlace(value) {
    // Some take a port after a space, or several servers.
    const words = value.normalize("NFKC").trim().split(/[\s,;]+/);
    return words.some((word) => {
      // The dot of "Inc." among other words makes no host.
      const host = words.length > 1 ? word.replace(/\.$/, "") : word;
      return PLACE.test(host) && !LOCAL.test(host);
    });
  }

  // A field that says where the login goes on to, as the pages of database
  // and mail clients have: the site itself then sends the password there, and
  // a link can have filled the field in. Script-driven pages have it outside
  // the form.
  function findPlace(login, user) {
    const last = login.password ?? login.codes?.[0];
    if (!last) {
      return null;
    }
    const types = ["text", "search", "url", "tel", "number", "textarea"];
    const field = [...(last.form?.elements ?? []), ...seenFields()].find(
      (e) =>
        types.includes(e.type) &&
        ![login.user, ...(login.codes ?? [])].includes(e) &&
        !isFor(e, "username") &&
        !isSecret(e) &&
        e.value.toLowerCase() !== user.toLowerCase() &&
        namesPlace(e.value),
    );
    return field
      ? {
          error:
            `${describe(field)} beside the login says "` +
            `${cut(plain(squash(field.value)), SAID_LIMIT)}", where the site ` +
            "may send the password on to: empty that field, or leave this " +
            "login to the user",
        }
      : null;
  }

  // Whether a form that went `to` when agents.js judged it still goes there,
  // or stays on the site's own host.
  function isSameGoal(form, button, to) {
    const goal = form && goalOf(form, button);
    const originOf = (url) => URL.parse(url)?.origin;
    return (
      goal === to ||
      (/^https:/.test(goal) &&
        [location.origin, originOf(to)].includes(originOf(goal)))
    );
  }

  // By GET, a page whose script does not take over would put the password in
  // the address. Whatever is no method counts as GET too.
  function sendByPost(form, button) {
    const isButtons = button?.hasAttribute("formmethod");
    if ((isButtons ? button.formMethod : form.method) === "get") {
      form.setAttribute("method", "post");
      button?.removeAttribute("formmethod");
    }
  }

  const SIGN_IN =
    /^(sign|log) ?in\b|^(continue|next|submit|verify|confirm|entrar|iniciar sesión|connexion|se connecter|anmelden|einloggen|weiter|로그인|다음|확인)$/i;

  function shownButtons(root) {
    return [...root.querySelectorAll(BUTTONS)].filter(
      (e) => e.checkVisibility() && !isDisabled(e),
    );
  }

  // The button that sends fields which are in no form: the one that filling
  // them in has enabled, else the nearest that is named like it. Null when it
  // is not clear, and Enter has to do.
  function looseButton(field, enabledBefore) {
    const woken = shownButtons(field.getRootNode()).filter(
      (e) => !enabledBefore.includes(e),
    );
    if (woken.length === 1) {
      return woken[0];
    }
    for (let part = outwards(field); part; part = outwards(part)) {
      const named = shownButtons(part).filter((e) => SIGN_IN.test(nameOf(e)));
      if (named.length > 0) {
        return named.length === 1 ? named[0] : null;
      }
    }
    return null;
  }

  // {wants, to}: which parts of a login the page takes now, and where its
  // form goes.
  function seekLogin() {
    const found = findLogin();
    if (found.error) {
      return found;
    }
    const asks = asksToStay();
    if (asks) {
      return { error: asks };
    }
    const { form } = found;
    const to = form && goalOf(form, defaultButton(form));
    return { wants: wantsOf(found), to };
  }

  // Puts a login in the page's form and sends it once. `to` is where the
  // form went when agents.js judged it, and `wants` what the page took.
  async function fillLogin({ to, wants, user, password, code }) {
    const found = findLogin();
    if (found.error) {
      return found;
    }
    const { form } = found;
    let button = form && defaultButton(form);
    if (
      (form && goalOf(form, button)) !== to ||
      wantsOf(found).join() !== wants.join()
    ) {
      return { error: "the page has just changed: try again" };
    }
    const place = findPlace(found, user);
    if (place) {
      return place;
    }
    const secrets = [found.password, ...(found.codes ?? [])].filter(Boolean);
    secrets.forEach((field) => passwords.add(field));
    const last = secrets.at(-1) ?? found.user;
    const buttons = form ? [button].filter(Boolean) : shownButtons(last.getRootNode());
    const enabledBefore = buttons.filter((e) => !isDisabled(e));
    const empty = () => secrets.forEach((field) => setText(field, ""));
    // Some pages send by themselves what is complete.
    let isSent = false;
    const noteSent = () => {
      isSent = true;
    };
    if (form) {
      form.addEventListener("submit", noteSent, true);
      sendByPost(form, button);
    }
    if (found.user) {
      setText(found.user, user);
    }
    if (found.password) {
      setText(found.password, password);
    }
    found.codes?.forEach((field, i) =>
      setText(field, found.codes.length > 1 ? (code[i] ?? "") : code),
    );
    // Many pages enable their button only once the fields are filled in.
    await pause(LOOK_MS);
    const { isOver, isLeaving } = await browser.runtime.sendMessage({
      sendsLogin: true,
    });
    form?.removeEventListener("submit", noteSent, true);
    button ??= form ? null : looseButton(last, enabledBefore);
    const isBarred = button !== null && isDisabled(button);
    if (isSent || isLeaving) {
      return { byItself: true, changed: true };
    }
    if (isOver || isLate()) {
      empty();
      return { error: "the login was stopped, so it was emptied and not sent" };
    }
    if (
      !last.isConnected ||
      isDisabled(last) ||
      (secrets.length > 0 && secrets.every((field) => field.value === "")) ||
      (isBarred && found.codes) ||
      enabledBefore.some(
        (e) => isDisabled(e) && (form || SIGN_IN.test(nameOf(e))),
      )
    ) {
      return {
        error:
          "the login is filled in, and the page may have sent it by itself, so " +
          "tabctl did not: read the page before trying again",
        isUnclear: true,
      };
    }
    const missing = form && button && missingIn(button);
    if (missing || isBarred) {
      empty();
      return missing ?? { error: `${describe(button)} stays disabled` };
    }
    if (last.form !== form || !isSameGoal(form, button, to)) {
      empty();
      return {
        error:
          "once filled in, the login form goes to another place, so it was " +
          "emptied and not sent",
      };
    }
    if (form) {
      sendByPost(form, button);
      keepInTab(form, button);
    }
    const point = button && pressPoint(button);
    const changed = await watching(last, () => {
      if (point && !point.error) {
        press(point);
      } else {
        pressOn(last, "Enter");
      }
    });
    return { sent: true, changed };
  }

  // What an action is about to do: the element it is for, whether what is typed
  // there may be written down, and what comes of it.
  function look({ ref, kind, key }) {
    const isUserAtWork = navigator.userActivation?.isActive === true;
    const element = ref ? resolve(ref) : focused();
    if (!element) {
      return ref
        ? { error: `no element ${ref} on the page now: read the page again` }
        : { isUserAtWork };
    }
    const outcome = {
      click: () => clickOutcome(element, reachedFrom(element)),
      press: () => keyOutcome(element, key),
      type: () => ({ effect: "type" }),
      select: () => ({ effect: "choose" }),
      upload: () => ({ effect: "upload" }),
    }[kind]?.();
    return {
      element: describe(element),
      isPrivate: isPrivate(element),
      isUserAtWork,
      ...outcome,
    };
  }

  const ACTIONS = {
    click,
    type,
    select,
    scroll,
    upload,
    press: pressKey,
  };

  // task, when the page is free for an agent: one action at a time, so that
  // what follows an action is that action's, and none while the user is at
  // work there, whose focus it would take.
  let acting = false;
  // When agents.js stops waiting for the call that is under way. A page that
  // was busy may only then get to act, when the agent has been told that it did
  // not answer and may have done it again.
  let until = 0;
  const isLate = () => Date.now() > until;

  const whenFree = (task) => async (given) => {
    if (Date.now() > given.until) {
      return { error: "the page was busy for too long" };
    }
    if (acting) {
      return {
        error:
          "the last action in this tab has not ended: the page may be busy, or " +
          "show a dialog that only the user can answer",
      };
    }
    if (navigator.userActivation?.isActive) {
      return { error: "the user is at work in this page: try again shortly" };
    }
    acting = true;
    ({ until } = given);
    try {
      return await task(given);
    } finally {
      acting = false;
    }
  };

  async function act({ kind, ref, ...request }) {
    const action = lookUp(ACTIONS, kind);
    if (!action) {
      return { error: `unknown action: ${kind}` };
    }
    const element = ref
      ? resolve(ref)
      : kind === "press"
        ? focused()
        : null;
    if (ref && !element) {
      return {
        error: `no element ${ref} on the page now: read the page again`,
      };
    }
    // Before the action, which may change or remove it.
    const named = element && describe(element);
    return { element: named, ...(await action(element, request)) };
  }

  // Each call says from which number new references may go on, and
  // answers with the number it left off at.
  const numbered = (call) => async (given) => {
    nextRef = Math.max(nextRef, given.nextRef);
    for (const place of [window, ...placesIn(document)]) {
      const root = place.document ?? place;
      for (const field of root.querySelectorAll('input[type="password"]')) {
        passwords.add(field);
      }
    }
    try {
      return { ...(await call(given)), nextRef };
    } catch (error) {
      return { error: `tabctl failed in the page: ${error.message}`, nextRef };
    }
  };

  return {
    read: numbered(read),
    look: numbered(look),
    readyToLeave: numbered(readyToLeave),
    act: numbered(whenFree(act)),
    seekLogin: numbered(whenFree(seekLogin)),
    fillLogin: numbered(whenFree(fillLogin)),
  };
})();
