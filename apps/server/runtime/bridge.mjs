/** Runs inside the user's app, in the preview only. Reports problems and lets the user point at things. */
export function bridge(hot) {
  if (window.parent === window) return;
  const send = (message) => window.parent.postMessage(message, "*");
  const report = (message) => send({ type: "hewr:error", message: String(message).slice(0, 4000) });

  window.addEventListener("error", (e) => report(e.error?.stack || e.message));
  window.addEventListener("unhandledrejection", (e) => report(e.reason?.stack || e.reason));
  hot?.on("vite:error", (e) => report(`${e.err.message}\n${e.err.id ?? ""}\n${e.err.frame ?? ""}`));
  hot?.on("vite:afterUpdate", () => send({ type: "hewr:clear" }));
  send({ type: "hewr:clear" });

  let box = null;
  let current = null;
  const clean = (text) => (text || "").replace(/\s+/g, " ").trim();
  const nameOf = (el) => {
    const kind =
      { A: "link", BUTTON: "button", IMG: "picture", INPUT: "field", TEXTAREA: "field", SELECT: "choice", LI: "list item", NAV: "menu", FORM: "form", TABLE: "table" }[el.tagName] ??
      (/^H[1-6]$/.test(el.tagName) ? "heading" : /^(P|SPAN|LABEL|STRONG|EM)$/.test(el.tagName) ? "text" : "section");
    const text = clean(el.getAttribute("aria-label") || el.alt || el.placeholder || el.innerText).slice(0, 40);
    return text ? `${kind} “${text}”` : kind;
  };
  const pathOf = (el) => {
    const parts = [];
    for (let node = el; node && node !== document.body && parts.length < 5; node = node.parentElement) {
      const same = [...(node.parentElement?.children ?? [])].filter((n) => n.tagName === node.tagName);
      parts.unshift(node.tagName.toLowerCase() + (same.length > 1 ? `:nth-of-type(${same.indexOf(node) + 1})` : ""));
    }
    return parts.join(" > ");
  };
  const place = (el) => {
    current = el;
    const r = el.getBoundingClientRect();
    Object.assign(box.style, { left: `${r.left - 3}px`, top: `${r.top - 3}px`, width: `${r.width + 6}px`, height: `${r.height + 6}px` });
  };
  const swallow = (e) => {
    e.preventDefault();
    e.stopImmediatePropagation();
  };
  const move = (e) => {
    const el = document.elementFromPoint(e.clientX, e.clientY);
    if (el && el !== current && el !== document.documentElement) place(el);
  };
  const pick = (e) => {
    swallow(e);
    if (!current) return;
    const el = current;
    send({
      type: "hewr:picked",
      label: nameOf(el).slice(0, 120),
      target: `${nameOf(el)}\nElement: ${pathOf(el)}\nClasses: ${el.getAttribute("class") ?? ""}`.slice(0, 1000),
    });
    stop();
  };
  const key = (e) => {
    if (e.key !== "Escape") return;
    swallow(e);
    send({ type: "hewr:cancel" });
    stop();
  };
  const blocked = ["pointerdown", "pointerup", "mousedown", "mouseup"];
  function begin() {
    if (box) return;
    box = document.createElement("div");
    box.style.cssText =
      "position:fixed;z-index:2147483647;pointer-events:none;border:2px solid #1d6b4f;background:rgb(29 107 79/.1);border-radius:4px;transition:all 80ms ease-out";
    document.documentElement.append(box);
    document.documentElement.style.cursor = "crosshair";
    addEventListener("pointermove", move, true);
    addEventListener("click", pick, true);
    addEventListener("keydown", key, true);
    for (const type of blocked) addEventListener(type, swallow, true);
  }
  function stop() {
    box?.remove();
    box = current = null;
    document.documentElement.style.cursor = "";
    removeEventListener("pointermove", move, true);
    removeEventListener("click", pick, true);
    removeEventListener("keydown", key, true);
    for (const type of blocked) removeEventListener(type, swallow, true);
  }
  addEventListener("message", (e) => {
    if (e.source !== window.parent) return;
    if (e.data?.type === "hewr:pick") begin();
    if (e.data?.type === "hewr:pick-stop") stop();
  });
}
