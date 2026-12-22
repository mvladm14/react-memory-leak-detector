// What the page can observe of the functions attribution patches. Run once
// with the native functions and once patched, owned by a component or not: the
// logs must be the same (attribution-transparency.test.js; the e2e suite runs
// it in real browsers).
//
// `own(fn)` runs fn as a component's code does. `inBrowser` adds what jsdom and
// Node do differently. Only standard globals are
// used, and the function is self-contained, so Playwright can send it to a page.

module.exports = async function registrationBehavior(own, { inBrowser = false } = {}) {
  const log = [];
  const note = (...args) => log.push(args.map(String).join(" "));
  const attempt = (name, fn) => {
    try {
      note(name, "returned", fn());
    } catch (err) {
      note(name, "threw", err.name);
    }
  };
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const fire = (target, type) => target.dispatchEvent(new Event(type, { bubbles: true }));
  const section = async (name, fn) => {
    note("#", name);
    await fn();
  };

  // ── Listeners ──
  await section("the same listener twice is one", () => {
    const t = new EventTarget();
    const f = () => note("f");
    own(() => {
      t.addEventListener("x", f);
      t.addEventListener("x", f);
      t.addEventListener("x", f, { capture: false, passive: true });
    });
    t.addEventListener("x", f);
    fire(t, "x");
    t.removeEventListener("x", f);
    fire(t, "x");
  });
  await section("added by the app, then by a component", () => {
    const t = new EventTarget();
    const f = () => note("f");
    t.addEventListener("x", f);
    own(() => t.addEventListener("x", f));
    fire(t, "x");
    t.removeEventListener("x", f);
    fire(t, "x");
  });
  await section("capture is part of the identity", () => {
    const t = document.createElement("div");
    const f = (e) => note("f", e.eventPhase);
    own(() => {
      t.addEventListener("x", f, true);
      t.addEventListener("x", f, { capture: false });
    });
    fire(t, "x");
    t.removeEventListener("x", f);
    fire(t, "x");
    t.removeEventListener("x", f, { capture: true, once: true });
    fire(t, "x");
  });
  await section("one callback on two targets and two types", () => {
    const a = new EventTarget();
    const b = new EventTarget();
    const f = (e) => note("f", e.type, e.currentTarget === a ? "a" : "b");
    own(() => [a, b].forEach((t) => ["x", "y"].forEach((type) => t.addEventListener(type, f))));
    a.removeEventListener("x", f);
    [a, b].forEach((t) => ["x", "y"].forEach((type) => fire(t, type)));
  });
  await section("once, and adding again from inside", () => {
    const t = new EventTarget();
    let left = 2;
    const f = () => {
      note("f");
      if (left-- > 0) t.addEventListener("x", f, { once: true });
    };
    own(() => t.addEventListener("x", f, { once: true }));
    for (let i = 0; i < 5; i++) fire(t, "x");
  });
  await section("signal", () => {
    const t = new EventTarget();
    const f = () => note("f");
    const c = new AbortController();
    own(() => t.addEventListener("x", f, { signal: c.signal }));
    fire(t, "x");
    c.abort();
    fire(t, "x");
    own(() => t.addEventListener("x", f, { signal: c.signal })); // aborted: ignored
    fire(t, "x");
    const c2 = new AbortController();
    own(() => t.addEventListener("x", f, { signal: c2.signal }));
    fire(t, "x");
    t.removeEventListener("x", f);
    own(() => t.addEventListener("x", f));
    c2.abort(); // belongs to the removed one
    fire(t, "x");
    attempt("bad signal", () => own(() => t.addEventListener("y", f, { signal: {} })));
  });
  await section("order, removal and stopping during dispatch", () => {
    const t = new EventTarget();
    const c = () => note("c");
    own(() => {
      t.addEventListener("x", () => note("a"));
      t.addEventListener("x", () => {
        note("b");
        t.removeEventListener("x", c);
      });
      t.addEventListener("x", c);
      t.addEventListener("x", (e) => {
        note("d");
        e.stopImmediatePropagation();
      });
      t.addEventListener("x", () => note("e"));
    });
    fire(t, "x");
  });
  await section("objects with handleEvent, looked up late", () => {
    const t = new EventTarget();
    const o = { handleEvent() { note("first", this === o); } };
    own(() => t.addEventListener("x", o));
    fire(t, "x");
    o.handleEvent = function () { note("second", this === o); };
    fire(t, "x");
    t.removeEventListener("x", o);
    fire(t, "x");
  });
  await section("this, arguments, return value", () => {
    const t = document.createElement("p");
    attempt("add", () =>
      own(() => t.addEventListener("x", function (...args) { note(this === t, args.length, args[0].type); })));
    fire(t, "x");
    attempt("remove", () => t.removeEventListener("x", () => {}));
    attempt("null callback", () => own(() => t.addEventListener("x", null)));
    attempt("no callback", () => own(() => t.addEventListener("x")));
    attempt("number callback", () => own(() => t.addEventListener("x", 5)));
    attempt("not a target", () => own(() => EventTarget.prototype.addEventListener.call({}, "x", () => {})));
    attempt("type is coerced", () => own(() => {
      t.addEventListener(12, () => note("12"));
      fire(t, "12");
    }));
  });
  await section("called without a receiver: window", () => {
    const { addEventListener: add, removeEventListener: remove } = window;
    const f = () => note("f");
    own(() => add("bare", f));
    fire(window, "bare");
    remove("bare", f);
    fire(window, "bare");
  });
  // Inputs named like a form's own properties replace them.
  await section("a form whose inputs shadow its methods", () => {
    const form = document.createElement("form");
    for (const name of ["id", "getAttribute", "localName", "isConnected", "constructor"]) {
      const input = document.createElement("input");
      input.name = name;
      form.append(input);
    }
    document.body.append(form);
    attempt("add", () => own(() => form.addEventListener("x", () => note("called"))));
    attempt("observe", () => own(() => new MutationObserver(() => {}).observe(form, { childList: true })));
    fire(form, "x");
    form.remove();
  });
  await section("options are read as before", () => {
    const t = new EventTarget();
    let read = false;
    own(() => t.addEventListener("x", () => {}, Object.defineProperty({}, "passive", { get() { read = true; return false; } })));
    note("passive read", read);
  });
  await section("a listener that throws", () => {
    const t = new EventTarget();
    const messages = [];
    const onError = (e) => { messages.push(e.message.includes("expected")); e.preventDefault(); };
    window.addEventListener("error", onError);
    own(() => {
      t.addEventListener("x", () => { throw new Error("expected"); });
      t.addEventListener("x", () => note("next one runs"));
    });
    attempt("dispatch", () => fire(t, "x"));
    window.removeEventListener("error", onError);
    note("reported", messages);
  });

  // ── Timers ──
  await section("timers", async () => {
    // Until they have all run, not for a while: the event loop may be held up.
    await new Promise((resolve) => own(() => {
      setTimeout(function (...args) { note("timeout", this === window, args); }, 1, "a", 2);
      clearTimeout(setTimeout(() => note("never"), 1));
      clearInterval(setTimeout(() => note("never"), 1));
      clearTimeout(String(setTimeout(() => note("never"), 1)));
      clearTimeout(undefined);
      clearTimeout(123456789);
      let n = 0;
      const id = setInterval(() => { note("interval", ++n); if (n === 3) { clearInterval(id); resolve(); } }, 1);
      note(typeof id);
    }));
    await wait(5);
    attempt("no arguments", () => typeof own(() => setTimeout()));
  });
  await section("frames", async () => {
    await new Promise((resolve) => own(() => {
      cancelAnimationFrame(requestAnimationFrame(() => note("never")));
      requestAnimationFrame((time) => { note("frame", typeof time); resolve(); });
    }));
  });

  // ── Promises ──
  await section("then, catch, finally", async () => {
    const boom = new Error("expected");
    await own(() => Promise.resolve(1).then((v) => note("then", v)));
    await own(() => Promise.resolve(2).then(undefined, () => note("never")).then((v) => note("passed through", v)));
    await own(() => Promise.resolve(3).then(5, "x").then((v) => note("ignored", v)));
    await own(() => Promise.reject(boom).then(() => note("never")).catch((e) => note("caught", e === boom)));
    await own(() => Promise.resolve(4).finally((...a) => note("finally", a.length)).then((v) => note("kept", v)));
    await own(() => Promise.resolve().then(() => { throw boom; })).catch((e) => note("thrown", e === boom));
    await own(() => Promise.resolve().then(() => Promise.resolve(5))).then((v) => note("adopted", v));
    attempt("not a promise", () => own(() => Promise.prototype.then.call({}, () => {})));
    class Sub extends Promise {}
    const sub = own(() => Sub.resolve(1).then(() => {}));
    note("subclass", sub instanceof Sub);
    note("all", await own(() => Promise.all([1, Promise.resolve(2)])));
  });
  if (inBrowser) await section("an unhandled rejection still is", async () => {
    const seen = [];
    const f = (e) => { seen.push(e.reason && e.reason.message); e.preventDefault(); };
    window.addEventListener("unhandledrejection", f);
    own(() => { Promise.reject(new Error("expected")).then(() => {}); });
    await wait(30);
    window.removeEventListener("unhandledrejection", f);
    note(seen);
  });
  await section("order of microtasks", async () => {
    own(() => {
      Promise.resolve().then(() => note(1)).then(() => note(4)).then(() => note(6));
      Promise.resolve().then(() => note(2)).then(() => note(5));
      queueMicrotask(() => note(3));
    });
    await wait(5);
  });

  // ── Observers ──
  for (const name of ["MutationObserver", "ResizeObserver", "IntersectionObserver", "PerformanceObserver"]) {
    const Observer = window[name];
    if (!Observer) continue;
    await section(name, () => {
      const o = own(() => new Observer(() => {}));
      note(o instanceof Observer, Object.prototype.toString.call(o), Observer.name, Observer.length);
      class Sub extends Observer {}
      const s = own(() => new Sub(() => {}));
      note(s instanceof Sub, s instanceof Observer);
      attempt("without new", () => own(() => Observer(() => {})));
      attempt("without callback", () => own(() => typeof new Observer()));
      attempt("bad target", () => own(() => o.observe(5)));
      attempt("disconnect", () => o.disconnect());
    });
  }
  await section("a mutation is delivered", async () => {
    const el = document.createElement("div");
    const o = own(() => new MutationObserver(function (records, self) { note(records.length, this === o, self === o); }));
    own(() => o.observe(el, { childList: true }));
    el.append("x");
    await wait(5);
    o.disconnect();
    el.append("y");
    await wait(5);
  });

  // ── The functions themselves ──
  await section("names and lengths", () => {
    [setTimeout, setInterval, clearTimeout, clearInterval, requestAnimationFrame, cancelAnimationFrame,
      EventTarget.prototype.addEventListener, EventTarget.prototype.removeEventListener, Promise.prototype.then,
    ].forEach((f) => note(f.name, f.length));
  });
  return log;
};
