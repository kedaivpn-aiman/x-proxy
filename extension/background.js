import { SCHEMES, explainError, toChromeConfig, validate } from "./lib/proxy.js";

// A tiny page Google runs for connection checks: it returns an empty 204 reply.
const CHECK_URL = "https://www.gstatic.com/generate_204";
const CHECK_TIMEOUT = 10_000;
const DEFAULTS = { proxies: [], selectedId: null, enabled: false };

const load = () => chrome.storage.local.get(DEFAULTS);
const selected = (state) => state.proxies.find((proxy) => proxy.id === state.selectedId);

// ---- Applying the proxy ----------------------------------------------------

async function apply() {
  const state = await load();
  const proxy = state.enabled && selected(state);
  if (proxy) {
    await chrome.proxy.settings.set({ value: toChromeConfig(proxy), scope: "regular" });
  } else {
    await chrome.proxy.settings.clear({ scope: "regular" });
  }
  await readControl();
}

/** Another extension or a company policy can own the proxy setting instead of us. */
async function readControl() {
  const { levelOfControl } = await chrome.proxy.settings.get({});
  await chrome.storage.session.set({ control: levelOfControl });
  await paintIcon();
  return levelOfControl;
}

async function paintIcon() {
  const state = await load();
  const { health, control } = await chrome.storage.session.get(["health", "control"]);
  const proxy = state.enabled && selected(state);
  const blocked = control === "controlled_by_other_extensions" || control === "not_controllable";
  const look = proxy ? "on" : "off";
  const failed = proxy && (blocked || health?.status === "error");
  await Promise.all([
    chrome.action.setIcon({ path: { 16: `icons/${look}-16.png`, 32: `icons/${look}-32.png` } }),
    chrome.action.setTitle({ title: proxy ? `X-Proxy: ${proxy.name}` : "X-Proxy: off" }),
    chrome.action.setBadgeText({ text: failed ? "!" : "" }),
    chrome.action.setBadgeBackgroundColor({ color: "#d23b3b" }),
  ]);
}

// ---- Checking that it works ------------------------------------------------

let checkRun = 0;
let lastProxyError = null;
let signInProblem = null;

async function setHealth(health) {
  await chrome.storage.session.set({ health });
  await paintIcon();
}

async function check() {
  const run = ++checkRun;
  const state = await load();
  if (!state.enabled || !selected(state)) return setHealth(null);

  lastProxyError = null;
  signInProblem = null;
  await setHealth({ status: "checking" });

  let health;
  try {
    const started = performance.now();
    const signal = AbortSignal.timeout(CHECK_TIMEOUT);
    const reply = await fetch(CHECK_URL, { cache: "no-store", credentials: "omit", signal });
    const ms = Math.max(1, Math.round(performance.now() - started));
    if (reply.status !== 204) throw new Error(`Unexpected status ${reply.status}`);
    health = { status: "ok", ms };
  } catch {
    // The proxy error event can land just after the fetch fails.
    await new Promise((resolve) => setTimeout(resolve, 50));
    const reason = signInProblem ?? explainError(lastProxyError);
    health = { status: "error", reason };
  }
  if (run === checkRun) await setHealth(health);
}

chrome.proxy.onProxyError.addListener(({ error }) => {
  lastProxyError = error;
  // The proxy went away while browsing. Check once to confirm, then show it.
  if (error !== "net::ERR_PROXY_CONNECTION_FAILED") return;
  chrome.storage.session.get("health").then(({ health }) => {
    if (health?.status === "ok") check();
  });
});

chrome.proxy.settings.onChange.addListener(() => readControl());

// ---- Signing in to the proxy -----------------------------------------------

const attempts = new Map();

chrome.webRequest.onAuthRequired.addListener(
  (details, reply) => {
    answerSignIn(details).then(reply, () => reply({}));
  },
  { urls: ["<all_urls>"] },
  ["asyncBlocking"],
);

async function answerSignIn({ requestId, isProxy, challenger, initiator }) {
  if (!isProxy) return {}; // a website's own sign-in: never send it proxy details
  const state = await load();
  const proxy = state.enabled && selected(state);
  const bare = (host) => host.replace(/^\[|\]$/g, "").toLowerCase();
  if (
    !proxy ||
    !SCHEMES[proxy.scheme].auth ||
    bare(challenger.host) !== bare(proxy.host) ||
    challenger.port !== proxy.port
  ) {
    return {};
  }
  if (!proxy.username) {
    signInProblem = "This proxy needs a username";
    // On a web page Chrome shows its own sign-in box. Our check has nowhere to show one.
    return initiator === location.origin ? { cancel: true } : {};
  }
  // The same request asking twice means the proxy turned these details down.
  if (attempts.has(requestId)) {
    signInProblem = "Username or password rejected";
    const { health } = await chrome.storage.session.get("health");
    if (health?.status !== "checking") {
      await setHealth({ status: "error", reason: signInProblem });
    }
    return { cancel: true };
  }
  attempts.set(requestId, true);
  return { authCredentials: { username: proxy.username, password: proxy.password } };
}

const forget = ({ requestId }) => attempts.delete(requestId);
chrome.webRequest.onCompleted.addListener(forget, { urls: ["<all_urls>"] });
chrome.webRequest.onErrorOccurred.addListener(forget, { urls: ["<all_urls>"] });

// ---- Commands from the popup -----------------------------------------------

const commands = {
  async connect({ id }) {
    const { proxies } = await load();
    if (!proxies.some((proxy) => proxy.id === id)) throw new Error("That proxy no longer exists");
    await chrome.storage.local.set({ selectedId: id, enabled: true });
    await apply();
    check();
  },

  async disconnect() {
    await chrome.storage.local.set({ enabled: false });
    await apply();
    check();
  },

  async save({ id, input }) {
    const { proxy, errors } = validate(input);
    if (errors) return { errors };
    const state = await load();
    const index = state.proxies.findIndex((item) => item.id === id);
    const saved = { id: index >= 0 ? id : crypto.randomUUID(), ...proxy };
    if (index >= 0) state.proxies[index] = saved;
    else state.proxies.push(saved);
    await chrome.storage.local.set({
      proxies: state.proxies,
      selectedId: selected(state) ? state.selectedId : saved.id,
    });
    if (state.enabled && state.selectedId === saved.id) {
      await apply();
      check();
    }
    return { id: saved.id };
  },

  // Deleting the proxy in use turns the proxy off. It never moves you to another one.
  async remove({ id }) {
    const state = await load();
    const index = state.proxies.findIndex((proxy) => proxy.id === id);
    if (index < 0) return {};
    const [proxy] = state.proxies.splice(index, 1);
    const wasSelected = state.selectedId === id;
    const wasActive = wasSelected && state.enabled;
    await chrome.storage.local.set({
      proxies: state.proxies,
      selectedId: wasSelected ? (state.proxies[0]?.id ?? null) : state.selectedId,
      enabled: state.enabled && !wasActive,
    });
    if (wasActive) {
      await apply();
      check();
    }
    return { undo: { proxy, index, wasSelected, wasActive } };
  },

  async restore({ proxy, index, wasSelected, wasActive }) {
    const state = await load();
    if (state.proxies.some((item) => item.id === proxy.id)) return;
    state.proxies.splice(index, 0, proxy);
    // Keep a connection the user has made since.
    const reselect = wasSelected && !state.enabled;
    await chrome.storage.local.set({
      proxies: state.proxies,
      selectedId: reselect ? proxy.id : state.selectedId,
      enabled: state.enabled || (reselect && wasActive),
    });
    if (reselect && wasActive) {
      await apply();
      check();
    }
  },

  async check() {
    await readControl();
    check();
  },
};

// One command at a time, so quick clicks can't overwrite each other's changes.
let queue = Promise.resolve();

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== chrome.runtime.id || !Object.hasOwn(commands, message?.type)) return;
  queue = queue
    .then(() => commands[message.type](message))
    .then(
      (result) => reply({ ok: true, ...result }),
      (error) => reply({ ok: false, error: error.message }),
    );
  return true;
});

chrome.runtime.onInstalled.addListener(() => apply().then(check));
chrome.runtime.onStartup.addListener(() => apply().then(check));
