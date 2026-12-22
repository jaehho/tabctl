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
  const VALUE_LIMIT = 2000;
  const OPTIONS_LIMIT = 50;

  // Element names and roles come from the page, and "constructor" is one.
  const lookUp = (table, key) =>
    Object.hasOwn(table, key) ? table[key] : undefined;

  function roleOf(element) {
    const [given] = (element.getAttribute("role") ?? "").trim().split(/\s+/);
    if (given) {
      return NO_ROLE.has(given) ? "" : given.toLowerCase();
    }
    const tag = element.localName;
    if (tag === "input") {
      return lookUp(INPUT_ROLES, element.type) ?? "textbox";
    }
    if (tag === "select") {
      return element.multiple ? "listbox" : "combobox";
    }
    if (tag === "a" || tag === "area") {
      return element.hasAttribute("href") ? "link" : "";
    }
    if (isEditingHost(element)) {
      return "textbox";
    }
    return lookUp(TAG_ROLES, tag) ?? "";
  }

  function isEditingHost(element) {
    return (
      element.isContentEditable === true &&
      !element.parentElement?.isContentEditable
    );
  }

  const squash = (text) => (text ?? "").replace(/\s+/g, " ").trim();

  function contentName(element) {
    const text = squash(element.innerText ?? element.textContent);
    if (text) {
      return text;
    }
    for (const inner of element.querySelectorAll(
      "[aria-label], [alt], [title], svg title",
    )) {
      const name = squash(
        inner.getAttribute("aria-label") ??
          inner.getAttribute("alt") ??
          inner.getAttribute("title") ??
          inner.textContent,
      );
      if (name) {
        return name;
      }
    }
    return "";
  }

  // The name a person would know the element by. It follows the order of
  // the accessible name standard (accname), without its rarer cases.
  function nameOf(element, role = roleOf(element)) {
    const root = element.getRootNode();
    const labelledBy = (element.getAttribute("aria-labelledby") ?? "")
      .split(/\s+/)
      .map((id) => id && squash(root.getElementById?.(id)?.textContent))
      .filter(Boolean)
      .join(" ");
    const isButton = element.localName === "input" && role === "button";
    const name =
      labelledBy ||
      squash(element.getAttribute("aria-label")) ||
      squash([...(element.labels ?? [])].map((l) => l.innerText).join(" ")) ||
      (isButton && (squash(element.value) || element.alt || element.type)) ||
      squash(element.getAttribute("alt")) ||
      (NAMED_BY_CONTENT.has(role) && contentName(element)) ||
      squash(element.getAttribute("title")) ||
      squash(element.getAttribute("placeholder")) ||
      squash(element.getAttribute("aria-placeholder")) ||
      "";
    return name.length > NAME_LIMIT ? `${name.slice(0, NAME_LIMIT)}…` : name;
  }

  const SECRET_AUTOCOMPLETE = /(^|\s)(cc-|one-time-code|(current|new)-password)/;
  const SECRET_NAME = /passw|passcode|(^|[^a-z])(pwd|otp|cvv|cvc|csc)([^a-z]|$)/i;

  // Whether a field holds something that must not leave the page.
  function isSecret(element) {
    if (element.type === "password") {
      passwords.add(element);
    }
    return (
      passwords.has(element) ||
      SECRET_AUTOCOMPLETE.test(element.getAttribute("autocomplete") ?? "") ||
      (element.localName === "input" &&
        (SECRET_NAME.test(element.name) || SECRET_NAME.test(element.id)))
    );
  }

  function describe(element) {
    const role = roleOf(element);
    const name =
      nameOf(element) || (role ? "" : contentName(element).slice(0, NAME_LIMIT));
    const kind = role || element.localName;
    return name ? `${kind} "${name}"` : `${kind} with no name`;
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
      const root = element.openOrClosedShadowRoot;
      const assigned =
        element.localName === "slot" ? element.assignedNodes() : [];
      const children = root
        ? root.childNodes
        : assigned.length > 0
          ? assigned
          : element.childNodes;
      for (const child of children) {
        visit(child, depth, named);
      }
    }

    function visitFrame(element, depth) {
      let inner = null;
      try {
        inner = element.contentDocument;
      } catch {
        // Another site's frame.
      }
      const own =
        inner?.body &&
        [location.origin, "null"].includes(inner.location.origin);
      const src = element.src ? URL.parse(element.src)?.origin : null;
      if (own) {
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
      if (role === "iframe") {
        flush(depth);
        visitFrame(node, depth);
        return;
      }
      const clickable =
        !named &&
        !CONTROLS.has(role) &&
        (node.hasAttribute("onclick") ||
          (node.hasAttribute("tabindex") && node.tabIndex >= 0) ||
          (style.cursor === "pointer" && !hasPointer(node.parentElement)));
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
      const content = squash(node.innerText);
      if (!line.name && clickable && content.length <= NAME_LIMIT) {
        line.name = content || contentName(node);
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
      const said = named || line.name.includes(content);
      visitChildren(node, controls ? depth : depth + 1, said);
      flush(depth + 1);
    }

    if (document.body) {
      visit(document.body, 0, false);
      flush(0);
    }
    return lines;
  }

  function hasPointer(element) {
    return element !== null && getComputedStyle(element).cursor === "pointer";
  }

  function addDetails(line, element, role) {
    if (role === "heading") {
      line.states.push(
        `level ${element.getAttribute("aria-level") ?? element.localName.slice(1)}`,
      );
    }
    if (role === "link" && element.href) {
      const { origin } = location;
      line.url = String(element.href).startsWith(`${origin}/`)
        ? String(element.href).slice(origin.length)
        : String(element.href);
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
    const typed =
      element.localName === "textarea" ||
      (element.localName === "input" &&
        !["checkbox", "radio", "button"].includes(role));
    if (typed && isSecret(element)) {
      line.states.push("secret: its content is not shown");
    } else if (typed) {
      line.value = element.value.slice(0, VALUE_LIMIT);
    } else if (isEditingHost(element)) {
      line.value = squash(element.innerText).slice(0, VALUE_LIMIT);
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
    "cancel (my|your|this|the|subscription|order|booking|plan)|" +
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
  const DELETES_WORD = word(DELETES);
  const SENDS_WORD = word(SENDS);
  const WHOLLY_SENDS = new RegExp(`^(${SENDS})( now)?$`, "iu");
  // Korean joins endings to a word, so these match anywhere.
  const KOREAN =
    /보내기|전송|게시|올리기|공유|초대|구매|주문|결제|구독|송금|예약|확정|승인|삭제|제거|탈퇴/;

  function controlAround(element) {
    return (
      element.closest(
        "button, a[href], input, select, textarea, summary, [role], [onclick]",
      ) ?? element
    );
  }

  function namesOf(element) {
    return [
      nameOf(element),
      contentName(element),
      element.getAttribute("title"),
      element.localName === "input" && element.type !== "text"
        ? element.getAttribute("value")
        : null,
    ]
      .map(squash)
      .filter(Boolean);
  }

  function isPlainLink(element) {
    return (
      element.localName === "a" &&
      !element.hasAttribute("role") &&
      /^https?:/.test(element.href) &&
      !(element.getAttribute("href") ?? "").startsWith("#")
    );
  }

  function isSearch(form) {
    const fields = [...form.elements];
    if (
      form.method !== "get" ||
      fields.some((f) => f.type === "password" || f.type === "file")
    ) {
      return false;
    }
    // A form without a method counts as GET, but so does every form that a
    // script sends, so GET alone does not say that it only searches.
    return (
      form.hasAttribute("action") ||
      form.closest('[role="search"], search') !== null ||
      fields.some(isSearchField)
    );
  }

  function isSearchField(element) {
    return (
      element.type === "search" ||
      element.getAttribute("role") === "searchbox" ||
      element.closest('[role="search"], search') !== null
    );
  }

  const SUBMITS = "it submits a form";

  // Why a click on element waits for the user, or null.
  function reasonForClick(element) {
    const control = controlAround(element);
    const names = namesOf(control);
    const link = isPlainLink(control);
    if (
      names.some(
        (name) =>
          DELETES_WORD.test(name) ||
          KOREAN.test(name) ||
          // "Order history" is a place to go, "Order" may well order.
          (link ? WHOLLY_SENDS : SENDS_WORD).test(name),
      )
    ) {
      return "its name says that it sends, publishes, spends or deletes";
    }
    const submits =
      control.form &&
      (control.type === "submit" || control.type === "image") &&
      ["button", "input"].includes(control.localName);
    if (
      submits &&
      !(isSearch(control.form) && (control.formMethod || "get") === "get")
    ) {
      return SUBMITS;
    }
    return null;
  }

  function reasonForEnter(element) {
    if (isTypedIn(element)) {
      if (element.form && element.localName === "input") {
        return isSearch(element.form) ? null : SUBMITS;
      }
      return isSearchField(element)
        ? null
        : "Enter in a text field often sends it";
    }
    return element === document.body ? null : reasonForClick(element);
  }

  function isTypedIn(element) {
    return (
      element.localName === "textarea" ||
      element.isContentEditable === true ||
      (element.localName === "input" &&
        ["textbox", "searchbox", "combobox"].includes(roleOf(element)))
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
    const look = () =>
      [
        element.checked,
        element.value,
        isTypedIn(element) && element.ownerDocument.activeElement === element,
      ].join();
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

  function contains(outer, inner) {
    for (let node = inner; node; node = node.parentNode ?? node.host) {
      if (node === outer) {
        return true;
      }
    }
    return false;
  }

  // The element to press for `element` and the point to press it at, or
  // why a person could not press it.
  function pressPoint(element) {
    let target = element;
    const label = element.labels?.[0];
    if (["checkbox", "radio"].includes(element.type) && label) {
      const { width, height } = element.getBoundingClientRect();
      const { opacity, visibility } = getComputedStyle(element);
      if (!width || !height || opacity === "0" || visibility === "hidden") {
        target = label;
      }
    }
    const view = target.ownerDocument.defaultView;
    target.scrollIntoView({ block: "nearest", behavior: "instant" });
    const box = target.getBoundingClientRect();
    if (!box.width || !box.height || !target.checkVisibility()) {
      return { error: `${describe(element)} is not visible` };
    }
    const x = Math.min(box.left + box.width / 2, view.innerWidth - 1);
    const y = Math.min(box.top + box.height / 2, view.innerHeight - 1);
    const hit = deepElementAt(view, x, y);
    if (hit && !contains(target, hit) && !contains(hit, target)) {
      return {
        error:
          `${describe(element)} is covered by ` +
          `${describe(controlAround(hit))}: close or move that first`,
      };
    }
    return { target: hit && contains(target, hit) ? hit : target, x, y };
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

  function linkOf(element) {
    return element.closest("a[href], area[href]");
  }

  async function click(element, { allowed, approved }) {
    if (isDisabled(element)) {
      return { error: `${describe(element)} is disabled` };
    }
    if (element.type === "file") {
      return { error: "choosing files is left to the user" };
    }
    const point = pressPoint(element);
    if (point.error) {
      return point;
    }
    const link = linkOf(point.target);
    if (link && !/^(https?|javascript):/.test(link.href)) {
      return { error: `the link leads out of the page, to ${link.href}` };
    }
    if (link && /^https?:/.test(link.href)) {
      if (link.target && !["_self", "_top", "_parent"].includes(link.target)) {
        return {
          error:
            "the link opens a new tab, which would not be handed over; in " +
            `this tab: tabctl page go '${link.href}'`,
        };
      }
      if (!allowed.includes(new URL(link.href).origin)) {
        return { leavesTo: link.href };
      }
    }
    const said = `click ${describe(element)}`;
    const why = reasonForClick(element) ?? reasonForClick(point.target);
    if (why && approved !== said) {
      return { held: said, why };
    }
    const changed = await watching(element, () => press(point));
    return { done: `clicked ${describe(element)}`, changed };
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
    await pause(NOTICE_MS);
  }

  async function type(element, { text, append }) {
    if (!isTypedIn(element) && roleOf(element) !== "spinbutton") {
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
    if (element.isContentEditable) {
      await setRichText(element, text, append);
      if (!squash(element.innerText).includes(squash(text))) {
        return {
          error:
            `${describe(element)} did not take the text: some editors ` +
            "ignore scripted typing, and then the user has to type it",
        };
      }
      return { done, changed: true };
    }
    const wanted = append ? element.value + text : text;
    setText(element, wanted);
    await pause(NOTICE_MS);
    if (element.value === "" && wanted !== "") {
      return { error: `${describe(element)} did not take the text` };
    }
    const reads = element.value === wanted ? null : element.value;
    return { done, changed: true, reads };
  }

  function select(element, { option }) {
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
      return { error: `${describe(element)} has no choice "${option}"` };
    }
    element.focus({ preventScroll: true });
    if (element.multiple) {
      choice.selected = true;
    } else {
      element.selectedIndex = choice.index;
    }
    element.dispatchEvent(new Event("input", { bubbles: true }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
    return {
      done: `chose "${squash(choice.label)}" in ${describe(element)}`,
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
    const page = document.scrollingElement;
    if (element || page.scrollHeight > page.clientHeight + 1) {
      return page;
    }
    const area = (e) => e.clientWidth * e.clientHeight;
    return [...document.querySelectorAll("*")]
      .filter(canScroll)
      .reduce((best, e) => (area(e) > area(best) ? e : best), page);
  }

  function scroll(element, { to }) {
    if (to === "here") {
      element.scrollIntoView({ block: "center", behavior: "instant" });
      return { done: `scrolled to ${describe(element)}`, changed: true };
    }
    const scroller = scrollerFor(element);
    const before = scroller.scrollTop;
    const page = scroller.clientHeight * 0.9;
    const top = {
      up: before - page,
      down: before + page,
      top: 0,
      bottom: scroller.scrollHeight,
    }[to];
    scroller.scrollTo({ top, behavior: "instant" });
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

  async function pressKey(given, { key, approved }) {
    const element = given ?? document.activeElement ?? document.body;
    const said = `press ${key} in ${describe(element)}`;
    const why = key === "Enter" ? reasonForEnter(element) : null;
    if (why && approved !== said) {
      return { held: said, why };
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
    const changed = await watching(element, () => {
      element.focus?.({ preventScroll: true });
      const go =
        element.dispatchEvent(new KeyboardEvent("keydown", init)) &&
        (key !== "Enter" ||
          element.dispatchEvent(new KeyboardEvent("keypress", init)));
      if (go && key === "Enter") {
        // What Firefox itself does for a real Enter.
        if (element.localName === "input" && isTypedIn(element)) {
          submitFrom(element);
        } else if (!isTypedIn(element) && element !== document.body) {
          element.click();
        }
      }
      element.dispatchEvent(new KeyboardEvent("keyup", init));
    });
    return { done: `pressed ${key} in ${describe(element)}`, changed };
  }

  function submitFrom(field) {
    const { form } = field;
    if (!form) {
      return;
    }
    const button = [...form.elements].find(
      (e) => e.type === "submit" || e.type === "image",
    );
    if (button) {
      button.click();
    } else {
      form.requestSubmit();
    }
  }

  const ACTIONS = { click, type, select, scroll, press: pressKey };

  function act({ kind, ref, ...request }) {
    const element = ref ? resolve(ref) : null;
    if (ref && !element) {
      return {
        error: `no element ${ref} on the page now: read the page again`,
      };
    }
    const action = lookUp(ACTIONS, kind);
    return action
      ? action(element, request)
      : { error: `unknown action: ${kind}` };
  }

  // Each call says from which number new references may go on, and
  // answers with the number it left off at.
  const numbered = (call) => async (given) => {
    nextRef = Math.max(nextRef, given.nextRef);
    for (const field of document.querySelectorAll('input[type="password"]')) {
      passwords.add(field);
    }
    try {
      return { ...(await call(given)), nextRef };
    } catch (error) {
      return { error: `tabctl failed in the page: ${error.message}`, nextRef };
    }
  };

  return { read: numbered(read), check: numbered(check), act: numbered(act) };
})();
