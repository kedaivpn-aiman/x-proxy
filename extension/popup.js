import { SCHEMES, formatAddress, parseAddress, validate } from "./lib/proxy.js";

const $ = (selector, root = document) => root.querySelector(selector);
const root = document.documentElement;
const form = $("#sheet");
const list = $("#list");
const calm = matchMedia("(prefers-reduced-motion: reduce)");

let state = { proxies: [], selectedId: null, enabled: false };
let live = { health: null, control: null };

const send = (type, data) => chrome.runtime.sendMessage({ type, ...data });
const selected = () => state.proxies.find((proxy) => proxy.id === state.selectedId);

// ---- Drawing the state -----------------------------------------------------

const BLOCKED = {
  controlled_by_other_extensions: "Another extension controls the proxy",
  not_controllable: "Your organization controls the proxy",
};

function describe() {
  const proxy = selected();
  if (!state.enabled || !proxy) {
    return { look: "off", title: "Direct connection", detail: "Proxy is off" };
  }
  const { health, control } = live;
  if (BLOCKED[control]) return { look: "error", title: proxy.name, detail: BLOCKED[control] };
  if (health?.status === "error") return { look: "error", title: proxy.name, detail: health.reason };
  if (health?.status === "ok") return { look: "on", title: proxy.name, detail: `Connected, ${health.ms} ms` };
  return { look: "checking", title: proxy.name, detail: "Checking connection" };
}

function render() {
  const proxy = selected();
  const { look, title, detail } = describe();
  root.dataset.state = look;
  if (proxy && look !== "off") {
    root.dataset.scheme = proxy.scheme;
    $("#hop-label").textContent = SCHEMES[proxy.scheme].label;
  }
  swapText($("#title"), title);
  swapText($("#detail"), detail);

  const power = $("#power");
  power.setAttribute("aria-checked", String(look !== "off"));
  power.disabled = !state.proxies.length;

  $("#empty").classList.toggle("shown", !state.proxies.length);
  renderList(look);
}

function swapText(element, text) {
  if (element.textContent === text) return;
  const first = !element.textContent;
  element.textContent = text;
  if (first || calm.matches) return;
  element.animate(
    [{ opacity: 0, transform: "translateY(7px)", filter: "blur(3px)" }, { opacity: 1, transform: "none", filter: "none" }],
    { duration: 320, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
  );
}

const rows = new Map();

function renderList(look) {
  const { proxies, selectedId } = state;
  const keep = new Set(proxies.map((proxy) => proxy.id));
  for (const [id, row] of rows) {
    if (keep.has(id)) continue;
    rows.delete(id);
    row.classList.add("leaving");
    row.inert = true;
    setTimeout(() => row.remove(), 400);
  }

  let previous = $(".puck");
  proxies.forEach((proxy, index) => {
    let row = rows.get(proxy.id);
    if (!row) {
      row = $("#row").content.firstElementChild.cloneNode(true);
      row.dataset.id = proxy.id;
      row.style.setProperty("--index", index);
      row.classList.add("entering");
      previous.after(row);
      rows.set(proxy.id, row);
      row.offsetWidth; // draw the starting pose, so the entrance animates
      row.classList.remove("entering");
    }
    const active = proxy.id === selectedId && look !== "off";
    row.dataset.scheme = proxy.scheme;
    row.style.setProperty("--index", index);
    $(".tag", row).textContent = SCHEMES[proxy.scheme].label;
    $(".name", row).textContent = proxy.name;
    $(".address", row).textContent = formatAddress(proxy);
    $(".pick", row).title = `${proxy.name}\n${formatAddress(proxy)}`;
    $(".pick", row).setAttribute("aria-current", String(active));
    $(".edit", row).setAttribute("aria-label", `Edit ${proxy.name}`);
    $(".delete", row).setAttribute("aria-label", `Delete ${proxy.name}`);
    previous = row;
  });

  const at = proxies.findIndex((proxy) => proxy.id === selectedId);
  const puck = $(".puck");
  puck.classList.toggle("shown", at >= 0);
  if (at >= 0) puck.style.setProperty("--index", at);
  list.style.setProperty("--count", proxies.length);
}

// ---- Switching -------------------------------------------------------------

$("#power").addEventListener("click", () => {
  if (state.enabled) send("disconnect");
  else send("connect", { id: selected()?.id ?? state.proxies[0].id });
});

list.addEventListener("click", async ({ target }) => {
  const row = target.closest(".item");
  if (!row) return;
  const { id } = row.dataset;
  if (target.closest(".edit")) return openSheet(state.proxies.find((proxy) => proxy.id === id));
  if (target.closest(".delete")) return removeProxy(id);
  if (target.closest(".pick") && !(state.enabled && id === state.selectedId)) send("connect", { id });
});

let undo = null;
let toastTimer;

async function removeProxy(id) {
  const index = state.proxies.findIndex((proxy) => proxy.id === id);
  const result = await send("remove", { id });
  if (!result.undo) return;
  undo = result.undo;
  $("#toast-text").textContent = `Deleted ${undo.proxy.name}`;
  showToast(true);
  // Keep the keyboard where it was: on the row that moved up, or on Add.
  const next = state.proxies[index] ?? state.proxies.at(-1);
  (next && next.id !== id ? $(".pick", rows.get(next.id)) : $("#add")).focus({ preventScroll: true });
}

function showToast(shown) {
  clearTimeout(toastTimer);
  $("#toast").classList.toggle("shown", shown);
  $("#toast").inert = !shown;
  if (shown) toastTimer = setTimeout(() => showToast(false), 6000);
}

$("#undo").addEventListener("click", async () => {
  showToast(false);
  await send("restore", undo);
});

// ---- Add and edit ----------------------------------------------------------

let editingId = null;
let opener = null;

function openSheet(proxy, draft) {
  opener = document.activeElement;
  editingId = proxy?.id ?? null;
  const values = draft ?? { ...proxy, scheme: proxy?.scheme ?? "http", bypass: proxy?.bypass.join(", ") };
  for (const field of ["name", "host", "port", "username", "password", "bypass"]) {
    form.elements[field].value = values[field] ?? "";
  }
  if (!draft && proxy && proxy.name === proxy.host) form.elements.name.value = "";
  form.elements.scheme.value = values.scheme;
  showErrors({});
  setReveal(false);
  syncScheme();
  $("#sheet-title").textContent = proxy ? "Edit proxy" : "Add proxy";
  $("#save").textContent = proxy ? "Save changes" : "Save proxy";
  showToast(false);
  toggleSheet(true);
  form.elements.host.focus({ preventScroll: true });
}

function closeSheet() {
  toggleSheet(false);
  chrome.storage.session.remove("draft");
  (opener?.isConnected && opener !== document.body ? opener : $("#add")).focus({ preventScroll: true });
}

function toggleSheet(open) {
  document.body.classList.toggle("editing", open);
  $("#home").inert = open;
  form.inert = !open;
}

function syncScheme() {
  const scheme = form.elements.scheme.value;
  form.dataset.scheme = scheme;
  form.style.setProperty("--at", Object.keys(SCHEMES).indexOf(scheme));
  form.elements.port.placeholder = SCHEMES[scheme].port;
  $("#sign-in").classList.toggle("open", SCHEMES[scheme].auth);
  $("#no-sign-in").classList.toggle("open", !SCHEMES[scheme].auth);
}

function readForm() {
  const input = Object.fromEntries(new FormData(form));
  // The port box shows the protocol's usual port, so leaving it empty means that one.
  input.port ||= SCHEMES[input.scheme].port;
  return input;
}

function showErrors(errors) {
  for (const input of form.querySelectorAll(".field input")) {
    const message = errors[input.name];
    const field = input.closest(".field");
    field.classList.toggle("bad", Boolean(message));
    input.setAttribute("aria-invalid", String(Boolean(message)));
    if (message) $("em", field).textContent = message;
  }
  form.querySelector(".bad input")?.focus();
}

/** Spreads a full proxy address over the fields. Returns false if it isn't one. */
function fillFrom(text) {
  const found = parseAddress(text);
  if (!found || Object.keys(found).length < 2) return false;
  for (const [field, value] of Object.entries(found)) form.elements[field].value = value;
  syncScheme();
  return true;
}

form.elements.host.addEventListener("paste", (event) => {
  if (!fillFrom(event.clipboardData.getData("text"))) return;
  event.preventDefault();
  saveDraft();
});
form.elements.host.addEventListener("change", ({ target }) => fillFrom(target.value));

form.addEventListener("input", ({ target }) => {
  if (target.name === "scheme") syncScheme();
  target.closest(".field")?.classList.remove("bad");
  saveDraft();
});

// Clicking a web page closes the popup, so keep what was typed until it is saved or closed.
function saveDraft() {
  const values = Object.fromEntries(new FormData(form));
  chrome.storage.session.set({ draft: { id: editingId, values } });
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  fillFrom(form.elements.host.value);
  const input = readForm();
  const { errors } = validate(input);
  if (errors) return showErrors(errors);
  const result = await send("save", { id: editingId, input });
  if (result.errors) return showErrors(result.errors);
  if (!result.ok) return showErrors({ host: result.error });
  closeSheet();
  rows.get(result.id)?.scrollIntoView({ block: "nearest", behavior: "smooth" });
});

function setReveal(shown) {
  form.elements.password.type = shown ? "text" : "password";
  $("#reveal").setAttribute("aria-pressed", String(shown));
}
$("#reveal").addEventListener("click", () => setReveal(form.elements.password.type === "password"));

$("#add").addEventListener("click", () => openSheet());
$("#add-first").addEventListener("click", () => openSheet());
$("#close").addEventListener("click", closeSheet);
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape" || form.inert) return;
  event.preventDefault(); // otherwise Chrome closes the whole popup
  closeSheet();
});

// ---- Theme -----------------------------------------------------------------

const systemLight = matchMedia("(prefers-color-scheme: light)");
const isLight = () => (root.dataset.theme ? root.dataset.theme === "light" : systemLight.matches);
const syncTheme = () => root.classList.toggle("is-light", isLight());

$("#theme").addEventListener("click", async ({ currentTarget }) => {
  const next = isLight() ? "dark" : "light";
  const change = () => {
    root.dataset.theme = next;
    syncTheme();
  };
  localStorage.setItem("theme", next);
  if (calm.matches) return change();

  const box = currentTarget.getBoundingClientRect();
  const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
  const reach = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));
  const transition = document.startViewTransition(change);
  // A second click skips the first reveal. That is fine, so ignore it.
  transition.ready.then(
    () =>
      root.animate(
        { clipPath: [`circle(0 at ${x}px ${y}px)`, `circle(${reach}px at ${x}px ${y}px)`] },
        { duration: 550, easing: "cubic-bezier(0.4, 0, 0.1, 1)", pseudoElement: "::view-transition-new(root)" },
      ),
    () => {},
  );
});
systemLight.addEventListener("change", syncTheme);

// ---- Start -----------------------------------------------------------------

chrome.storage.onChanged.addListener((changes, area) => {
  const target = area === "local" ? state : area === "session" ? live : null;
  if (!target) return;
  let changed = false;
  for (const key of Object.keys(target)) {
    if (!changes[key]) continue;
    target[key] = changes[key].newValue ?? (key === "proxies" ? [] : null);
    changed = true;
  }
  if (changed) render();
});

syncTheme();
$("#version").textContent = `v${chrome.runtime.getManifest().version}`;
const [saved, { draft, ...current }] = await Promise.all([
  chrome.storage.local.get(state),
  chrome.storage.session.get({ ...live, draft: null }),
]);
state = saved;
live = current;
document.body.classList.add("opening");
render();
if (draft) openSheet(state.proxies.find((proxy) => proxy.id === draft.id), draft.values);
send("check");
