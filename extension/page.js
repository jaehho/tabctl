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
  const VALUE_LIMIT = 2000;
  const OPTIONS_LIMIT = 50;

  // Element names and roles come from the page, and "constructor" is one.
  const lookUp = (table, key) =>
    Object.hasOwn(table, key) ? table[key] : undefined;

  function roleOf(element) {
    const [given] = (element.getAttribute("role") ?? "").trim().split(/\s+/);
    if (/^[a-z-]+$/i.test(given)) {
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
      return addressOf(element) === null ? "" : "link";
    }
    if (isEditingHost(element)) {
      return "textbox";
    }
    return lookUp(TAG_ROLES, tag) ?? "";
  }

  // Where a link leads, null when it is none. In an SVG `href` is an object
  // and may be written xlink:href.
  function addressOf(link) {
    const given =
      link.getAttribute("href") ??
      link.getAttributeNS("http://www.w3.org/1999/xlink", "href");
    return given === null
      ? null
      : (URL.parse(given, link.baseURI)?.href ?? given);
  }

  function linkAmong(elements) {
    return elements.find(
      (e) => ["a", "area"].includes(e.localName) && addressOf(e) !== null,
    );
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

  // Without the half of a character that a cut may leave.
  const cut = (text, limit) =>
    text.length > limit
      ? `${text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "")}…`
      : text;
  const squash = (text) => (text ?? "").replace(/\s+/g, " ").trim();

  // What an element says, with what a page's own component is given to show
  // in it (its slots), which innerText leaves out.
  function textIn(element) {
    const slots = [...element.querySelectorAll("slot")];
    if (element.localName === "slot") {
      slots.push(element);
    }
    const given = slots
      .flatMap((slot) => slot.assignedNodes({ flatten: true }))
      .map((node) => node.innerText ?? node.textContent);
    return squash([element.innerText ?? element.textContent, ...given].join(" "));
  }

  function contentName(element) {
    const text = textIn(element);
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
    const isButton = element.localName === "input" && isPressed(element);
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
    return cut(name, NAME_LIMIT);
  }

  // Whether a field's value is its label, not something typed in.
  function isPressed({ type }) {
    return ["button", "submit", "reset", "image"].includes(type);
  }

  const SECRET_AUTOCOMPLETE =
    /(^|\s)(cc-|one-time-code|(current|new)-password)/i;
  // Matched against a field's name, id and label, as separate words.
  const SECRET_NAME = new RegExp(
    "passw|passcode|passphrase|" +
      "\\b(pwd|pin|t?otp|2 ?fa|mfa|cvv|cvc|csc|" +
      "((credit|debit) ?)?(card|cc) ?(number|num|no|nr)|" +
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
    if (element.type === "password") {
      passwords.add(element);
    }
    return (
      passwords.has(element) ||
      SECRET_AUTOCOMPLETE.test(element.getAttribute("autocomplete") ?? "") ||
      (["input", "select"].includes(element.localName) &&
        !isPressed(element) &&
        [element.name, element.id, nameOf(element)].some((name) =>
          SECRET_NAME.test(inWords(name)),
        ))
    );
  }

  function describe(element) {
    const role = roleOf(element);
    const name =
      nameOf(element) || (role ? "" : contentName(element));
    const kind = role || element.localName;
    // Shorter than in the page's text, since this is said outside it.
    return name
      ? `${kind} "${cut(name, SAID_LIMIT)}"`
      : `${kind} with no name`;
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
      const content = textIn(node);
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
      const said = named || (content !== "" && line.name.includes(content));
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
    if (holds && isSecret(element)) {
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
  const SHORT_NAME = 40;
  const WHOLLY_SENDS = new RegExp(`^(${SENDS})( now)?$`, "iu");
  // Korean joins endings to a word, so these match anywhere.
  const KOREAN =
    /보내기|전송|게시|올리기|공유|초대|구매|주문|결제|구독|송금|예약|확정|승인|삭제|제거|탈퇴/;

  // element and everything a click on it reaches, outwards, through the
  // shadow roots and slots that a page's own components are made of.
  function reachedFrom(element) {
    const reached = [];
    for (let node = element; node; ) {
      reached.push(node);
      if (node.localName === "label" && node.control) {
        reached.push(node.control);
      }
      node =
        node.openOrClosedAssignedSlot ??
        node.assignedSlot ??
        node.parentElement ??
        node.getRootNode().host;
    }
    return reached;
  }

  function isPlainLink(element) {
    return (
      element.localName === "a" &&
      !element.hasAttribute("role") &&
      /^https?:/.test(addressOf(element)) &&
      !element.getAttribute("href")?.startsWith("#")
    );
  }

  // Whether an element's name says that it sends, spends or deletes. One
  // that only lies around the element aimed at counts if it is pressed too:
  // a dialog or a menu may say "Delete" and hold a "Cancel".
  function isNamedToAct(element, aimedAt) {
    const role = roleOf(element);
    const control =
      CONTROLS.has(role) || ["button", "summary"].includes(element.localName);
    if (element !== aimedAt && !control) {
      const pressed = !role && references.has(element);
      if (!pressed || contentName(element).length > SHORT_NAME) {
        return false;
      }
    }
    const names = [
      nameOf(element),
      element.getAttribute("aria-label"),
      element.getAttribute("title"),
    ];
    if (element.localName === "input" && isPressed(element)) {
      names.push(element.value);
    }
    if (!isTypedIn(element) && element.localName !== "select") {
      names.push(contentName(element));
    }
    const link = isPlainLink(element);
    return names.map(squash).some(
      (name) =>
        DELETES_WORD.test(name) ||
        KOREAN.test(name) ||
        // "Order history" is a place to go, "Order" may well order.
        (link ? WHOLLY_SENDS : SENDS_WORD).test(name),
    );
  }

  function isSubmitter(element) {
    return (
      ["button", "input"].includes(element.localName) &&
      ["submit", "image"].includes(element.type) &&
      element.form !== null
    );
  }

  function isSearch(form) {
    const fields = [...form.elements];
    if (fields.some((f) => f.type === "password" || f.type === "file")) {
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

  // What submitting form by submitter needs: null when nothing, {error}
  // when it cannot be done here, else {origin, clause, why}, where clause
  // tells the user where the form goes.
  function judgeSubmit(form, submitter, allowed) {
    const given = (name) =>
      submitter?.getAttribute(`form${name}`) ?? form.getAttribute(name) ?? "";
    const method = given("method").toLowerCase();
    if (method === "dialog") {
      // It goes nowhere, but its script may send what is filled in.
      return [...form.elements].every(isPressed)
        ? null
        : {
            origin: location.origin,
            clause: ", which submits a form",
            why: "it submits a form",
          };
    }
    if (!staysInTab(form, given("target"))) {
      return {
        error:
          "the form opens a new tab, which would not be handed over: the " +
          "user has to submit it",
      };
    }
    const to = URL.parse(given("action") || document.URL, form.baseURI);
    const origin = to?.origin ?? "an unknown address";
    const place = origin === location.origin ? "" : ` to ${origin}`;
    const clause = `, which submits a form${place}`;
    if (!allowed.includes(origin)) {
      const why = `the user has not allowed ${origin} in this tab`;
      return { origin, clause, why };
    }
    if (method !== "post" && isSearch(form)) {
      return null;
    }
    return { origin, clause, why: "it submits a form" };
  }

  const NAMED = "its name says that it sends, publishes, spends or deletes";

  // What a click aimed at an element that lands on `hit` needs: {error}, or {clause, why},
  // with why null when it needs nothing.
  function judgeClick(aimedAt, hit, allowed) {
    const reached = reachedFrom(hit);
    const submitter = reached.find(isSubmitter);
    const submit =
      submitter && judgeSubmit(submitter.form, submitter, allowed);
    if (submit?.error) {
      return submit;
    }
    const named = [aimedAt, ...reached].some((e) => isNamedToAct(e, aimedAt));
    return {
      clause: submit?.clause ?? "",
      why: submit?.why ?? (named ? NAMED : null),
    };
  }

  // The same for Enter in a text field.
  function judgeEnter(field, allowed) {
    const { form } = field;
    if (field.localName === "input" && form) {
      const button = defaultButton(form);
      const submit = judgeSubmit(form, button, allowed);
      if (submit) {
        return submit;
      }
      return { clause: "", why: button && isNamedToAct(button, button) ? NAMED : null };
    }
    return {
      clause: "",
      why: isSearchField(field) ? null : "Enter in a text field often sends it",
    };
  }

  // The button that Enter in one of form's fields presses.
  function defaultButton(form) {
    return [...form.elements].find(isSubmitter) ?? null;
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

  // Does `action`, which `said` describes, and returns {changed}; or
  // {held} or {error} when it set off a submit that needs the user, which
  // is then stopped. It catches what the judges above cannot foresee, a
  // script of the page that submits a form, except by form.submit(), which
  // tells nobody, or later than NOTICE_MS.
  async function guarded(element, said, { allowed, approved }, action) {
    let stopped = null;
    const onSubmit = (event) => {
      const verdict = judgeSubmit(event.target, event.submitter, allowed);
      if (
        !verdict ||
        (!verdict.error && approved === said + verdict.clause) ||
        (approved === said && verdict.origin === location.origin)
      ) {
        return;
      }
      event.preventDefault();
      event.stopImmediatePropagation();
      if (stopped) {
        return;
      }
      if (verdict.error) {
        stopped = verdict;
        return;
      }
      stopped = { held: said + verdict.clause, why: verdict.why };
      stoppedSubmit = {
        said,
        held: stopped.held,
        form: event.target,
        submitter: event.submitter,
      };
    };
    // A submit is not heard outside the shadow root it happens in.
    const roots = reachedFrom(element).map((e) => e.getRootNode());
    const places = new Set([
      window,
      element.ownerDocument.defaultView,
      ...roots.filter((root) => root.host),
    ]);
    for (const place of places) {
      place.addEventListener("submit", onSubmit, true);
    }
    const changed = await watching(element, action);
    for (const place of places) {
      place.removeEventListener("submit", onSubmit, true);
    }
    return stopped ?? { changed };
  }

  // The submit that guarded stopped last: {said, held, form, submitter}.
  let stoppedSubmit = null;

  // Lets the stopped submit go on, once the user has allowed it as it was
  // told to them. The page's own handler ran when it was stopped, and must
  // not run twice.
  async function resumeSubmit({ said, form, submitter }, terms) {
    const outcome = await guarded(form, said, terms, () =>
      form.requestSubmit(submitter?.form === form ? submitter : null),
    );
    return { done: `did: ${terms.approved}`, ...outcome };
  }

  // Whether the user has allowed `said`, with where it submits a form to.
  // One that the page's script submits is known only after a first try, so
  // approved may then say more than what is foreseen.
  function isApproved(approved, said, clause) {
    return (
      approved === said + clause ||
      (clause === "" && approved?.startsWith(`${said}, which submits a form`))
    );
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
          `${describe(hit.closest("button, a[href], [role]") ?? hit)}: close or move that first`,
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
    const link = linkAmong(reached);
    const address = link ? addressOf(link) : null;
    if (link && !/^(https?|javascript):/.test(address)) {
      return { error: `the link leads out of the page, to ${address}` };
    }
    if (link && /^https?:/.test(address)) {
      if (!staysInTab(link, link.getAttribute("target"))) {
        return {
          error:
            "the link opens a new tab, which would not be handed over; in " +
            `this tab: tabctl page go '${address}'`,
        };
      }
      if (!allowed.includes(new URL(address).origin)) {
        return { leavesTo: address };
      }
    }
    const said = `click ${describe(element)}`;
    const { error, clause, why } = judgeClick(element, point.target, allowed);
    if (error) {
      return { error };
    }
    if (why && !isApproved(approved, said, clause)) {
      return { held: said + clause, why };
    }
    const terms = { allowed, approved };
    const outcome = await guarded(element, said, terms, () => press(point));
    const role = roleOf(element);
    const now = ["checkbox", "radio", "switch"].includes(role)
      ? `, now ${statesOf(element, role)[0]}`
      : "";
    return { done: `clicked ${describe(element)}${now}`, ...outcome };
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
    // Typing in one is never approved: a page that submits on it would
    // submit half-filled forms.
    const outcome = await guarded(element, "", { allowed }, () =>
      setText(element, wanted),
    );
    if (outcome.held || outcome.error) {
      return {
        error:
          `typing into ${describe(element)} submits a form, which was ` +
          "stopped: the user has to fill it in",
      };
    }
    if (element.value === "" && wanted !== "") {
      return { error: `${describe(element)} did not take the text` };
    }
    const reads = element.value === wanted ? null : element.value;
    return { done, changed: true, reads };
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
    const label = `"${cut(squash(choice.label), SAID_LIMIT)}"`;
    const said = `choose ${label} in ${describe(element)}`;
    const terms = { allowed, approved };
    const outcome = await guarded(element, said, terms, () => {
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

  async function pressKey(given, { key, allowed, approved }) {
    if (!Object.hasOwn(KEYS, key)) {
      return { error: `no such key: ${key}` };
    }
    const element = given ?? focused();
    const said = `press ${key} in ${describe(element)}`;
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
      const { error, clause, why } = judgeEnter(element, allowed);
      if (error) {
        return { error };
      }
      if (why && !isApproved(approved, said, clause)) {
        return { held: said + clause, why };
      }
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
    const terms = { allowed, approved };
    const outcome = await guarded(element, said, terms, () => {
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
    return { done: `pressed ${key} in ${describe(element)}`, ...outcome };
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

  const ACTIONS = { click, type, select, scroll, press: pressKey };

  function act({ kind, ref, ...request }) {
    const element = ref ? resolve(ref) : null;
    if (ref && !element) {
      return {
        error: `no element ${ref} on the page now: read the page again`,
      };
    }
    const { approved } = request;
    const waiting = stoppedSubmit;
    stoppedSubmit = null;
    if (approved && waiting?.held === approved && waiting.form.isConnected) {
      return resumeSubmit(waiting, request);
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
