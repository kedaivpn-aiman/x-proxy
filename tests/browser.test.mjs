// Loads the real extension in Chromium and drives it by its interface. Traffic goes
// through local proxies, and each test checks what those proxies actually received.
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { makeCertificate, startProxy, startWeb } from "./servers.mjs";

const extension = fileURLToPath(new URL("../extension", import.meta.url));
const tls = makeCertificate();
const web = await startWeb(tls);
const site = `http://site.test:${web.httpPort}/`;
const secureSite = `https://site.test:${web.httpsPort}/`;
const servers = [];
let context, worker, popup, id;

// Without these, Chromium would pick up a proxy from the machine running the tests.
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/proxy/i.test(key)));

async function launch(profile = "", extensions = [extension]) {
  const browser = await chromium.launchPersistentContext(profile, {
    channel: "chromium",
    headless: true,
    env,
    viewport: { width: 336, height: 456 },
    args: [
      `--disable-extensions-except=${extensions}`,
      `--load-extension=${extensions}`,
      `--ignore-certificate-errors-spki-list=${tls.spki}`,
      "--host-resolver-rules=MAP *.test 127.0.0.1, MAP www.gstatic.com 127.0.0.1",
    ],
  });
  const isOurs = (sw) => sw.url().endsWith("/background.js");
  const sw = browser.serviceWorkers().find(isOurs) ?? (await browser.waitForEvent("serviceworker", isOurs));
  return { browser, sw, id: new URL(sw.url()).host };
}

async function openPopup(browser = context, extensionId = id) {
  const page = await browser.newPage();
  page.errors = [];
  page.on("pageerror", (error) => page.errors.push(error.message));
  page.on("console", (message) => message.type() === "error" && page.errors.push(message.text()));
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  await page.locator("body.opening").waitFor();
  return page;
}

async function proxyServer(scheme, options) {
  const server = await startProxy(scheme, { web, tls, ...options });
  servers.push(server);
  return server;
}

async function add({ scheme, host = "127.0.0.1", port, name, username, password, bypass }) {
  await popup.click("#add");
  await popup.locator(`.segments input[value=${scheme}]`).check();
  const values = { host, port, name, username, password, bypass };
  for (const [field, value] of Object.entries(values)) {
    if (value !== undefined) await popup.fill(`[name=${field}]`, String(value));
  }
  await popup.click("#save");
  await popup.locator("body:not(.editing)").waitFor();
  return row(name ?? host);
}

const row = (name) => popup.locator(".item:not(.leaving)", { has: popup.getByText(name, { exact: true }) });
const state = (look) => popup.locator(`html[data-state=${look}]`).waitFor({ timeout: 8000 });
const detail = (text) => popup.locator("#detail", { hasText: text }).waitFor({ timeout: 8000 });
const connect = (name) => row(name).locator(".pick").click();

async function visit(url) {
  const page = await context.newPage();
  try {
    const reply = await page.goto(url, { timeout: 8000 });
    return { status: reply.status(), text: await page.textContent("body") };
  } catch (error) {
    return { error: error.message };
  } finally {
    await page.close();
  }
}

before(async () => {
  ({ browser: context, sw: worker, id } = await launch());
});

after(async () => {
  await context?.close();
  await Promise.all([web, ...servers].map((server) => server.stop()));
});

beforeEach(async () => {
  if (popup) {
    assert.deepEqual(popup.errors, [], "the popup logged errors");
    await popup.close();
  }
  await worker.evaluate(async () => {
    await chrome.proxy.settings.clear({});
    await chrome.storage.local.clear();
    await chrome.storage.session.clear();
  });
  popup = await openPopup();
});

test("starts empty, with the proxy off", async () => {
  await popup.getByText("No proxies yet").waitFor();
  assert.equal(await popup.textContent("#title"), "Direct connection");
  assert.ok(await popup.locator("#power").isDisabled());
  assert.match((await visit(site)).text, /reached site\.test/);
});

for (const scheme of ["http", "https", "socks4", "socks5"]) {
  test(`${scheme}: http and https pages go through the proxy`, async () => {
    const server = await proxyServer(scheme);
    await add({ scheme, port: server.port, name: "Mine" });
    await connect("Mine");
    await state("on");
    assert.match(await popup.textContent("#detail"), /^Connected, \d+ ms$/);

    server.log.length = 0;
    assert.match((await visit(site)).text, /reached site\.test/);
    assert.match((await visit(secureSite)).text, /reached site\.test/);
    // Chrome looks names up itself for SOCKS4. Every other protocol passes the name on.
    const host = scheme === "socks4" ? "127.0.0.1" : "site.test";
    const targets = server.log.map((entry) => entry.target);
    assert.ok(targets.some((target) => target.includes(`${host}:${web.httpPort}`)), String(targets));
    assert.ok(targets.includes(`${host}:${web.httpsPort}`), String(targets));

    await popup.click("#power");
    await state("off");
    server.log.length = 0;
    assert.equal((await visit(site)).status, 200);
    assert.equal(server.log.length, 0, "turning it off stops using the proxy");
  });
}

for (const scheme of ["http", "https"]) {
  test(`${scheme}: signs in with the saved username and password`, async () => {
    const server = await proxyServer(scheme, { auth: "aiman:p@ss:word" });
    await add({ scheme, port: server.port, name: "Private", username: "aiman", password: "p@ss:word" });
    await connect("Private");
    await state("on");
    assert.equal((await visit(site)).status, 200);
    assert.equal((await visit(secureSite)).status, 200);
    assert.ok(server.log.some((entry) => entry.authorized));
  });

  test(`${scheme}: a wrong password is reported, and fixing it reconnects`, async () => {
    const server = await proxyServer(scheme, { auth: "u:right" });
    await add({ scheme, port: server.port, name: "Private", username: "u", password: "wrong" });
    await connect("Private");
    await detail("Username or password rejected");
    assert.ok(server.log.length < 5, `no endless retries (${server.log.length})`);
    assert.equal(await worker.evaluate(() => chrome.action.getBadgeText({})), "!");

    await row("Private").hover();
    await row("Private").locator(".edit").click();
    await popup.fill("[name=password]", "right");
    await popup.click("#save");
    await state("on");
    assert.equal(await worker.evaluate(() => chrome.action.getBadgeText({})), "");
  });
}

test("says when a proxy needs a sign-in that isn't saved", async () => {
  const server = await proxyServer("http", { auth: "u:p" });
  await add({ scheme: "http", port: server.port, name: "Private" });
  await connect("Private");
  await detail("This proxy needs a username");
});

test("a website asking for a password never receives the proxy's", async () => {
  const server = await proxyServer("http", { auth: "u:secret" });
  await add({ scheme: "http", port: server.port, name: "Private", username: "u", password: "secret" });
  await connect("Private");
  await state("on");
  web.hits.length = 0;
  await visit(`${site}site-login`);
  assert.ok(web.hits.length);
  assert.ok(web.hits.every((hit) => !hit.headers.authorization && !hit.headers["proxy-authorization"]));
});

test("SOCKS: the form explains there is no sign-in, and Chrome offers none", async () => {
  const server = await proxyServer("socks5", { auth: "u:p" });
  await popup.click("#add");
  await popup.locator("[name=username]").waitFor();
  await popup.locator(".segments input[value=socks5]").check();
  await popup.getByText("Chrome can't send a username or password to SOCKS proxies").waitFor();
  await popup.locator("[name=username]").waitFor({ state: "hidden" });
  await popup.click("#close");

  await add({ scheme: "socks5", port: server.port, name: "Locked" });
  await connect("Locked");
  await state("error");
  assert.deepEqual(server.methods, [0], "Chrome offers only 'no authentication'");
});

test("switches between saved proxies", async () => {
  const [one, two] = [await proxyServer("http"), await proxyServer("socks5")];
  await add({ scheme: "http", port: one.port, name: "One" });
  await add({ scheme: "socks5", port: two.port, name: "Two" });
  assert.equal(await popup.locator(".item").count(), 2);

  await connect("One");
  await state("on");
  await connect("Two");
  await popup.locator("#title", { hasText: "Two" }).waitFor();
  await state("on");
  one.log.length = two.log.length = 0;
  await visit(site);
  assert.equal(one.log.length, 0);
  assert.ok(two.log.length > 0);

  // The switch turns the last one used back on.
  await popup.click("#power");
  await state("off");
  await popup.click("#power");
  await state("on");
  assert.equal(await popup.textContent("#title"), "Two");
});

test("rapid switching ends on the last one picked", async () => {
  const [one, two] = [await proxyServer("http"), await proxyServer("http")];
  await add({ scheme: "http", port: one.port, name: "One" });
  await add({ scheme: "http", port: two.port, name: "Two" });
  await popup.evaluate(() => {
    const [a, b] = document.querySelectorAll(".pick");
    for (const button of [a, b, a, b, a, b]) button.click();
  });
  await popup.locator("#title", { hasText: "Two" }).waitFor();
  await state("on");
  const { value } = await worker.evaluate(() => chrome.proxy.settings.get({}));
  assert.equal(value.rules.singleProxy.port, two.port);
});

test("skips the proxy for listed addresses", async () => {
  const server = await proxyServer("http");
  await add({ scheme: "http", port: server.port, name: "Mine", bypass: "*.skip.test, 10.0.0.0/8" });
  await connect("Mine");
  await state("on");
  server.log.length = 0;
  assert.equal((await visit(`http://a.skip.test:${web.httpPort}/`)).status, 200);
  assert.equal(server.log.length, 0);
  await visit(site);
  assert.ok(server.log.length > 0);
});

test("editing the proxy in use applies right away", async () => {
  const [one, two] = [await proxyServer("http"), await proxyServer("https")];
  await add({ scheme: "http", port: one.port, name: "Mine" });
  await connect("Mine");
  await state("on");
  await row("Mine").hover();
  await row("Mine").locator(".edit").click();
  assert.equal(await popup.inputValue("[name=port]"), String(one.port));
  await popup.locator(".segments input[value=https]").check();
  await popup.fill("[name=port]", String(two.port));
  await popup.fill("[name=name]", "Renamed");
  await popup.click("#save");
  await popup.locator("#title", { hasText: "Renamed" }).waitFor();
  await state("on");
  one.log.length = two.log.length = 0;
  await visit(site);
  assert.equal(one.log.length, 0);
  assert.ok(two.log.length > 0);
  assert.equal(await popup.locator(".item").count(), 1);
});

test("deleting the proxy in use goes direct, and undo brings it back", async () => {
  const server = await proxyServer("http");
  await add({ scheme: "http", port: server.port, name: "First" });
  await add({ scheme: "http", port: server.port, name: "Second" });
  await connect("First");
  await state("on");
  await row("First").hover();
  await row("First").locator(".delete").click();
  await state("off");
  server.log.length = 0;
  await visit(site);
  assert.equal(server.log.length, 0);

  await popup.click("#undo");
  await state("on");
  assert.equal(await popup.textContent("#title"), "First");
  assert.deepEqual(await popup.locator(".item:not(.leaving) .name").allTextContents(), ["First", "Second"]);
});

test("the form catches mistakes", async () => {
  await popup.click("#add");
  await popup.click("#save");
  await popup.getByText("Enter a host or IP").waitFor();
  await popup.fill("[name=host]", "bad host");
  await popup.fill("[name=port]", "70000");
  await popup.fill("[name=password]", "p");
  await popup.fill("[name=bypass]", "what?");
  await popup.click("#save");
  for (const text of ["Not a valid host or IP", "1 to 65535", "Enter a username", "isn't a valid address"]) {
    await popup.getByText(text).waitFor();
  }
  assert.equal(await popup.locator(".item").count(), 0);
});

test("a full address fills the form, and an empty port uses the usual one", async () => {
  await popup.click("#add");
  await popup.evaluate(() => {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text", "https://me:pw@proxy.test:8443");
    document.querySelector("[name=host]").dispatchEvent(new ClipboardEvent("paste", { clipboardData, cancelable: true, bubbles: true }));
  });
  const read = (name) => popup.inputValue(`[name=${name}]`);
  assert.deepEqual([await read("host"), await read("port"), await read("username"), await read("password")], ["proxy.test", "8443", "me", "pw"]);
  assert.ok(await popup.locator("[value=https]").isChecked());
  await popup.click("#reveal");
  assert.equal(await popup.getAttribute("[name=password]", "type"), "text");
  await popup.click("#close");

  await add({ scheme: "socks5", host: "plain.test" });
  await popup.getByText("plain.test:1080").waitFor();
});

test("a half-typed proxy survives the popup closing, and Escape discards it", async () => {
  await popup.click("#add");
  await popup.fill("[name=host]", "half.test");
  await popup.locator(".segments input[value=socks4]").check();
  await popup.close();
  popup = await openPopup();
  await popup.locator("body.editing").waitFor();
  assert.equal(await popup.inputValue("[name=host]"), "half.test");
  assert.ok(await popup.locator("[value=socks4]").isChecked());
  await popup.keyboard.press("Escape");
  await popup.locator("body:not(.editing)").waitFor();
  await popup.close();
  popup = await openPopup();
  assert.equal(await popup.locator("body.editing").count(), 0);
});

test("reports a proxy that is down, or goes down while browsing", async () => {
  const server = await proxyServer("http");
  await add({ scheme: "http", port: server.port, name: "Mine" });
  await connect("Mine");
  await state("on");
  await server.stop();
  assert.ok((await visit(site)).error, "pages fail. They never fall back to a direct connection");
  await detail("Can't reach this proxy");
});

test("hands an IPv6 proxy address to Chrome in the form it expects", async () => {
  await add({ scheme: "http", host: "[2001:db8::7]", port: 8080, name: "Six" });
  await popup.getByText("[2001:db8::7]:8080").waitFor();
  await connect("Six");
  await popup.locator("#title", { hasText: "Six" }).waitFor();
  const { value } = await worker.evaluate(() => chrome.proxy.settings.get({}));
  assert.deepEqual(value.rules.singleProxy, { scheme: "http", host: "2001:db8::7", port: 8080 });
});

test("theme follows the system, then the button, and is remembered", async () => {
  const background = () => popup.evaluate(() => getComputedStyle(document.body).backgroundColor);
  await popup.emulateMedia({ colorScheme: "dark" });
  const dark = await background();
  await popup.emulateMedia({ colorScheme: "light" });
  const light = await background();
  assert.notEqual(light, dark);
  await popup.click("#theme");
  await popup.locator("html[data-theme=dark]").waitFor();
  assert.equal(await background(), dark);
  await popup.close();
  popup = await openPopup();
  await popup.emulateMedia({ colorScheme: "light" });
  assert.equal(await background(), dark);
  await popup.click("#theme");
  await popup.locator("html[data-theme=light]").waitFor();
  assert.equal(await background(), light);
  await popup.evaluate(() => localStorage.clear());
});

test("links to the GitHub repository", async () => {
  await context.route("https://github.com/**", (route) => route.fulfill({ body: "github" }));
  const [page] = await Promise.all([context.waitForEvent("page"), popup.click("#github")]);
  await page.waitForURL("https://github.com/kedaivpn-aiman/x-proxy");
  await page.close();
});

test("animates, and holds still when the system asks for less motion", async () => {
  await add({ scheme: "http", port: 1, name: "One" });
  await add({ scheme: "socks5", port: 1, name: "Two" });
  await popup.waitForTimeout(700);
  const moving = () =>
    popup.evaluate(async () => {
      document.querySelectorAll(".pick")[1].click();
      await new Promise((resolve) => setTimeout(resolve, 150));
      return document
        .getAnimations()
        .filter((a) => a.effect.getTiming().duration > 1)
        .map((a) => a.transitionProperty ?? a.animationName);
    });
  const names = await moving();
  for (const part of ["d", "translate", "--accent", "flow"]) assert.ok(names.includes(part), `${part} in ${names}`);

  await popup.emulateMedia({ reducedMotion: "reduce" });
  await popup.click("#power");
  await popup.waitForTimeout(800); // let the animations above finish
  assert.deepEqual(await moving(), []);
});

test("opens as a real toolbar popup at its compact size", async () => {
  // Chromium squeezes a popup that is bigger than its browser window.
  await popup.setViewportSize({ width: 1280, height: 720 });
  await popup.bringToFront();
  await worker.evaluate(() => chrome.action.openPopup());
  await popup.waitForFunction(() => {
    const [view] = chrome.extension.getViews({ type: "popup" });
    const page = view?.document.documentElement;
    return page && view.document.body?.classList.contains("opening") &&
      String([view.innerWidth, view.innerHeight, page.scrollWidth, page.scrollHeight]) === "336,456,336,456";
  }, null, { timeout: 8000 });
  await popup.evaluate(() => chrome.extension.getViews({ type: "popup" })[0].close());
});

test("saved proxies and the connection survive a browser restart", async () => {
  const server = await proxyServer("http", { auth: "u:p" });
  const profile = mkdtempSync(join(tmpdir(), "x-proxy-profile-"));
  const outer = { context, popup, id };
  const first = await launch(profile);
  [context, id] = [first.browser, first.id];
  try {
    popup = await openPopup();
    await add({ scheme: "http", port: server.port, name: "Kept", username: "u", password: "p" });
    await connect("Kept");
    await state("on");
    await context.close();
    const second = await launch(profile);
    [context, id] = [second.browser, second.id];
    server.log.length = 0;
    assert.equal((await visit(site)).status, 200);
    assert.ok(server.log.some((entry) => entry.authorized));
    popup = await openPopup();
    await state("on");
    assert.equal(await popup.textContent("#title"), "Kept");
  } finally {
    await context.close();
    ({ context, popup, id } = outer);
  }
});

test("says so when another extension controls the proxy", async () => {
  const rival = mkdtempSync(join(tmpdir(), "x-proxy-rival-"));
  writeFileSync(join(rival, "manifest.json"), JSON.stringify({
    manifest_version: 3, name: "Rival", version: "1", permissions: ["proxy"], background: { service_worker: "rival.js" },
  }));
  writeFileSync(join(rival, "rival.js"), 'chrome.proxy.settings.set({ value: { mode: "direct" }, scope: "regular" });');
  const ours = join(mkdtempSync(join(tmpdir(), "x-proxy-copy-")), "x");
  cpSync(extension, ours, { recursive: true });
  const outer = { context, popup, id };
  const other = await launch("", [ours, rival]); // the one installed last wins
  [context, id] = [other.browser, other.id];
  try {
    popup = await openPopup();
    await add({ scheme: "http", port: 1, name: "Mine" });
    await connect("Mine");
    await detail("Another extension controls the proxy");
  } finally {
    await context.close();
    ({ context, popup, id } = outer);
  }
});
