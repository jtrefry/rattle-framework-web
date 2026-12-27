#!/usr/bin/env node
// SPDX-License-Identifier: MIT
//
// Use the example app in a real browser: Chrome, without a window. jsdom does
// not check the Content Security Policy, Trusted Types, hashes of scripts or
// `Secure` cookies, and Chrome does. Needs Node 22 or later.
//
//     node scripts/test_browser.mjs bazel-bin/tasks [chrome]

import { check, finish, freePort, open, start, until, wait } from "./browser.mjs";

const [program, chrome = "google-chrome"] = process.argv.slice(2);

async function main() {
  const port = await freePort();
  const app = start(program, [], { PORT: String(port), TASKS_SESSION_KEY: "for a test only, for a test only" });
  const home = `http://127.0.0.1:${port}/`;
  await until("the app starts", async () => {
    check(app.exitCode === null, app.said);
    return (await fetch(home)).ok;
  });
  const tab = await open(chrome, home);
  const has = (text) => tab.run(`document.body.innerText.includes(${JSON.stringify(text)})`);
  const count = (selector) => tab.run(`document.querySelectorAll(${JSON.stringify(selector)}).length`);
  const fill = (form, name, value) =>
    tab.run(`(() => { const form = document.querySelector('form[action="${form}"]'); form.elements["${name}"].value = ${JSON.stringify(value)}; form.requestSubmit(); })()`);

  // The script and the island run under the page's own rules, and a list that
  // is swapped in has a living island too.
  await until("the island", () => count("task-count meter"));
  await tab.run("window.first = true");
  await fill("/tasks", "title", "<b>water</b> the ferns");
  await until("the task is there", () => has("<b>water</b> the ferns"));
  check((await count("#tasks b")) === 0, "the title was not escaped");
  await until("its island", () => tab.run('document.querySelector("task-count meter")?.max === 1'));
  await tab.run('document.querySelector("#tasks button").click()');
  await until("it is done", () => count("#tasks li.done"));
  // In a browser, but not in jsdom, a button with this name hides `form.action`.
  await tab.run(`(() => { const form = document.querySelector('form[action="/tasks"]'); const button = document.createElement("button"); button.name = "action"; button.value = "add"; form.append(button); form.elements.title.value = "feed the snake"; button.click(); button.remove(); })()`);
  await until("the task of a button that is called action", () => has("feed the snake"));
  check((await tab.run("window.first")) === true && tab.loads() === 1, "the page was loaded again");
  console.log("ok      forms and islands, without loading the page again");

  // A form without data-target loads the page, and the cookie is kept.
  await fill("/sign-in", "name", "Ana");
  await until("signed in", () => has("Signed in as Ana"));
  check((await tab.run("document.cookie")) === "", "a script can read the session");
  check(tab.loads() === 2, "a plain form loads the page");
  console.log("ok      signing in with a cookie that no script can read");

  // Links, and the way back.
  const loads = tab.loads();
  const follow = (href) =>
    tab.run(`(() => { const link = document.createElement("a"); link.href = ${JSON.stringify(href)}; document.body.append(link); link.click(); link.remove(); })()`);
  await tab.run('document.body.dataset.page = "one"');
  await follow("/?page=two");
  await until("the second page", () => tab.run('location.search === "?page=two" && !document.body.dataset.page'));
  await tab.run('document.body.dataset.page = "two"');
  await follow("#tasks");
  await until("the part", () => tab.run('location.hash === "#tasks"'));
  await tab.run("history.back()");
  await until("back from the part", () => tab.run('location.hash === ""'));
  await wait(300);
  check((await tab.run("document.body.dataset.page")) === "two", "a step within the page replaced it");
  await tab.run("history.back()");
  await until("the first page", () => tab.run('location.search === "" && !document.body.dataset.page'));
  check(await has("Signed in as Ana"), "it is the page");
  await follow("/?page=three#tasks");
  await until("a part of another page", () => tab.run('location.href.endsWith("/?page=three#tasks")'));
  check(tab.loads() === loads, "the browser loaded a page by itself");
  console.log("ok      links and the way back");

  // What an attacker might get into a page does nothing.
  const complained = tab.complaints.length;
  check(complained === 0, `the browser complains: ${tab.complaints.join("; ")}`);
  const blocked = await tab.run(`(() => {
    try { document.body.insertAdjacentHTML("beforeend", "<img src=x onerror='window.bad = true'>"); return false; } catch (error) { return error instanceof TypeError; }
  })()`);
  check(blocked, "a script can insert HTML text");
  await tab.run(`(() => { const script = document.createElement("script"); script.append("window.bad = true"); document.body.append(script); })()`).catch(() => {});
  check((await tab.run("window.bad")) === undefined, "a script inside the page ran");
  console.log("ok      the browser refuses scripts and HTML that came from elsewhere");
}

await finish(main);
