// Runs in the page of a handed-over tab, in the extension's own world: it
// shares the page's elements, not its scripts. handover.js injects it
// before each call; the first copy in a document stays, with its
// references. Its functions return {error} rather than throw, so a call
// that fails otherwise means the page is gone.
"use strict";

globalThis.tabctlPage ??= (() => {
  const elements = new Map(); // by reference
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
      elements.set(ref, element);
    }
    return ref;
  }

  function resolve(ref) {
    const element = elements.get(ref);
    if (!element?.isConnected) {
      elements.delete(ref);
      return null;
    }
    return element;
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

  // The target that applies to a link or form with this one of its own.
  function targetOf(element, target) {
    const base = element.ownerDocument.querySelector("base[target]");
    return (target || base?.target || "_self").toLowerCase();
  }

  // Whether what is opened in this target takes the place of the page.
  const opensHere = (element, target) =>
    ["_self", "_top", "_parent"].includes(targetOf(element, target)) &&
    (element.ownerDocument === document || targetOf(element, target) !== "_self");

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
  // An address that a shell takes as it is between single quotes.
  const inQuotes = (address) =>
    address.replaceAll("'", "%27").replaceAll("\\", "%5C");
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

  // Whether a field's value is its label, not something typed in.
  function isPressed({ type }) {
    return ["button", "submit", "reset", "image"].includes(type);
  }

  const SECRET_AUTOCOMPLETE =
    /(^|\s)(cc-|one-time-code|(current|new)-password)/i;
  // Matched against a field's names, as separate words.
  const SECRET_NAME = new RegExp(
    "passw|passcode|passphrase|senha|contrase|mot de passe|kennwort|" +
      "비밀번호|암호|cvv|cvc|\\botp|otp\\b|pin ?code|" +
      "card ?(number|num\\b|no\\b|nr\\b)|" +
      "\\b(pwd|pin|2 ?fa|mfa|csc|cc ?(number|num|no|nr)|" +
      "(security|verification|authentication|auth|login) ?code|" +
      "one ?time ?(code|password|pin))\\b",
    "i",
  );
  const inWords = (name) =>
    name
      .replace(/([a-z])([A-Z])|([A-Z])(?=[A-Z][a-z])/g, "$1$3 $2")
      .replace(/(\p{L})(?=\p{N})|(\p{N})(?=\p{L})/gu, "$1$2 ")
      .replace(/[^\p{L}\p{N}]+/gu, " ");

  // Whether a field holds something that must not leave the page.
  function isSecret(element) {
    const isField =
      ["input", "select", "textarea"].includes(element.localName) ||
      isEditingHost(element);
    const isDotted = () =>
      !["", "none"].includes(getComputedStyle(element).webkitTextSecurity);
    if (element.type === "password" || (isField && isDotted())) {
      passwords.add(element);
    }
    return (
      passwords.has(element) ||
      SECRET_AUTOCOMPLETE.test(element.getAttribute("autocomplete") ?? "") ||
      (isField &&
        !isPressed(element) &&
        [
          element.name,
          element.id,
          element.placeholder,
          element.getAttribute("title"),
          ...givenNames(element),
        ].some((name) => SECRET_NAME.test(inWords(name ?? ""))))
    );
  }

  function describe(element) {
    const role = roleOf(element);
    const isRow = ["row", "listitem", "article"].includes(role);
    const name =
      nameOf(element) || (role && !isRow ? "" : contentName(element));
    const kind = role || element.localName;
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
    return states;
  }

  // Lines {depth, role, name, ref, value, url, states}, in page order.
  // With `controls`, only what an agent can act on, without indentation.
  function outline({ controls }) {
    const lines = [];
    let text = "";

    function flush(depth) {
      const line = squash(text).replace(/^[\s|]+|[\s|]+$/g, "");
      text = "";
      if (line && !controls) {
        lines.push({ depth, role: "text", name: line });
      }
    }

    // `named` is set inside an element that is named by its content, whose
    // text has been said already.
    function visitChildren(element, depth, named) {
      for (const child of shownIn(element)) {
        visit(child, depth, named);
      }
    }

    function visitFrame(element, depth) {
      const inner = documentIn(element);
      const src = element.src ? URL.parse(element.src)?.origin : null;
      if (inner?.body) {
        lines.push({ depth, role: "iframe", name: nameOf(element) });
        visitChildren(inner.body, depth + 1, false);
        flush(depth + 1);
      } else if (!controls) {
        const states = [`from ${src ?? "another site"}, not read`];
        lines.push({ depth, role: "iframe", name: nameOf(element), states });
      }
    }

    function visit(node, depth, named) {
      if (node.nodeType === Node.TEXT_NODE) {
        if (!named) {
          text += node.data;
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
        return;
      }
      const block = !/^(inline|contents)/.test(style.display);
      if (style.visibility !== "visible") {
        // An element in a hidden one may be visible; its text is not.
        for (const child of node.children) {
          visit(child, depth, named);
        }
        return;
      }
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
        visitChildren(node, depth, named || Boolean(node.control));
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
      visitChildren(node, controls ? depth : depth + 1, said);
      flush(depth + 1);
    }

    if (document.body) {
      visit(document.body, 0, false);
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
    if (holds) {
      line.value = cut(element.value, VALUE_LIMIT);
    } else if (isEditingHost(element)) {
      line.value = cut(squash(element.innerText), VALUE_LIMIT);
    }
  }

  // Changes when what `read` shows does.
  function fingerprintOf(lines) {
    let hash = 0;
    const said = document.URL + JSON.stringify(lines);
    for (let i = 0; i < said.length; i++) {
      hash = (Math.imul(hash, 31) + said.charCodeAt(i)) | 0;
    }
    return `${said.length}:${hash}`;
  }

  function read({ controls }) {
    // A comparison is always of the whole page.
    const whole = outline({ controls: false });
    return {
      lines: controls ? outline({ controls }) : whole,
      fingerprint: fingerprintOf(whole),
    };
  }

  function check({ text }) {
    const lines = outline({ controls: false });
    const wanted = text && squash(text).toLowerCase();
    return {
      fingerprint: fingerprintOf(lines),
      found:
        wanted !== null &&
        lines.some(({ name, value }) =>
          `${name ?? ""}\n${value ?? ""}`.toLowerCase().includes(wanted),
        ),
    };
  }

  // --- What waits for the user ---

  // Words by which a control says that it sends, publishes, spends or
  // deletes. This catches the plainly labelled ones, in the languages
  // here, and nothing else.
  const DELETES =
    "delete|remove|erase|discard|trash|deactivate|unsubscribe|" +
    "cancel (my|your|this|the|subscription|order|booking|plan|appointment|" +
    "membership|reservation|account)|" +
    "eliminar|apagar|excluir|remover|descartar|borrar|" +
    "supprimer|effacer|löschen|entfernen";
  const SENDS =
    "send|submit|post|publish|tweet|share|invite|" +
    "buy|purchase|order|pay|checkout|check out|subscribe|donate|transfer|" +
    "withdraw|bid|book|reserve|confirm|approve|merge|" +
    "enviar|publicar|partilhar|compartilhar|compartir|comprar|" +
    "encomendar|pagar|assinar|doar|transferir|reservar|confirmar|pedir|" +
    "envoyer|publier|partager|acheter|commander|payer|réserver|" +
    "confirmer|senden|absenden|veröffentlichen|teilen|kaufen|" +
    "bestellen|bezahlen|buchen|bestätigen";
  const word = (words) =>
    new RegExp(`(?<![\\p{L}\\p{N}])(${words})(?![\\p{L}\\p{N}])`, "iu");
  // Korean joins endings to a word, so these match anywhere.
  const KOREAN =
    "보내기|전송|게시|올리기|공유|초대|구매|주문|결제|구독|송금|예약|확정|승인|" +
    "삭제|제거|탈퇴";
  const SHORT_NAME = 40;
  // Without what nobody sees, such as a soft hyphen inside a word.
  const asRead = (name) => name.normalize("NFC").replace(/\p{Cf}/gu, "");
  const anyOf =
    (...patterns) =>
    (name) =>
      patterns.some((p) => p.test(asRead(name)));
  // How a name has to say it, by what bears the name.
  const PLACES =
    /(history|details?|status|list|page|settings|overview|orders|guide|faq|info|policy)$/i;
  // Nothing of the user's goes with a filter.
  const UNSORTS = /^(activate to )?remove (?=(sort|filter)(s|ing)?\b)/i;
  // Parts of a name in which such a word is a noun: "Sort by order date",
  // "Order #1042".
  const NOUNS = new RegExp(
    "^(sort|filter|group) by \\p{L}+$|\\bcheck[- ]?in\\b.*\\bcheck[- ]?out\\b|(ascending|descending|sort) order\\b|" +
      "\\b(order|purchase|publish|post|share)s? (date|history|number|id|" +
      "total|type|count|price)\\b|\\border (status|details?|overview|list)\\b|" +
      "^(order|post) #\\d+$",
    "giu",
  );
  // What a link that sends or buys says it does it with.
  const THINGS =
    "(it|(your |my |the |an? )?(order|message|payment|reply|e?mail|purchase|" +
    "booking|reservation|request|comment|review|bid|item|money|invoice|" +
    "invitation|application|appointment|changes))";
  const SURELY = "((yes|permanently|(agree|accept) (and|&)),? )*";
  const SAYS = {
    // A button: anywhere in its name.
    button: (name) => {
      const verbs = asRead(name).replace(NOUNS, " ");
      return anyOf(word(`${DELETES}|${SENDS}`), new RegExp(KOREAN, "u"))(verbs);
    },
    // "Continue and pay", "Click here to buy".
    further: anyOf(word(`(and|&|to) (${DELETES}|${SENDS})`)),
    deletes: anyOf(word(DELETES), /삭제|제거|탈퇴/u),
    // A long text that takes clicks: as its first word.
    text: anyOf(new RegExp(`^${SURELY}(${DELETES}|${SENDS})(?![\\p{L}\\p{N}])`, "iu")),
    // A link: "Order" may well order, "Order history" is a place to go,
    // and "Remove the old parser from the docs" is a title.
    link: anyOf(
      new RegExp(
        `^${SURELY}(${SENDS}|place|complete)( ${THINGS})?` +
          `( (and|&) (${SENDS})( ${THINGS})?)?( now)?$`,
        "iu",
      ),
      new RegExp(`^((yes|permanently),? )+(${DELETES}|${SENDS})\\b`, "iu"),
      new RegExp(
        `^(${DELETES}) .*\\bfrom (my |your |the )?` +
          "(basket|cart|bag|(wish ?)?list|favou?rites)$",
        "iu",
      ),
      new RegExp(`^(${SENDS}) [€$£₩]? ?\\d`, "iu"),
      new RegExp(
        "^(unsubscribe|cancel (my|your|this|these)|" +
          `(${DELETES}) (this|these|your|my|it|all|(the )?selected))\\b`,
        "iu",
      ),
      new RegExp(`^(${DELETES})(?![\\p{L}\\p{N}])(\\s+\\S+){0,2}$`, "iu"),
      new RegExp(`^(${SENDS})( now)?$`, "iu"),
      new RegExp(`^(${KOREAN})(하기)?$`, "u"),
    ),
    // A link whose script does what it is named for, or goes there.
    scripted: (name) =>
      !PLACES.test(name) &&
      (SAYS.link(name) || word(`^(yes,? )?(${DELETES}|${SENDS}|place)`).test(name)),
    // An entry in a list, which may be any word: nothing but that.
    entry: anyOf(
      new RegExp(`^(${DELETES}|${SENDS})( now)?$`, "iu"),
      new RegExp(`^(${KOREAN})(하기)?$`, "u"),
    ),
  };
  // Controls that a click only fills in, chooses in or ticks.
  const SETS = new Set([
    "checkbox",
    "combobox",
    "listbox",
    "menuitemcheckbox",
    "menuitemradio",
    "radio",
    "searchbox",
    "slider",
    "spinbutton",
    "textbox",
  ]);
  // A button that leaves a form or dialog as it was.
  const LEAVES =
    /^(cancel|close|dismiss|back|no|no,? thanks|not now|later|[x×✕✖]|cancelar|fechar|cerrar|annuler|fermer|abbrechen|schließen|취소|닫기)$/i;
  // A name that a search form's button often keeps from the browser.
  const ONLY_SUBMITS = /^(submit|enviar|envoyer|absenden|제출)$/i;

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

  // Links whose markup says that a script handles them: Rails, Turbo, htmx.
  const SCRIPTED =
    "[onclick], [data-method], [data-remote], [data-confirm], " +
    "[data-turbo-method], [data-turbo-confirm], [hx-delete], [hx-post]";

  // Whether a link only leads somewhere. One to the page it is on is a
  // button in all but name; "#/orders" is how some sites name a page.
  function isPlainLink(element) {
    const here = element.ownerDocument.URL.split("#")[0];
    return (
      addressOf(element) !== `${here}#` &&
      element.matches(":any-link") &&
      roleOf(element) !== "button" &&
      /^https?:/.test(addressOf(element)) &&
      !/^([?]?$|#(?!\/.))/.test(element.getAttribute("href") ?? "none")
    );
  }

  // Whether a click on this only opens something: a menu, an answer, a tab.
  function onlyOpens(element, role) {
    return (
      element.localName === "summary" ||
      role === "tab" ||
      element.hasAttribute("aria-expanded") ||
      !["false", null].includes(element.getAttribute("aria-haspopup"))
    );
  }

  // What a click that lands on the first of `reached` presses: the
  // innermost thing there that takes clicks.
  function pressedIn(reached) {
    return reached.find((e) => isControl(e) || isClickable(e));
  }

  // How many blocks in an element have words of their own. A button has one,
  // however deep its markup puts it; a card has a title and more.
  function blocksIn(element) {
    const BLOCKS = "p, div, li, td, time, h1, h2, h3, h4, h5, h6";
    const blocks = new Set();
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      if (/\p{L}/u.test(walker.currentNode.data)) {
        const block = walker.currentNode.parentElement.closest(BLOCKS);
        blocks.add(block && element.contains(block) ? block : element);
      }
    }
    return blocks.size;
  }

  // Whether an element says by its name that it sends, spends or deletes.
  // One that is only around what is `pressed` counts for what it says
  // itself: a menu or a card may hold a "Delete" beside its "Open".
  function isNamedToAct(element, pressed) {
    const role = roleOf(element);
    const control = isControl(element);
    const inEditor = element.isContentEditable && !isEditingHost(element);
    if (
      SETS.has(role) ||
      (isTypedIn(element) && !inEditor) ||
      onlyOpens(element, role) ||
      (!pressed.includes(element) &&
        !control &&
        (role || !isClickable(element)))
    ) {
      return false;
    }
    const { text, apart, labels } = wordsIn(element, { own: true });
    const names = [
      ...givenNames(element, { seen: true }),
      squash(element.getAttribute("title")),
      text,
      apart,
      ...labels,
    ].map((name) => (name ?? "").replace(UNSORTS, ""));
    // A cart's "×" is labelled "Remove Beanie with Logo from cart". A title
    // like that is what the link shows.
    const deletes = new RegExp(`^(${DELETES})(?![\\p{L}\\p{N}])`, "iu");
    const heading = element.closest("h1, h2, h3, h4, h5, h6, [role=heading]");
    const isTitle =
      heading !== null &&
      !/[\p{L}\p{N}]/u.test(
        heading.textContent.replace(element.textContent, ""),
      );
    if (
      isPlainLink(element) &&
      !isTitle &&
      names.some((n) => deletes.test(asRead(n)) && !contentName(element).includes(n))
    ) {
      return true;
    }
    return names.filter(Boolean).some((name) => {
      // It leads nowhere: its script does what it is named for.
      const isLink = isPlainLink(element);
      if (isLink && !isTitle && element.matches(SCRIPTED)) {
        return SAYS.scripted(name);
      }
      if (isLink || (!control && !pressed.includes(element))) {
        return isTitle ? SAYS.entry(name) : SAYS.link(name);
      }
      if (["option", "switch", "treeitem"].includes(role)) {
        return SAYS.entry(name);
      }
      // A card or a chat's entry may be a "button" by its role.
      const isCard = blocksIn(element) > 1;
      const isButton =
        ["button", "input"].includes(element.localName) || (control && !isCard);
      if (isButton || (name.length <= SHORT_NAME && name.split(" ").length < 4)) {
        return SAYS.button(name);
      }
      // "Your order has shipped" is a line of text that takes clicks.
      const isShort = name.length <= SHORT_NAME;
      return (
        SAYS.text(name) ||
        (isShort &&
          (SAYS.deletes(name) || SAYS.link(name) || SAYS.further(name)))
      );
    });
  }

  function isSubmitter(element) {
    return (
      ["button", "input"].includes(element.localName) &&
      ["submit", "image"].includes(element.type) &&
      element.form !== null
    );
  }

  // Whether submitting a form only looks something up. Its script may send
  // it in any way, whatever its markup says of GET, so every part of it has
  // to fit: the button that is pressed, the text fields and the rest.
  function isSearch(form, submitter) {
    // A file that was chosen is an upload, which is ruled out below.
    const SILENT = ["hidden", "submit", "button", "image", "reset", "file"];
    const fields = [...form.elements].filter((f) => !SILENT.includes(f.type));
    const given = (name) =>
      submitter?.getAttribute(`form${name}`) ?? form.getAttribute(name) ?? "";
    const isPost = /^post$/i.test(given("method"));
    const isGet = /^get$/i.test(given("method"));
    const leads = !/^(#|javascript:|$)/i.test(given("action").trim());
    const marked = form.closest('[role="search"], search') !== null;
    const isWriting = (f) => f.localName === "textarea" && !looksUp(f);
    if (
      [...form.elements].some((f) => f.files?.length > 0 || isSecret(f)) ||
      form.querySelector("[contenteditable]:not([contenteditable=false])") ||
      ((!marked || isPost) && fields.some(isWriting))
    ) {
      return false;
    }
    const button = submitter ?? [...form.elements].find(isSubmitter);
    const says = button ? nameOf(button) || contentName(button) : "";
    const isVague = VAGUE.test(says);
    const isText = (f) => isTypedIn(f) || f.localName === "output";
    const typed = fields.filter(isText);
    const asks = searches(says) && !isVague && !MAKES.test(says);
    // One address alone may be where to look for a shop.
    const isLead =
      typed.some(isContact) ||
      (typed.length > 1 &&
        typed.some((f) => ADDRESSES.test(inWords(f.name || nameOf(f)))));
    if (asks && !isPost && (isGet || !isLead)) {
      return fields.length > 0 && !SAYS.deletes(says);
    }
    // Forums and catalogues post their searches, with lists and more beside.
    const isPlainly = submitter
      ? ONLY_SEARCHES.test(says) && !isLead
      : !button && fields.length === 1 && looksUp(fields[0]);
    if (isPost && isPlainly && typed.length > 0) {
      return true;
    }
    // A script that posts a form names no button. In ASP.NET one form is
    // around the whole page, with a search in its header.
    if (isPost && !submitter) {
      return false;
    }
    // "Add member" beside a field to look one up does more than search. A
    // form marked as a search has a button in any language.
    const isKnown =
      asks ||
      GOES.test(says) ||
      (isGet && /^update$/i.test(says)) || (marked && !isPost);
    const acts = asks ? SAYS.deletes(says) : SAYS.button(says);
    if (/\p{L}/u.test(says) && (!isKnown || acts) && !isVague) {
      return false;
    }
    const others = fields.filter(
      (f) => !isText(f) && f.localName !== "fieldset",
    );
    if (typed.length === 0) {
      return (
        !isPost &&
        (others.length > 0
          ? isGet || (leads && !isVague)
          : GOES.test(says) && (isGet || leads))
      );
    }
    const narrows = (f) => isGet && GOES.test(says) && isBound(f);
    if (!typed.every((f) => looksUp(f) || narrows(f) || (marked && !isPost))) {
      return false;
    }
    if (isGet || (leads && !isPost)) {
      return isGet || others.length === 0 || !isVague;
    }
    // Posted, or sent by its script: "Search people" may pick someone.
    const isPlain =
      asks ||
      marked ||
      searches(given("action")) ||
      typed.some((f) => f.type === "search" || f.name === "q");
    // A list beside the field may narrow the search.
    const isList = others.every((f) => f.localName === "select");
    return (
      (others.length === 0 && (isPlain || (!isPost && !isVague))) ||
      (isList && isPlain && !isPost && !isVague)
    );
  }
  // One end of a range in a filter, such as "low-price".
  const isBound = (field) =>
    /^((min|max|low|high|from|to|start|end)(imum)?( (price|date|year))?|(price|date|year) (min|max|low|high|from|to|start|end))$/i.test(
      inWords(field.name || field.id).trim(),
    );
  // "Save search" and "Add keyword" make something.
  const MAKES = /^(save|create|add|new|edit)\b/i;
  const ONLY_SEARCHES =
    /^(search|find|buscar|pesquisar|procurar|rechercher|suchen?|zoeken|cerca|검색|찾기|検索|搜索)[^\p{L}]*$/iu;
  const isContact = (field) =>
    ["email", "tel"].includes(field.type) ||
    [field.name, field.id, nameOf(field)].some((name) =>
      CONTACTS.test(inWords(name ?? "")),
    );
  const CONTACTS =
    /(?<!\p{L})(e ?mail|mail|phone|mobile|tel|telefone?|teléfono|téléphone|handy|móvil|celular|correo|courriel)(?!\p{L})|이메일|연락처|전화|휴대폰/iu;
  const ADDRESSES =
    /(?<!\p{L})(address|adresse?|endereço|dirección)(?!\p{L})|주소/iu;
  const VAGUE = /^(ok|submit|submit query|확인|enviar|envoyer|absenden|제출)[^\p{L}]*$/iu;
  const GOES =
    /^(go|apply|show|view|explore|browse|next|prev(ious)?|more|(show|load) more|refresh|sort|reset|clear|anzeigen|los|weiter|zurück|mehr|ir|aplicar|ver|siguiente|anterior|seguinte|más|mais|voir|suivant|précédent|적용|보기|다음|이전)[^\p{L}]*$/iu;
  const SEARCHES =
    /(?<!\p{L})(?:search|find|filter|keyword|look ?up|buscar|pesquis|procur(?:ar|a|e)(?!\p{L})|recherch|suche|suchb|suchw|filtr|zoek|cerca|ricerca|szukaj|sök|søg|поиск|найти|искать|بحث|検索|搜索|搜尋|搜寻|검색|찾)/iu;
  // As the start of a word: not in "researcher" or "jquery".
  const searches = (name) => SEARCHES.test(inWords(name ?? ""));
  // The page's author calls a search "query"; to a visitor it is a question.
  const isQuery = (name) => /(?<!\p{L})query/iu.test(inWords(name ?? ""));

  function looksUp(element) {
    const names = [element.name, element.id, element.placeholder];
    return (
      element.type === "search" ||
      (element.localName === "input" &&
        isTypedIn(element) &&
        ([...names, nameOf(element)].some(
          // "How did you find us?" is no search.
          (name) => searches(name) && !/\?$/.test(name),
        ) ||
          [element.name, element.id].some(isQuery) ||
          element.name === "q")) ||
      (element.localName === "textarea" && element.name === "q") ||
      element.getAttribute("role") === "searchbox"
    );
  }

  const isSearchField = (element) =>
    looksUp(element) || element.closest('[role="search"], search') !== null;

  // The address a form goes to, less what its fields take the place of.
  function addressSent({ origin, pathname, search }, isPost) {
    return origin + pathname + (isPost ? search : "");
  }

  // What submitting form by submitter needs: null when nothing, {error}
  // when it cannot be done here, else {form, address, place, clause, why},
  // where place and clause tell the user where the form goes.
  function judgeSubmit(form, submitter, allowed) {
    const given = (name) =>
      submitter?.getAttribute(`form${name}`) ?? form.getAttribute(name) ?? "";
    const { URL: here } = form.ownerDocument;
    const itself = /^https?:/.test(here) ? here : form.baseURI;
    const to = URL.parse(given("action") || itself, form.baseURI);
    const method = given("method").toLowerCase();
    const describeSubmit = (address, place, why) => ({
      form,
      address,
      to: to?.href,
      method,
      place,
      clause: `, which submits a form to ${place}`,
      why,
    });
    if (method === "dialog") {
      // It goes nowhere, but its script may send what is filled in.
      const filled = [...form.elements].some(
        (e) => !isPressed(e) && !["fieldset", "output"].includes(e.localName),
      );
      const leaves = submitter && LEAVES.test(nameOf(submitter));
      return filled && !leaves
        ? describeSubmit(null, "this page", "it submits a form")
        : null;
    }
    if (!staysInTab(form, given("target"))) {
      return {
        error:
          "the form opens a new tab, which would not be handed over: the " +
          "user has to submit it",
      };
    }
    const scripted = to?.protocol === "javascript:";
    const origin = scripted ? location.origin : (to?.origin ?? "null");
    const address = scripted || !to ? null : addressSent(to, method === "post");
    const place = !address
      ? "this page"
      : address.startsWith(`${location.origin}/`)
        ? address.slice(location.origin.length)
        : address;
    if (!allowed.includes(origin)) {
      const why = `the user has not allowed ${origin} in this tab`;
      return describeSubmit(address, place, why);
    }
    if (isSearch(form, submitter)) {
      return null;
    }
    return describeSubmit(address, place, "it submits a form");
  }

  // "Submit search" says no more than "Search" does.
  const onlySubmits = (button) =>
    [nameOf(button), button.title, contentName(button)].every(
      (name) => ONLY_SUBMITS.test(name) || !SAYS.button(name.replace(/\bsubmit\b/i, "")),
    );

  const NAMED = "its name says that it sends, publishes, spends or deletes";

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

  // What a click aimed at an element that lands on `hit` needs: {error},
  // or {form, clause, why}, with why null when it needs nothing.
  function judgeClick(aimedAt, hit, allowed) {
    const reached = reachedFrom(hit);
    const submitter = reached.find(isSubmitter);
    const submit =
      submitter && judgeSubmit(submitter.form, submitter, allowed);
    if (submit) {
      return missingIn(submitter) ?? submit;
    }
    const pressed = [aimedAt, pressedIn(reached)];
    // A word that stands alone where the click lands may well be a button,
    // though nothing in the page says so.
    // One that is only marked in a longer text, as a searched word is, says
    // no more than the text does.
    const isMarked = (e) => ["mark", "em", "b", "strong"].includes(e.localName);
    const under = reached.slice(0, Math.max(reached.indexOf(aimedAt), 0));
    const word = under.some(
      (e) =>
        !isControl(e) &&
        !isMarked(e) &&
        !SETS.has(roleOf(aimedAt)) &&
        SAYS.entry(contentName(e)),
    );
    const named = [aimedAt, ...reached].some(
      (e) =>
        isNamedToAct(e, pressed) &&
        !(e === submitter && onlySubmits(e)),
    );
    return { form: null, clause: "", why: named || word ? NAMED : null };
  }

  const OFTEN_SENDS = "Enter in a text field often sends it";

  // The same for Enter in a text field.
  function judgeEnter(field, allowed) {
    const { form } = field;
    if (field.localName === "input" && form) {
      const button = defaultButton(form);
      const verdict = button
        ? judgeClick(button, button, allowed)
        : (judgeSubmit(form, null, allowed) ?? { clause: "", why: null });
      const isPost = /^post$/i.test(form.getAttribute("method"));
      return verdict.why || verdict.error || !isPost || isSearchField(field)
        ? verdict
        : { form, clause: "", why: OFTEN_SENDS };
    }
    return {
      form: null,
      clause: "",
      why: isSearchField(field) ? null : OFTEN_SENDS,
    };
  }

  // The button that Enter in one of form's fields presses. form.elements
  // leaves out those that are pictures.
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

  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const NOTICE_MS = 400;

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
    action();
    await pause(NOTICE_MS);
    observer.disconnect();
    return changed || document.URL !== url || look() !== before;
  }

  // Where a submit and a navigation can be heard: a submit only inside the
  // component it happens in, both only inside the frame.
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

  // What watches over the last action: {end, acting, attending, passed,
  // stopped}. It stops what the judges above cannot foresee, by the events
  // with which Firefox announces every submit and every load that a page
  // starts, whatever started it. It stays until the next action, the
  // user's own click or key in the page, or take-back, because a page may
  // well take a while.
  let guard = null;
  // The submit that was stopped last and that the user is asked about:
  // {id, held, form, submitter, taken, data, controls}. `taken` is what form.submit() was
  // about to send, which runs no handler; null when the page is to submit
  // the form itself once more, and `data` tells whether it is the same.
  let stoppedSubmit = null;
  let lastSubmitId = 0;
  // Firefox's dom.user_activation.transient.timeout.
  const AT_WORK_MS = 5000;
  // Forms that tabctl sends in place of the page's, and the one whose data
  // is being looked at, not sent.
  const copies = new WeakSet();
  let gathering = false;

  // Whether the user has just clicked or typed in the page, in any frame of
  // it. Scripted clicks do not count for Firefox either.
  const isUserAtWork = () => navigator.userActivation?.isActive === true;

  const asData = (entries) =>
    JSON.stringify(
      [...entries].map(([name, value]) => [
        name,
        typeof value === "string"
          ? value
          : [value.name, value.size, value.lastModified],
      ]),
    );

  function gather(form, submitter) {
    gathering = true;
    try {
      return asData(new FormData(form, submitter));
    } finally {
      gathering = false;
    }
  }

  // Sends what a form was about to send, from a form of tabctl's own, in a
  // component whose inside the page neither sees nor hears.
  function sendCopy({ view, entries, attributes }) {
    const doc = view.document;
    const host = doc.createElement("div");
    host.hidden = true;
    const copy = doc.createElement("form");
    for (const [name, value] of Object.entries(attributes)) {
      copy.setAttribute(name, value);
    }
    for (const [name, value] of entries) {
      const input = doc.createElement("input");
      input.name = name;
      if (typeof value === "string") {
        input.type = "hidden";
        input.value = value;
      } else {
        const files = new DataTransfer();
        files.items.add(value);
        input.type = "file";
        input.files = files.files;
      }
      copy.append(input);
    }
    copies.add(copy);
    host.attachShadow({ mode: "closed" }).append(copy);
    (doc.body ?? doc.documentElement).append(host);
    HTMLFormElement.prototype.submit.call(copy);
    setTimeout(() => host.remove(), NOTICE_MS * 2);
    return copy;
  }

  function release() {
    guard?.end.abort();
    guard = null;
  }

  // `said` describes the action on element, and `form` is the one it is
  // foreseen to submit. `approved` is what the user has allowed, in the
  // words of `said` and the submit's clause; it lets one submit pass.
  function watchOver(
    element,
    { said, form: foreseen = null, allowed, approved, brief = false },
  ) {
    release();
    const end = new AbortController();
    const { signal } = end;
    const state = {
      end,
      acting: false,
      attending: true,
      byHand: false,
      touched: false,
      passed: null,
      stopped: null,
      lookAgain,
    };
    guard = state;
    // What to do about a form whose submit has been sent to the top page to
    // be stopped there: {what}, or {taken} to send that in its place.
    const caught = new WeakMap();
    // Forms that the user submits.
    const theirs = new WeakSet();
    // From before the action, so it says nothing of what comes after.
    const heedAfter = isUserAtWork() ? Date.now() + AT_WORK_MS : 0;

    const isUsersOwn = () =>
      state.byHand ||
      (!state.attending && Date.now() > heedAfter && isUserAtWork());

    function stop(event, what) {
      event?.preventDefault();
      event?.stopImmediatePropagation();
      if (state.stopped) {
        return;
      }
      state.stopped = what;
      if (what.waiting) {
        stoppedSubmit = what.waiting;
      }
      if (!state.attending || state.touched) {
        const { note } = noteOf(what);
        browser.runtime.sendMessage({ what: "stopped", note }).catch(() => {});
      }
    }

    // What stands against submitting form, null when nothing does.
    function objection(form, submitter, taken = null) {
      const verdict = judgeSubmit(form, submitter, allowed);
      if (!verdict) {
        return null;
      }
      if (verdict.error) {
        return { error: verdict.error };
      }
      const { passed } = state;
      if (passed) {
        // A form may be checked first and then submitted again.
        const same = passed.form === form && passed.address === verdict.address;
        return same && !passed.gone ? null : { submits: verdict.place };
      }
      // A submit counts as the action's own only when it surely is: an
      // earlier action may have left the page with one still to come.
      const own =
        state.acting ||
        form === foreseen ||
        form === element.form ||
        reachedFrom(element).includes(form);
      const named =
        form === foreseen
          ? approved === said + verdict.clause
          : own &&
            approved === said &&
            (verdict.address ?? "").startsWith(`${location.origin}/`);
      if (named) {
        state.passed = { form, address: verdict.address, gone: false };
        return null;
      }
      if (!own || !state.attending) {
        return { submits: verdict.place };
      }
      const held = `submit a form to ${verdict.place}`;
      const submit = ++lastSubmitId;
      const data = taken ? null : gather(form, submitter);
      return {
        held,
        why: `${verdict.why}, and the page's script does it on: ${said}`,
        submit,
        waiting: {
          id: submit,
          held,
          form,
          submitter,
          taken,
          data,
          controls: [...form.elements],
        },
      };
    }

    let submitting = null;
    // What a form was last seen to gather: {form, formData, to}. A load is
    // announced without its form when a script has just taken the form or
    // its button out of the page again.
    let gathered = null;

    function formBehind({ sourceElement: source, formData, destination }) {
      if (source?.localName === "form") {
        return source;
      }
      if (source && isSubmitter(source)) {
        return source.form;
      }
      if (!gathered || source?.isConnected) {
        return null;
      }
      const isSame = formData
        ? asData(formData) === asData(gathered.formData)
        : gathered.method !== "post" &&
          destination.url.split(/[?#]/)[0] === gathered.to?.split(/[?#]/)[0] &&
          URL.parse(destination.url)?.search.slice(1) ===
            String(
              new URLSearchParams(
                [...gathered.formData].map(([name, value]) => [
                  name,
                  value.name ?? value,
                ]),
              ),
            );
      return isSame ? gathered.form : null;
    }

    function onSubmit(event) {
      const { target: form, submitter } = event;
      if (isUsersOwn()) {
        theirs.add(form);
        return;
      }
      const what = objection(form, submitter);
      if (what) {
        stop(event, what);
        return;
      }
      submitting = { form, submitter };
      setTimeout(() => {
        submitting = null;
      });
    }

    // Every submit gathers the form's data first, form.submit() too, which
    // is announced in no other way when it goes to a frame or a new tab.
    // The form's target is read after that. So one that may not go is sent
    // to the top page, where onNavigate stops it; a mere new FormData(form)
    // sends nothing and shows by that. One that the user has allowed and
    // that goes to a frame is stopped as well, and a copy goes in its place,
    // since its page could still change it.
    function onFormData(event) {
      const form = event.target;
      if (gathering || copies.has(form)) {
        return;
      }
      const { formData } = event;
      const submitter = submitting?.form === form ? submitting.submitter : null;
      const verdict = judgeSubmit(form, submitter, allowed);
      const { to, method } = verdict ?? {};
      gathered = { form, formData, to, method };
      if (isUsersOwn()) {
        theirs.add(form);
        return;
      }
      const target =
        submitter?.getAttribute("formtarget") ?? form.getAttribute("target");
      const taken = {
        view: form.ownerDocument.defaultView,
        entries: [],
        attributes: {
          action: verdict?.to ?? "",
          method: verdict?.method ?? "",
          enctype: submitter?.getAttribute("formenctype") ?? form.enctype,
          "accept-charset": form.acceptCharset,
          target: target ?? "",
        },
      };
      queueMicrotask(() => {
        // The page's own listeners have added theirs by now.
        taken.entries = [...formData];
      });
      const what = objection(form, submitter, taken);
      if (!what && state.passed?.form !== form) {
        return;
      }
      // One that has been allowed and goes to this page keeps its target:
      // onNavigate sees where it goes.
      const asIs = !what && opensHere(form, target);
      const bearers = [
        [form, "target", asIs ? form.getAttribute("target") : "_top"],
        [form, "action", form.getAttribute("action")],
      ];
      if (submitter?.hasAttribute("formtarget")) {
        bearers.push([submitter, "formtarget", asIs ? target : "_top"]);
      }
      const put = (bearer, name, value) => {
        if (value === null) {
          bearer.removeAttribute(name);
        } else if (bearer.getAttribute(name) !== value) {
          bearer.setAttribute(name, value);
        }
      };
      const owns = bearers.map(([bearer, name]) => bearer.getAttribute(name));
      const pin = () => bearers.forEach((each) => put(...each));
      pin();
      // Listeners of the page's that come after this one could change it
      // back, so it is done again behind the last of them.
      const root = form.getRootNode();
      for (const place of [form, root, root.defaultView].filter(Boolean)) {
        place.addEventListener("formdata", pin, { once: true });
      }
      queueMicrotask(() => {
        bearers.forEach(([bearer, name, value], i) => {
          // The page may have put its own back by itself.
          if (bearer.getAttribute(name) === value) {
            put(bearer, name, owns[i]);
          }
        });
      });
      if (asIs) {
        return;
      }
      caught.set(form, what ? { what } : { taken });
    }

    function onNavigate(event, inFrame) {
      const { url, sameDocument } = event.destination;
      const to = URL.parse(url);
      const source = event.sourceElement;
      if (
        event.userInitiated ||
        sameDocument ||
        !/^https?:$/.test(to?.protocol) ||
        // What a page loads into its frames by itself is its own content.
        (inFrame && !source && !event.formData)
      ) {
        return;
      }
      const submitter = source && isSubmitter(source) ? source : null;
      const form = formBehind(event);
      if (form ? theirs.delete(form) || copies.has(form) : isUsersOwn()) {
        return;
      }
      if (form) {
        const { what, taken } = caught.get(form) ?? {
          what: objection(form, submitter),
        };
        caught.delete(form);
        if (what) {
          stop(event, what);
          return;
        }
        const { passed } = state;
        if (taken) {
          event.preventDefault();
          event.stopImmediatePropagation();
          passed.gone = true;
          sendCopy(taken);
          return;
        }
        if (passed?.form === form) {
          passed.gone = true;
          // Its script may have changed where it goes since it was judged.
          if (addressSent(to, Boolean(event.formData)) !== passed.address) {
            stop(event, { submits: to.href });
          }
          return;
        }
      } else if (event.formData) {
        stop(event, { submits: to.origin });
        return;
      }
      if (!allowed.includes(to.origin)) {
        stop(event, inFrame ? { goes: url } : { leavesTo: url });
      }
    }

    // A script's click on a link into a frame or a new tab, which no
    // navigation here announces.
    function onClick(event) {
      const link = event
        .composedPath()
        .find((e) => e.nodeType === Node.ELEMENT_NODE && e.matches(":any-link"));
      const to = link && URL.parse(addressOf(link));
      if (
        !event.isTrusted &&
        !isUsersOwn() &&
        /^https?:$/.test(to?.protocol) &&
        !allowed.includes(to.origin) &&
        !opensHere(link, link.getAttribute("target"))
      ) {
        stop(event, { goes: to.href });
      }
    }

    // The user has clicked, typed or answered a dialog in the page.
    function noteHand() {
      state.byHand = true;
      setTimeout(() => {
        state.byHand = false;
      });
      // While the action is being watched, what it sets off is still its.
      state.touched = true;
      if (!state.attending || brief) {
        end.abort();
      }
    }

    const onHand = (event) => event.isTrusted && noteHand();

    // Puts make(own) in the place of the page's function owner[name] until
    // the guard ends. `own` is that function, for a wrapper to call.
    function wrap(view, owner, name, make) {
      const putBack = () => {
        try {
          if (owner[name] !== placed) {
            return;
          }
          if (isInherited) {
            delete owner[name];
          } else {
            owner[name] = own;
          }
        } catch {
          // The frame has gone.
        }
      };
      const own = owner[name];
      const isInherited = !Object.hasOwn(owner, name);
      const wrapper = exportFunction(make(own), view);
      owner[name] = wrapper;
      // What the page gets is not the same object as `wrapper`.
      const placed = owner[name];
      wraps.push(putBack);
    }

    const wraps = [];
    const unwrap = () => wraps.splice(0).forEach((putBack) => putBack());
    signal.addEventListener("abort", unwrap);

    // What no event tells of, or tells too late.
    function wrapIn(view) {
      const page = view.wrappedJSObject;
      // Only the user can answer these, unless they are the page's own.
      for (const name of ["confirm", "prompt"]) {
        const isFirefoxs = Function.prototype.toString
          .call(page[name])
          .startsWith(`function ${name}() {\n    [native code]`);
        if (!isFirefoxs) {
          continue;
        }
        wrap(view, page, name, (own) => (...given) => {
          const answer = own.call(page, ...given);
          if (answer !== false && answer !== null) {
            noteHand();
          }
          return answer;
        });
      }
      // Opening a document again takes its listeners away. write() opens
      // one that has been read to its end.
      const doc = page.document;
      const open = doc.open;
      wrap(view, doc, "open", () => (...given) => {
        const opened = open.call(doc, ...given);
        listenIn(view);
        return opened;
      });
      for (const name of ["write", "writeln"]) {
        wrap(view, doc, name, (own) => (...given) => {
          if (doc.readyState === "complete") {
            open.call(doc);
            listenIn(view);
          }
          return own.call(doc, ...given);
        });
      }
      wrap(view, page.Element.prototype, "attachShadow", (own) =>
        function attachShadow(...given) {
          const root = own.call(this, ...given);
          listenIn(XPCNativeWrapper(root));
          return root;
        },
      );
      // Going back to a page of another site is not announced.
      const { prototype } = page.History;
      const steps = { back: () => -1, forward: () => 1, go: (by) => by | 0 };
      for (const [name, stepOf] of Object.entries(steps)) {
        const make = (own) => function (...given) {
          const step = stepOf(...given);
          if (step !== 0 && !isUsersOwn() && leavesSite(step)) {
            stop(null, { goes: "an earlier or later page of another site" });
            return undefined;
          }
          return own.call(this, ...given);
        };
        wrap(view, prototype, name, make);
      }
    }

    // Whether that many steps in the tab's history lead to another site.
    // Firefox tells only of the entries of this site next to this one.
    function leavesSite(step) {
      const { currentEntry } = window.navigation;
      const known = window.navigation.entries();
      return (
        known.length < window.history.length &&
        !known[(currentEntry?.index ?? 0) + step]
      );
    }

    const heard = { capture: true, signal };
    // By document or shadow root, since a frame's window outlives its page.
    const places = new WeakSet();
    const keyOf = (place) => place.document ?? place;
    let stillHeard = false;
    const onHeard = () => {
      stillHeard = true;
    };
    const writing = new MutationObserver(onWritten);
    signal.addEventListener("abort", () => writing.disconnect());

    function listenIn(place) {
      place.addEventListener("tabctl-heard", onHeard, heard);
      place.addEventListener("submit", onSubmit, heard);
      place.addEventListener("formdata", onFormData, heard);
      for (const type of ["pointerdown", "mousedown", "click", "keydown"]) {
        place.addEventListener(type, onHand, heard);
      }
      place.addEventListener("click", onClick, heard);
      if (places.has(keyOf(place))) {
        return;
      }
      places.add(keyOf(place));
      writing.observe(keyOf(place), { childList: true, subtree: true });
      const onLoad = (event) => onNavigate(event, place !== window);
      place.navigation?.addEventListener("navigate", onLoad, heard);
      if (place.document) {
        wrapIn(place);
      }
    }

    // Whether the listeners in a place are there: document.open() and
    // document.write() take them away.
    function isHeard(place) {
      stillHeard = false;
      place.dispatchEvent(new Event("tabctl-heard"));
      return stillHeard;
    }

    // Listens in a place that was made or written since. A form in it may
    // have been sent unheard, but no load starts before this has run.
    function catchUp(place) {
      const isNew = !places.has(keyOf(place));
      if (!isNew && isHeard(place)) {
        return;
      }
      listenIn(place);
      if (isUsersOwn() || state.byHand) {
        return;
      }
      for (const form of keyOf(place).querySelectorAll("form")) {
        const target = form.getAttribute("target");
        const verdict = judgeSubmit(form, null, allowed);
        if (verdict?.place && !copies.has(form) && !opensHere(form, target)) {
          haltTarget(form, target);
          stop(null, { maybe: verdict.place });
        }
      }
    }

    // A frame that a script has just made is empty as yet: frames.js.
    function listenInNew() {
      for (const place of placesIn(document)) {
        if (!places.has(keyOf(place))) {
          listenIn(place);
        }
      }
    }

    function lookAgain() {
      catchUp(window);
      placesIn(document).forEach(catchUp);
    }

    function onWritten(records) {
      const places = new Set(
        records.map(({ target }) => {
          const root = target.getRootNode();
          return root.defaultView ?? root;
        }),
      );
      for (const { addedNodes } of records) {
        for (const node of addedNodes) {
          // Also one that has gone again: its form may have been sent.
          if (node.nodeType === Node.ELEMENT_NODE) {
            placesIn(node).forEach((place) => places.add(place));
          }
        }
      }
      for (const place of places) {
        if (place.document || place.host) {
          catchUp(place);
        }
      }
    }

    listenIn(window);
    listenInNew();
    // Firefox may keep the page, timers and all, and show it again on Back,
    // when this extension may have gone or the tab been taken back.
    window.addEventListener("pagehide", (e) => e.isTrusted && unwrap(), heard);
    window.addEventListener(
      "pageshow",
      async (event) => {
        if (!event.isTrusted || !event.persisted) {
          return;
        }
        // Wrapped before the answer comes: the page may move the tab at once.
        const asking = browser.runtime
          .sendMessage({ what: "is-handed-over" })
          .catch(() => false);
        [window, ...placesIn(document)]
          .filter((place) => place.document)
          .forEach(wrapIn);
        if (!(await asking)) {
          end.abort();
        }
      },
      heard,
    );
    document.addEventListener("tabctl-frame", listenInNew, heard);
    // Clicks in another site's frame are not heard here.
    const looking = setInterval(() => {
      if (isUsersOwn()) {
        end.abort();
      }
    }, 1000);
    signal.addEventListener("abort", () => clearInterval(looking));
    return state;
  }

  // Ends the load that form may have started in the frame it goes to.
  function haltTarget(form, target) {
    const name = targetOf(form, target);
    if (name === "_self") {
      form.ownerDocument.defaultView.stop();
      return;
    }
    const frame = [...document.querySelectorAll(FRAMES.join())].find(
      (e) => e.name?.toLowerCase() === name,
    );
    try {
      frame?.contentWindow.stop();
    } catch {
      // Another site's: only taking it out of the page ends what it loads.
      const { parentNode, nextSibling } = frame;
      frame.remove();
      parentNode.insertBefore(frame, nextSibling);
    }
  }

  // What to tell of something stopped that nobody is asked about.
  function noteOf({ error, submits, maybe, goes, leavesTo, held }) {
    if (maybe) {
      return {
        note:
          `the page has made a form to ${maybe} where tabctl could not see ` +
          "whether it was sent, so that was stopped: the user can do it",
      };
    }
    const tried =
      held ??
      (error
        ? "submit a form"
        : submits
          ? `submit a form to ${submits}`
          : `go to ${goes ?? leavesTo}`);
    return {
      note:
        `the page then tried to ${tried} by itself, which was stopped: ` +
        "the user can do that",
    };
  }

  // Does `action` on element under watchOver's eye, and returns {changed};
  // or {held, why}, {leavesTo} or {error} when it set off something that
  // needs the user, which is then stopped.
  // Frames that the user has let an agent act beside. The page lets them
  // send the tab anywhere, and Firefox does not announce it.
  const accepted = new WeakSet();
  const MOVES =
    "a frame in this page may send the tab to any site, which tabctl could " +
    "not stop; asked once for this page";

  // Google's own frame, on many ordinary pages, may do so too, but only
  // tells people from programs. A page that is written to misuse its address
  // could send what it likes elsewhere without it.
  const CAPTCHA =
    /^https:\/\/www\.(google\.com|recaptcha\.net)\/recaptcha\//;

  const moversIn = () =>
    [document, ...placesIn(document).map((place) => place.document ?? place)]
      .flatMap((root) => [...root.querySelectorAll("iframe[sandbox]")])
      .filter(
        (frame) =>
          frame.sandbox.contains("allow-top-navigation") &&
          !documentIn(frame) &&
          !(CAPTCHA.test(frame.src) && !frame.hasAttribute("srcdoc")) &&
          !accepted.has(frame),
      );

  async function guarded(element, terms, action) {
    // Without these events nothing could be stopped that is not foreseen.
    if (!("sourceElement" in (window.NavigateEvent?.prototype ?? {}))) {
      return { error: "acting in a page needs Firefox 147 or later" };
    }
    if (terms.brief && guard && !guard.end.signal.aborted) {
      // It adds nothing to what is being watched already.
      return { changed: await watching(element, action) };
    }
    const state = watchOver(element, terms);
    const changed = await watching(element, () => {
      state.acting = true;
      try {
        action();
        state.lookAgain();
      } finally {
        state.acting = false;
      }
    });
    const { stopped, passed } = state;
    state.attending = false;
    state.stopped = null;
    if (state.touched) {
      release();
    }
    if (stopped && (passed || !(stopped.held || stopped.leavesTo || stopped.error))) {
      return { changed: true, ...noteOf(stopped) };
    }
    if (stopped) {
      // The elements of what waits stay here: a result cannot carry them.
      const { waiting, ...told } = stopped;
      return told;
    }
    return { changed };
  }

  // Lets the stopped submit go on, once the user has allowed it. The page's
  // own handler ran when form.submit() was stopped, and must not run twice.
  async function resume(_element, { submit, allowed, approved }) {
    const waiting = stoppedSubmit;
    if (!approved || waiting?.held !== approved || waiting.id !== submit) {
      return { error: "no submit waits here" };
    }
    stoppedSubmit = null;
    const { form, submitter, taken, data, controls } = waiting;
    const done = `did: ${approved}`;
    if (taken) {
      const terms = { said: approved, allowed, approved };
      const outcome = await guarded(document.body, terms, () => {
        guard.passed = { form: sendCopy(taken), address: null, gone: true };
      });
      return { done, ...outcome };
    }
    if (!form.isConnected) {
      return { error: "the form is gone: read the page again" };
    }
    // Fields that a script adds for one submit and then takes out, as JSF's
    // links do, are put back for it.
    const added = controls.filter((control) => !control.isConnected);
    form.append(...added);
    const by = submitter?.form === form ? submitter : null;
    const place = judgeSubmit(form, by, allowed)?.place;
    if (
      `submit a form to ${place}` !== approved ||
      gather(form, by) !== data
    ) {
      added.forEach((control) => control.remove());
      return { error: "the form has changed: read the page again" };
    }
    if (!form.noValidate && !by?.formNoValidate && !form.checkValidity()) {
      return { error: "the form is not filled in as its page wants it" };
    }
    const terms = {
      said: approved,
      form,
      allowed,
      approved: `${approved}, which submits a form to ${place}`,
    };
    const outcome = await guarded(form, terms, () => {
      form.requestSubmit(by);
      added.forEach((control) => control.remove());
    });
    return { done, ...outcome };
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
  // why a person could not press it.
  // Where to click on an element. At the edge of the page a fixed header or
  // footer may lie over it, and a box may lie under other parts, where its
  // label does the same.
  function pressPoint(element) {
    const near = pressPointAt(element, "nearest", false);
    if (!near.covered) {
      return near;
    }
    const centred = pressPointAt(element, "center", false);
    return centred.covered ? pressPointAt(element, "center", true) : centred;
  }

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
    return { target: isIt ? hit : target, x, y };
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

  async function click(element, { allowed, approved }) {
    if (isDisabled(element)) {
      return { error: `${describe(element)} is disabled` };
    }
    const point = pressPoint(element);
    if (point.error) {
      return point;
    }
    const reached = reachedFrom(point.target);
    if (reached.some((e) => e.localName === "input" && e.type === "file")) {
      return { error: "choosing files is left to the user" };
    }
    const link = reached.find((e) => e.matches(":any-link"));
    const address = link ? addressOf(link) : null;
    if (link && !/^(https?|javascript):/.test(address)) {
      const to = cut(plain(address), SAID_LIMIT);
      return { error: `the link leads out of the page, to "${to}"` };
    }
    if (link && /^https?:/.test(address)) {
      if (!staysInTab(link, link.getAttribute("target"))) {
        return {
          error:
            "the link opens a new tab, which would not be handed over; in " +
            `this tab: tabctl page go '${inQuotes(address)}'`,
        };
      }
      if (!allowed.includes(new URL(address).origin)) {
        return { leavesTo: address };
      }
    }
    // What is really pressed may be something inside the element.
    const pressed = pressedIn(reached);
    const nameFor = (e) => nameOf(e) || contentName(e);
    const inner =
      pressed &&
      pressed !== element &&
      contains(element, pressed) &&
      nameFor(pressed) !== nameFor(element);
    let said =
      `click ${describe(element)}` +
      (inner ? `, on its ${describe(pressed)}` : "") +
      around(pressed ?? element);
    const { error, form, clause, why } = judgeClick(
      element,
      point.target,
      allowed,
    );
    if (why === NAMED && link && /^https?:/.test(address)) {
      said += `, which leads to ${address.replace(location.origin, "")}`;
    }
    if (error) {
      return { error };
    }
    if (why && approved !== said + clause) {
      return { held: said + clause, why };
    }
    const terms = { said, form, allowed, approved };
    const done = `clicked ${describe(element)}`;
    const role = roleOf(element);
    const outcome = await guarded(element, terms, () => press(point));
    const now = ["checkbox", "radio", "switch"].includes(role)
      ? `, now ${statesOf(element, role)[0]}`
      : "";
    return { done: done + now, ...outcome };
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

  async function setRichText(element, text, append) {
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

  async function type(element, { text, append, allowed }) {
    if (!isTypedIn(element)) {
      return { error: `${describe(element)} is not a text field` };
    }
    if (isSecret(element)) {
      return {
        error:
          `${describe(element)} takes a password, card or code: the user ` +
          "fills it in",
      };
    }
    if (isDisabled(element) || element.readOnly) {
      return { error: `${describe(element)} cannot be edited` };
    }
    const done = `typed into ${describe(element)}`;
    const rich = element.isContentEditable;
    const wanted = append && !rich ? element.value + text : text;
    // Typing in one is never approved: a page that submits on it would
    // submit half-filled forms.
    const outcome = await guarded(element, { said: done, allowed }, () => {
      if (rich) {
        setRichText(element, text, append);
      } else {
        setText(element, wanted);
      }
    });
    if (outcome.held) {
      return {
        error:
          `typing into ${describe(element)} submits a form, which was ` +
          "stopped: the user has to fill it in",
      };
    }
    if (outcome.error || outcome.leavesTo) {
      return outcome;
    }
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
          "ignore scripted typing, and then the user has to type it",
      };
    }
    const reads =
      rich || element.value === wanted
        ? null
        : cut(plain(element.value), NAME_LIMIT);
    return { done, reads, ...outcome, changed: true };
  }

  async function select(element, { option, allowed, approved }) {
    if (element.localName !== "select") {
      return {
        error:
          `${describe(element)} is not a plain list: click it, read the ` +
          "page and click the choice",
      };
    }
    if (isSecret(element)) {
      return { error: `${describe(element)} is for the user to fill in` };
    }
    const wanted = squash(option).toLowerCase();
    const choice = [...element.options].find(
      (o) => squash(o.label).toLowerCase() === wanted || o.value === option,
    );
    if (!choice || choice.disabled || isDisabled(element)) {
      return { error: `${describe(element)} has no choice "${option}"` };
    }
    const label = `"${cut(plain(squash(choice.label)), SAID_LIMIT)}"`;
    const said = `choose ${label} in ${describe(element)}`;
    // With a button beside the list, choosing does nothing yet.
    const waits = element.form && defaultButton(element.form);
    if (!waits && SAYS.entry(squash(choice.label)) && approved !== said) {
      return { held: said, why: NAMED };
    }
    const terms = { said, allowed, approved };
    const outcome = await guarded(element, terms, () => {
      element.focus({ preventScroll: true });
      if (element.multiple) {
        choice.selected = true;
      } else {
        element.selectedIndex = choice.index;
      }
      element.dispatchEvent(new Event("input", { bubbles: true }));
      element.dispatchEvent(new Event("change", { bubbles: true }));
    });
    return {
      done: `chose ${label} in ${describe(element)}`,
      ...outcome,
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

  async function scroll(element, { to, allowed }) {
    const scroller = scrollerFor(element);
    const terms = { said: `scroll ${to}`, allowed, brief: true };
    if (to === "here") {
      const outcome = await guarded(element, terms, () =>
        element.scrollIntoView({ block: "center", behavior: "instant" }),
      );
      const done = `scrolled to ${describe(element)}`;
      return { done, ...outcome, changed: true };
    }
    const before = scroller.scrollTop;
    const page = scroller.clientHeight * 0.9;
    const top = {
      up: before - page,
      down: before + page,
      top: 0,
      bottom: scroller.scrollHeight,
    }[to];
    const outcome = await guarded(scroller, terms, () =>
      scroller.scrollTo({ top, behavior: "instant" }),
    );
    const room = scroller.scrollHeight - scroller.clientHeight;
    const share = room > 0 ? Math.round((scroller.scrollTop / room) * 100) : 100;
    return {
      done: `scrolled ${to}, now at ${share}%`,
      ...outcome,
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

  // What a field held when the user was asked about Enter in it.
  const asked = new WeakMap();

  async function pressKey(element, { key, allowed, approved }) {
    if (!Object.hasOwn(KEYS, key)) {
      return { error: `no such key: ${key}` };
    }
    const typed = isTypedIn(element) && !isSecret(element);
    const text = typed ? squash(element.value ?? element.innerText) : "";
    const button =
      key === "Enter" && element.localName === "input" && element.form
        ? defaultButton(element.form)
        : null;
    const shown = plain(text);
    const rest =
      shown.length > NAME_LIMIT
        ? ` (${shown.length} characters, ending in "${shown.slice(-SAID_LIMIT)}")`
        : "";
    const said =
      `press ${key} in ${describe(element)}` +
      (key === "Enter" && text
        ? `, which holds "${cut(shown, NAME_LIMIT)}"${rest}`
        : "") +
      // Enter in a form does what its first button does.
      (button ? `, which presses ${describe(button)}` : "");
    let form = null;
    if (key === "Enter") {
      // Elsewhere Enter is a click by another name, and may reach a field's
      // own handler for sending.
      if (!isTypedIn(element)) {
        return {
          error:
            `${describe(element)} is not a text field: click what you want ` +
            "to press, or name the field",
        };
      }
      const verdict = judgeEnter(element, allowed);
      if (verdict.error) {
        return verdict;
      }
      const { clause, why } = verdict;
      // The panel shows a long text only in part.
      const isSame = approved === said + clause && asked.get(element) === text;
      if (why && !isSame) {
        asked.set(element, text);
        return { held: said + clause, why };
      }
      form = verdict.form;
    }
    const init = {
      key,
      code: key,
      keyCode: KEYS[key],
      which: KEYS[key],
      bubbles: true,
      cancelable: true,
      composed: true,
    };
    const done = `pressed ${key} in ${describe(element)}`;
    const terms = { said, form, allowed, approved };
    const outcome = await guarded(element, terms, () => {
      element.focus?.({ preventScroll: true });
      const goesOn =
        element.dispatchEvent(new KeyboardEvent("keydown", init)) &&
        (key !== "Enter" ||
          element.dispatchEvent(new KeyboardEvent("keypress", init)));
      if (goesOn && key === "Enter" && element.localName === "input") {
        submitFrom(element);
      }
      element.dispatchEvent(new KeyboardEvent("keyup", init));
    });
    return { done, ...outcome };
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

  // Goes to another #fragment of this page, which its script may act on.
  async function goInPage(_element, { url, allowed }) {
    const [page, fragment] = url.split("#");
    if (fragment === undefined || page !== document.URL.split("#")[0]) {
      return { error: "not an address in this page: tabctl page go" };
    }
    const terms = { said: `go to ${url}`, allowed };
    const outcome = await guarded(document.body, terms, () => {
      // Only this part of the address, whatever the rest is by now.
      location.hash = fragment;
    });
    return { done: `went to ${url}`, ...outcome };
  }

  const ACTIONS = {
    click,
    type,
    select,
    scroll,
    press: pressKey,
    resume,
    go: goInPage,
  };
  let acting = false;

  async function act({ kind, ref, ...request }) {
    // One at a time, so that what follows an action is that action's.
    if (acting) {
      return { error: "another action is still running in this tab" };
    }
    // What follows could be either's, and so be stopped or let go wrongly.
    if (!request.approved && isUserAtWork()) {
      return { error: "the user is at work in this page: try again shortly" };
    }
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
    // A question of its own, so that an Allow for a "Send" is not one for
    // this too, nor the other way round.
    const movers = moversIn();
    if (movers.length > 0) {
      const beside = "act in this page, beside a frame that can move the tab";
      if (request.approved !== beside) {
        return { held: beside, why: MOVES, ref: element && refOf(element) };
      }
      movers.forEach((frame) => accepted.add(frame));
      request.approved = null;
    }
    acting = true;
    try {
      const result = await action(element, request);
      // What has the focus now may not have it once the user answers.
      return result.held && element
        ? { ...result, ref: refOf(element) }
        : result;
    } finally {
      acting = false;
    }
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
    check: numbered(check),
    act: numbered(act),
    release,
  };
})();
