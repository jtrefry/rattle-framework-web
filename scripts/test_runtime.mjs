// SPDX-License-Identifier: MIT
//
// Tests the browser runtime in jsdom. Run through scripts/test_runtime.sh.

import { readFileSync } from "node:fs";
import { JSDOM, VirtualConsole } from "jsdom";

// jsdom cannot follow links, which is what links the runtime leaves alone
// should do, so drop its "not implemented" reports.
const quiet = new VirtualConsole();
quiet.sendTo(console, { omitJSDOMErrors: true });
quiet.on("jsdomError", (error) => {
  if (!String(error.message).startsWith("Not implemented")) console.error(error);
});

const source = readFileSync(new URL("../src/runtime.rt", import.meta.url), "utf8");
const runtime = source.slice(source.indexOf('r#"') + 3, source.indexOf('"#;'));

let failures = 0;
async function test(name, body) {
  try {
    await body();
    console.log("ok      " + name);
  } catch (error) {
    failures += 1;
    console.log("FAILED  " + name + ": " + error.message);
  }
}
const check = (condition, message) => {
  if (!condition) throw new Error(message);
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

function browser(body, routes, { trusted = false } = {}) {
  const dom = new JSDOM(`<!DOCTYPE html><html><head><title>One</title></head>${body}</html>`, {
    url: "https://app.test/start",
    runScripts: "outside-only",
    virtualConsole: quiet,
  });
  const { window } = dom;
  const calls = [];
  const scrolls = [];
  window.scrollTo = (...to) => scrolls.push(to);
  window.fetch = async (url, init) => {
    const href = new URL(url, window.location.href).href;
    calls.push({ url: href, init });
    const route = routes[new URL(href).pathname] || ["text/plain", "missing"];
    return new Response(route[1], { headers: { "content-type": route[0] } });
  };
  const created = [];
  if (trusted) {
    window.trustedTypes = {
      createPolicy: (name, rules) => ({ createHTML: (text) => (created.push(name), rules.createHTML(text)) }),
    };
  }
  window.eval(runtime);
  const click = (selector, options = {}) =>
    window.document
      .querySelector(selector)
      .dispatchEvent(new window.MouseEvent("click", Object.assign({ bubbles: true, cancelable: true, button: 0 }, options)));
  return { window, document: window.document, calls, created, scrolls, click };
}

const html = "text/html; charset=utf-8";

await test("data-get swaps the target's content", async () => {
  const page = browser('<body><button data-get="/count" data-target="#out">go</button><div id="out">old</div></body>', {
    "/count": [html, "<b>3</b>"],
  });
  page.click("button");
  await settle();
  check(page.document.querySelector("#out").innerHTML === "<b>3</b>", page.document.body.innerHTML);
  check(page.calls[0].init.headers["X-Rattle"] === "1", "fragment header");
  check(!page.document.querySelector("button").hasAttribute("aria-busy"), "busy cleared");
});

await test("data-swap outer replaces the target", async () => {
  const page = browser('<body><li id="t1" data-post="/tasks/1/done" data-swap="outer">open</li></body>', {
    "/tasks/1/done": [html, '<li id="t1" class="done">done</li>'],
  });
  page.click("#t1");
  await settle();
  check(page.document.querySelector("#t1").className === "done", page.document.body.innerHTML);
  check(page.calls[0].init.method === "POST", "method");
});

await test("forms with data-target post URL-encoded fields", async () => {
  const page = browser(
    '<body><form method="post" action="/tasks" data-target="#list"><input name="title" value="Ship it &amp; more"><button>Add</button></form><ul id="list"></ul></body>',
    { "/tasks": [html, "<li>Ship it</li>"] },
  );
  page.document.querySelector("form").dispatchEvent(new page.window.Event("submit", { bubbles: true, cancelable: true }));
  await settle();
  check(page.document.querySelector("#list").innerHTML === "<li>Ship it</li>", "swapped");
  check(String(page.calls[0].init.body) === "title=Ship+it+%26+more", String(page.calls[0].init.body));
});

await test("the button that sends a form adds its value, and may have its own address and method", async () => {
  const page = browser(
    '<body><form method="post" action="/tasks" data-target="#list"><input name="title" value="Ship it"><button name="then" value="stay">Add</button><button id="find" name="then" value="look" formaction="/find" formmethod="get">Find</button></form><ul id="list"></ul></body>',
    { "/tasks": [html, "<li>Added</li>"], "/find": [html, "<li>Found</li>"] },
  );
  page.click("button");
  await settle();
  check(page.document.querySelector("#list").innerHTML === "<li>Added</li>", page.document.body.innerHTML);
  check(String(page.calls[0].init.body) === "title=Ship+it&then=stay", String(page.calls[0].init.body));
  page.click("#find");
  await settle();
  check(page.document.querySelector("#list").innerHTML === "<li>Found</li>", page.document.body.innerHTML);
  check(page.calls[1].init.method === "GET", page.calls[1].init.method);
  check(page.calls[1].url === "https://app.test/find?title=Ship+it&then=look", page.calls[1].url);
});

await test("boosted links swap the body, title, and history", async () => {
  const page = browser('<body data-boost><a href="/next">next</a></body>', {
    "/next": [html, "<html><head><title>Two</title></head><body data-boost><p id=two>two</p></body></html>"],
  });
  page.click("a");
  await settle();
  check(page.document.title === "Two", page.document.title);
  check(page.document.querySelector("#two"), "new body");
  check(page.window.location.pathname === "/next", page.window.location.href);
  check(page.calls[0].init.headers["X-Rattle"] === "page", "page header");
});

await test("links that must not be boosted are left alone", async () => {
  const page = browser(
    '<body data-boost><a id=ext href="https://other.test/x">x</a><a id=blank href="/n" target="_blank">n</a><a id=dl href="/f" download>f</a><div data-no-boost><a id=no href="/n">n</a></div><a id=mod href="/n">n</a></body>',
    {},
  );
  for (const id of ["#ext", "#blank", "#dl", "#no"]) {
    page.click(id);
  }
  page.click("#mod", { ctrlKey: true });
  await settle();
  check(page.calls.length === 0, JSON.stringify(page.calls.map((call) => call.url)));
});

await test("hover prefetches once and the click reuses it", async () => {
  const page = browser('<body data-boost><a href="/next">next</a></body>', {
    "/next": [html, "<html><head><title>Two</title></head><body></body></html>"],
  });
  const link = page.document.querySelector("a");
  link.dispatchEvent(new page.window.Event("pointerover", { bubbles: true }));
  link.dispatchEvent(new page.window.Event("pointerover", { bubbles: true }));
  page.click("a");
  await settle();
  check(page.calls.length === 1, String(page.calls.length));
  check(page.document.title === "Two", page.document.title);
});

await test("HTML goes through the Trusted Types policy", async () => {
  const page = browser('<body><button data-get="/x" data-target="#out">go</button><div id="out"></div></body>', { "/x": [html, "<i>x</i>"] }, { trusted: true });
  page.click("button");
  await settle();
  check(page.created.length === 1 && page.created[0] === "rattle", JSON.stringify(page.created));
});

await test("a failed fragment raises rattle:error and leaves the page", async () => {
  const page = browser('<body><button data-get="/json" data-target="#out">go</button><div id="out">kept</div></body>', {
    "/json": ["application/json", "{}"],
  });
  let errors = 0;
  page.document.addEventListener("rattle:error", () => (errors += 1));
  page.click("button");
  await settle();
  check(errors === 1, "event");
  check(page.document.querySelector("#out").textContent === "kept", "unchanged");
});

await test("a missing or invalid target raises rattle:error", async () => {
  const page = browser('<body><button id=a data-get="/x" data-target="#gone">a</button><button id=b data-get="/x" data-target="[">b</button></body>', {
    "/x": [html, "x"],
  });
  let errors = 0;
  page.document.addEventListener("rattle:error", () => (errors += 1));
  page.click("#a");
  page.click("#b");
  await settle();
  check(errors === 2, String(errors));
});

await test("islands swapped in by the runtime come to life", async () => {
  const page = browser('<body><button data-get="/panel" data-target="#out">go</button><div id="out"></div></body>', {
    "/panel": [html, '<task-count data-props="{&quot;open&quot;:3}"><p>3 open</p></task-count>'],
  });
  page.window.eval(`customElements.define("task-count", class extends HTMLElement {
    connectedCallback() {
      const props = JSON.parse(this.dataset.props);
      const button = document.createElement("button");
      button.textContent = props.open + " open, show";
      this.replaceChildren(button);
    }
  });`);
  page.click("button");
  await settle();
  check(page.document.querySelector("task-count button").textContent === "3 open, show", page.document.body.innerHTML);
});

await test("a form with GET puts its fields in the address", async () => {
  const page = browser(
    '<body><form action="/search?old=1" data-target="#out"><input name="q" value="a b&amp;c"></form><div id="out"></div></body>',
    { "/search": [html, "<b>found</b>"] },
  );
  const submit = new page.window.Event("submit", { bubbles: true, cancelable: true });
  page.document.querySelector("form").dispatchEvent(submit);
  check(submit.defaultPrevented, "the browser would load the page as well");
  await settle();
  check(page.calls.length === 1 && page.calls[0].url === "https://app.test/search?q=a+b%26c", JSON.stringify(page.calls));
  check(page.calls[0].init.method === "GET" && page.calls[0].init.body === null, "no body");
  check(page.document.querySelector("#out").innerHTML === "<b>found</b>", "swapped");
});

await test("a form without data-target is left to the browser", async () => {
  const page = browser('<body data-boost><form method="post" action="/save"></form></body>', {});
  const submit = new page.window.Event("submit", { bubbles: true, cancelable: true });
  page.document.querySelector("form").dispatchEvent(submit);
  await settle();
  check(!submit.defaultPrevented && page.calls.length === 0, "it was taken over");
});

await test("what the runtime does itself, the browser does not do again", async () => {
  const page = browser('<body data-boost><button data-get="/x">go</button><a href="/next">next</a></body>', { "/x": [html, "x"], "/next": [html, "<body></body>"] });
  for (const selector of ["button", "a"]) {
    const click = new page.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
    page.document.querySelector(selector).dispatchEvent(click);
    check(click.defaultPrevented, selector);
  }
  await settle();
});

await test("a click with a key or another button is the browser's", async () => {
  const page = browser('<body data-boost><button data-get="/x">go</button><a href="/n">n</a></body>', {});
  for (const how of [{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }]) {
    page.click("a", how);
    page.click("button", how);
  }
  page.document.querySelector("a").addEventListener("click", (event) => event.preventDefault());
  page.click("a");
  await settle();
  check(page.calls.length === 0, JSON.stringify(page.calls.map((call) => call.url)));
});

await test("an element is busy while it waits", async () => {
  const page = browser('<body><button data-get="/x" data-target="#out">go</button><div id="out"></div></body>', { "/x": [html, "x"] });
  page.click("button");
  check(page.document.querySelector("button").getAttribute("aria-busy") === "true", "not busy");
  await settle();
  check(!page.document.querySelector("button").hasAttribute("aria-busy"), "still busy");
});

await test("going back shows the page before, and adds nothing to the history", async () => {
  const page = browser('<body data-boost><p id=one>one</p><a href="/next">next</a></body>', {
    "/start": [html, "<html><head><title>One</title></head><body data-boost><p id=one>one</p></body></html>"],
    "/next": [html, "<html><head><title>Two</title></head><body data-boost><p id=two>two</p></body></html>"],
  });
  page.click("a");
  await settle();
  check(page.window.history.length === 2 && page.scrolls.length === 1, "one step, and up to the top");
  check(JSON.stringify(page.scrolls[0]) === "[0,0]", JSON.stringify(page.scrolls));
  page.window.history.back();
  await settle();
  await settle();
  check(page.document.querySelector("#one") && page.document.title === "One", page.document.body.innerHTML);
  check(page.window.history.length === 2 && page.scrolls.length === 1, "no new step, and no jump");
});

await test("a step within the page loads nothing", async () => {
  const page = browser('<body data-boost><a href="#part">part</a><input id=text><p id=part>part</p></body>', { "/start": [html, "<body>again</body>"] });
  page.document.querySelector("#text").value = "half written";
  page.click("a");
  page.window.location.hash = "#part";
  await settle();
  page.window.history.back();
  await settle();
  await settle();
  check(page.calls.length === 0, "it fetched " + JSON.stringify(page.calls.map((call) => call.url)));
  check(page.document.querySelector("#text")?.value === "half written", "what was written is gone");
});

await test("a link to a part of another page goes there", async () => {
  const page = browser('<body data-boost><a href="/next#p%C3%A4rt">next</a></body>', { "/next": [html, "<body><p id=other></p><p id=p\u00e4rt>part</p></body>"] });
  const seen = [];
  page.window.Element.prototype.scrollIntoView = function () { seen.push(this.id); };
  page.click("a");
  await settle();
  check(page.window.location.href === "https://app.test/next#p%C3%A4rt", page.window.location.href);
  check(JSON.stringify(seen) === '["p\u00e4rt"]' && page.scrolls.length === 0, "it went to " + seen);
});

await test("a part whose name is not well encoded does not break the way back", async () => {
  for (const [hash, part] of [["#100%", "100%"], ["#%E4", undefined]]) {
    const page = browser(`<body data-boost><p id=one>one</p><a href="/next${hash}">next</a></body>`, {
      "/start": [html, "<body data-boost><p id=one>one</p></body>"],
      "/next": [html, '<body data-boost><p id="100%">part</p></body>'],
    });
    const seen = [];
    page.window.Element.prototype.scrollIntoView = function () { seen.push(this.id); };
    page.click("a");
    await settle();
    check(page.window.location.hash === hash && seen[0] === part, `${hash}: it went to ${seen}`);
    page.window.history.back();
    await settle();
    await settle();
    check(page.document.querySelector("#one"), `${hash}: ${page.document.body.innerHTML}`);
  }
});

await test("after a redirect, the address is where it led", async () => {
  const page = browser('<body data-boost><a href="/old#part">old</a></body>', { "/old": [html, "<body>moved</body>"] });
  const fetched = page.window.fetch;
  page.window.fetch = async (url, init) => Object.defineProperty(await fetched(url, init), "url", { value: "https://app.test/new" });
  page.click("a");
  await settle();
  check(page.window.location.href === "https://app.test/new#part", page.window.location.href);
});

await test("a page that is not HTML, or cannot be fetched, is left to the browser", async () => {
  for (const route of ["/report", "/down"]) {
    const page = browser(`<body data-boost><a href="${route}">x</a></body>`, { "/report": ["application/pdf", "%PDF"] });
    const fetched = page.window.fetch;
    page.window.fetch = async (url, init) => {
      if (String(url).endsWith("/down")) throw new TypeError("offline");
      return fetched(url, init);
    };
    // jsdom cannot follow a link, and says so. That is how to see that it was asked.
    let asked = 0;
    const heard = (error) => (asked += String(error.message).includes("navigation") ? 1 : 0);
    quiet.on("jsdomError", heard);
    page.click("a");
    await settle();
    quiet.off("jsdomError", heard);
    check(asked === 1, `${route}: asked ${asked} times`);
    check(page.document.querySelector("a"), "the page is still there");
  }
});

await test("a page is not kept for longer than it is fresh, or after it failed", async () => {
  const page = browser('<body data-boost><a href="/next">next</a></body>', { "/next": [html, "<body data-boost><a href=/next>next</a></body>"] });
  const hover = () => page.document.querySelector("a").dispatchEvent(new page.window.Event("pointerover", { bubbles: true }));
  const now = page.window.Date.now();
  let later = 0;
  page.window.Date.now = () => now + later;
  hover();
  later = 9999;
  hover();
  check(page.calls.length === 1, "it was fresh");
  later = 10000;
  hover();
  check(page.calls.length === 2, "it was old");
  await settle();
  // Once it is shown, the next click asks again.
  page.click("a");
  await settle();
  page.click("a");
  await settle();
  check(page.calls.length === 3, String(page.calls.length));

  const down = browser('<body data-boost><a href="/down">x</a></body>', {});
  const over = () => down.document.querySelector("a").dispatchEvent(new down.window.Event("pointerover", { bubbles: true }));
  over();
  await settle();
  over();
  await settle();
  check(down.calls.length === 2, "a failure was kept");
});

console.log(failures === 0 ? "all runtime tests passed" : failures + " failed");
process.exit(failures === 0 ? 0 : 1);
