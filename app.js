// ==========================================
// CONFIGURATION
// ==========================================
const TELEMETRY_TOPIC = "wireworks/bsit-demo-7f3a91c2/telemetry";
const COMMAND_TOPIC = "wireworks/bsit-demo-7f3a91c2/commands";

const HARD_MAX_CHANNELS = 16;
const DEFAULT_ACTIVE_WIRES = 4;
const MAX_HISTORY = 500;

const DEFAULTS = {
  maxChannels: 8,
  detectionIntervalSec: 5,
  minVoltageV: 3.0,
  brokerUrl: "wss://broker.hivemq.com:8884/mqtt",
  technicianEmail: "technician@example.com",
  managementEmail: "management@example.com",
  notifyTechnician: true,
  notifyManagement: true
};

const WIRE_COLORS = [
  "#d64545", "#2f6fed", "#e6a700", "#1f9d63",
  "#e57a2b", "#8b5cf6", "#0f9fb0", "#8a5a3c",
  "#db2777", "#0284c7", "#65a30d", "#9333ea",
  "#ea580c", "#0d9488", "#4f46e5", "#78716c"
];

const accounts = {
  admin: { password: "admin123", role: "Admin" },
  staff: { password: "staff123", role: "System Management" },
  technician: { password: "tech123", role: "Technician" }
};

// EmailJS credentials
const EMAILJS_PUBLIC_KEY = "pFQlphK6g0zcxDqYN";
const EMAILJS_SERVICE_ID = "service_b7uiiqq";
const EMAILJS_TEMPLATE_ID = "template_lrz2pr9";

if (typeof emailjs !== "undefined") {
  try {
    emailjs.init({ publicKey: EMAILJS_PUBLIC_KEY });
  } catch (err) {
    console.error("EmailJS init failed:", err);
  }
}

// ==========================================
// SAFE STORAGE & STATE
// ==========================================
const storageGet = key => { try { return localStorage.getItem(key); } catch { return null; } };
const storageSet = (key, val) => { try { localStorage.setItem(key, val); } catch { /* ignore */ } };
const storageRemove = key => { try { localStorage.removeItem(key); } catch { /* ignore */ } };

let settings = loadSettings();
let wires = loadWires(settings.maxChannels);
let history = loadHistory();

let currentUser = null;
let mqttClient = null;
let latestWireData = {};
let previousStatuses = {};
let lastSeen = {};
let staleFlags = {};
let acknowledgedFaults = {};
let faultsOnlyFilter = false;
let historyFilterMode = "ALL";
let pendingDeleteChannel = null;
let detectionTimerId = null;
let countdownTimerId = null;
let secondsUntilScan = settings.detectionIntervalSec;

function loadSettings() {
  const s = { ...DEFAULTS };
  const inRange = (v, min, max, int) =>
    typeof v === "number" && v >= min && v <= max && (!int || Number.isInteger(v));

  try {
    const raw = JSON.parse(storageGet("wireworks_settings") || "null") || {};
    if (inRange(raw.maxChannels, 1, HARD_MAX_CHANNELS, true)) s.maxChannels = raw.maxChannels;
    if (inRange(raw.detectionIntervalSec, 1, 60, true)) s.detectionIntervalSec = raw.detectionIntervalSec;
    if (inRange(raw.minVoltageV, 0, 24)) s.minVoltageV = raw.minVoltageV;

    ["brokerUrl", "technicianEmail", "managementEmail"].forEach(key => {
      if (typeof raw[key] === "string" && raw[key].trim()) s[key] = raw[key].trim();
    });
    ["notifyTechnician", "notifyManagement"].forEach(key => {
      if (typeof raw[key] === "boolean") s[key] = raw[key];
    });
  } catch { /* use defaults */ }

  return s;
}

function saveSettings() {
  storageSet("wireworks_settings", JSON.stringify(settings));
}

function loadWires(maxCh) {
  try {
    const saved = JSON.parse(storageGet("wireworks_wires") || "null");
    if (Array.isArray(saved)) {
      return saved
        .filter(w =>
          w &&
          Number.isInteger(w.channel) &&
          w.channel >= 1 &&
          w.channel <= maxCh &&
          typeof w.name === "string" &&
          w.name.trim().length > 0
        )
        .map(w => ({ channel: w.channel, name: w.name.trim().slice(0, 24) }))
        .sort((a, b) => a.channel - b.channel);
    }
  } catch { /* fall through to defaults */ }

  return Array.from({ length: Math.min(DEFAULT_ACTIVE_WIRES, maxCh) }, (_, i) => ({
    channel: i + 1,
    name: `Wire ${i + 1}`
  }));
}

function saveWires() {
  storageSet("wireworks_wires", JSON.stringify(wires));
}

function loadHistory() {
  try {
    const saved = JSON.parse(storageGet("wireworks_history") || "[]");
    return Array.isArray(saved) ? saved : [];
  } catch (e) {
    return [];
  }
}

function saveHistory() {
  storageSet("wireworks_history", JSON.stringify(history));
}

function wireColor(channel) {
  return WIRE_COLORS[(channel - 1) % WIRE_COLORS.length];
}

function wireName(channel) {
  const found = wires.find(w => w.channel === channel);
  return found ? found.name : `Wire ${channel}`;
}

function hasWire(channel) {
  return wires.some(w => w.channel === channel);
}

function esc(text) {
  return String(text ?? "").replace(/[&<>"']/g, c => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  }[c]));
}

// ==========================================
// ROLE PERMISSIONS & VIEW CUSTOMIZATION
// ==========================================
function isAdmin() {
  return Boolean(currentUser && currentUser.role === "Admin");
}

function isSystemManagement() {
  return Boolean(currentUser && currentUser.role === "System Management");
}

function isTechnician() {
  return Boolean(currentUser && currentUser.role === "Technician");
}

function canManageWires() {
  return isAdmin() || isSystemManagement();
}

function canClearRecords() {
  return isAdmin();
}

// ==========================================
// DOM ELEMENTS
// ==========================================
const $ = id => document.getElementById(id);

const loginPage = $("loginPage");
const dashboardPage = $("dashboardPage");
const loginForm = $("loginForm");
const loginError = $("loginError");
const wireGrid = $("wireGrid");
const addWireBtn = $("addWireBtn");
const openSettingsBtn = $("openSettingsBtn");
const faultsOnlyToggleBtn = $("faultsOnlyToggleBtn");
const historyFilterSelect = $("historyFilterSelect");
const testAllBtn = $("testAllBtn");
const logoutBtn = $("logoutBtn");
const clearHistoryBtn = $("clearHistoryBtn");
const exportLogBtn = $("exportLogBtn");
const exportFaultBtn = $("exportFaultBtn");

const manageDialog = $("manageDialog");
const addWireForm = $("addWireForm");
const newWireName = $("newWireName");
const newWireChannel = $("newWireChannel");
const wireList = $("wireList");
const manageMsg = $("manageMsg");

const settingsDialog = $("settingsDialog");
const settingsForm = $("settingsForm");
const maxChannelsInput = $("maxChannelsInput");
const detectionIntervalInput = $("detectionIntervalInput");
const voltageThresholdInput = $("voltageThresholdInput");
const brokerUrlInput = $("brokerUrlInput");
const technicianEmailInput = $("technicianEmailInput");
const managementEmailInput = $("managementEmailInput");
const notifyTechnicianCheck = $("notifyTechnicianCheck");
const notifyManagementCheck = $("notifyManagementCheck");
const settingsMsg = $("settingsMsg");

function showToast(message, type = "info") {
  const stack = $("toastStack");
  if (!stack) return;
  const el = document.createElement("div");
  el.className = `toast ${type}`;
  el.textContent = message;
  stack.appendChild(el);
  setTimeout(() => {
    el.style.opacity = "0";
    el.style.transform = "translateY(6px)";
    el.style.transition = "opacity 0.2s ease, transform 0.2s ease";
    setTimeout(() => el.remove(), 220);
  }, 3800);
}

// ==========================================
// LOGIN & LOGOUT
// ==========================================
document.querySelectorAll("[data-fill]").forEach(btn => {
  btn.addEventListener("click", () => {
    const key = btn.dataset.fill;
    const acc = accounts[key];
    if (!acc) return;
    $("username").value = key;
    $("password").value = acc.password;
    $("roleSelect").value = acc.role;
    loginError.textContent = "";
  });
});

loginForm.addEventListener("submit", event => {
  event.preventDefault();
  const username = $("username").value.trim();
  const password = $("password").value;
  const account = accounts[username];

 if (!account || account.password !== password) {
    loginError.textContent = "Invalid username or password.";
    return;
}

const selectedRole = $("roleSelect").value;

if (account.role !== selectedRole) {
    loginError.textContent = "The selected role does not match your account.";
    return;
}

  currentUser = { username, role: account.role };
  faultsOnlyFilter = false;
  historyFilterMode = "ALL";
  historyFilterSelect.value = "ALL";
  loginError.textContent = "";
  loginPage.classList.add("hidden");
  dashboardPage.classList.remove("hidden");

  applyRoleLayout();
  initializeDashboard();
  showToast(`Signed in as ${currentUser.role}.`, "ok");
});

logoutBtn.addEventListener("click", () => {
  stopDetectionLoop();
  if (mqttClient) {
    try { mqttClient.end(); } catch (e) { /* ignore */ }
    mqttClient = null;
  }
  document.body.classList.remove("role-admin", "role-management", "role-technician");
  currentUser = null;
  latestWireData = {};
  previousStatuses = {};
  lastSeen = {};
  staleFlags = {};
  acknowledgedFaults = {};
  faultsOnlyFilter = false;
  pendingDeleteChannel = null;

  dashboardPage.classList.add("hidden");
  loginPage.classList.remove("hidden");
  $("password").value = "";
});

function applyRoleLayout() {
  document.body.classList.remove("role-admin", "role-management", "role-technician");
  const badge = $("userDisplay");
  badge.className = "role-pill";
  badge.textContent = `${currentUser.username} · ${currentUser.role}`;

  if (isAdmin()) {
    document.body.classList.add("role-admin");
    badge.classList.add("admin");
    $("roleBannerTitle").textContent = "Admin Control Workspace";
    $("wireSectionTitle").textContent = "Wire status & diagnostics";
  } else if (isSystemManagement()) {
    document.body.classList.add("role-management");
    badge.classList.add("management");
    $("roleBannerTitle").textContent = "System Management Workspace";
    $("wireSectionTitle").textContent = "Managed wire lines";
  } else {
    document.body.classList.add("role-technician");
    badge.classList.add("technician");
    $("roleBannerTitle").textContent = "Technician Field Workspace";
    $("wireSectionTitle").textContent = "Field wire continuity";
  }

  addWireBtn.classList.toggle("hidden", !canManageWires());
  openSettingsBtn.classList.toggle("hidden", !canManageWires());
  clearHistoryBtn.classList.toggle("hidden", !canClearRecords());
  faultsOnlyToggleBtn.classList.toggle("hidden", !isTechnician());
  testAllBtn.classList.toggle("hidden", isTechnician());
  testAllBtn.disabled = !canManageWires();

  $("maxChannelsCard").classList.toggle("hidden", !isAdmin());
  $("brokerUrlCard").classList.toggle("hidden", !isAdmin());
  $("detectionIntervalCard").classList.toggle("hidden", !canManageWires());
  $("voltageThresholdCard").classList.toggle("hidden", !canManageWires());

  syncFaultsOnlyButton();
}

function syncFaultsOnlyButton() {
  faultsOnlyToggleBtn.textContent = faultsOnlyFilter ? "Show all wires" : "Show faults only";
}

faultsOnlyToggleBtn.addEventListener("click", () => {
  faultsOnlyFilter = !faultsOnlyFilter;
  syncFaultsOnlyButton();
  renderWires();
});

historyFilterSelect.addEventListener("change", () => {
  historyFilterMode = historyFilterSelect.value;
  renderHistory();
});

function initializeDashboard() {
  applySettingsLabels();
  renderWires();
  renderHistory();
  startDetectionLoop();
  connectMQTT(false);
}

function applySettingsLabels() {
  $("intervalBadge").textContent = `Interval: ${settings.detectionIntervalSec}s`;
  $("thresholdBadge").textContent = `Min V: ${Number(settings.minVoltageV).toFixed(2)}V`;
  $("maxChannelsLabel").textContent = `Max ${settings.maxChannels}`;
  $("detectionMeta").textContent = `Detection every ${settings.detectionIntervalSec}s`;
  $("techEmailBadge").textContent = settings.notifyTechnician ? settings.technicianEmail : "Off";
  $("mgmtEmailBadge").textContent = settings.notifyManagement ? settings.managementEmail : "Off";
}

// ==========================================
// DETECTION INTERVAL LOOP
// ==========================================
function stopDetectionLoop() {
  if (detectionTimerId) {
    clearInterval(detectionTimerId);
    detectionTimerId = null;
  }
  if (countdownTimerId) {
    clearInterval(countdownTimerId);
    countdownTimerId = null;
  }
}

// A wire with no new data for 3 intervals (min 15s) is flagged "No signal".
function checkSignal() {
  const limit = Math.max(15, settings.detectionIntervalSec * 3) * 1000;
  const now = Date.now();
  let changed = false;

  wires.forEach(w => {
    const id = `wire${w.channel}`;
    if (!lastSeen[id] || staleFlags[id] || now - lastSeen[id] <= limit) return;

    staleFlags[id] = true;
    changed = true;
    addHistory(
      w.channel, "NO SIGNAL", latestWireData[id]?.voltage ?? 0,
      `No data for ${Math.round((now - lastSeen[id]) / 1000)}s`
    );
    showToast(`No signal from ${w.name} (CH ${w.channel}).`, "err");
  });

  if (changed) renderWires();
}

function startDetectionLoop() {
  stopDetectionLoop();
  secondsUntilScan = settings.detectionIntervalSec;
  $("nextScanCountdown").textContent = `Next: ${secondsUntilScan}s`;

  countdownTimerId = setInterval(() => {
    if (!currentUser) return;
    checkSignal();
    secondsUntilScan = Math.max(0, secondsUntilScan - 1);
    $("nextScanCountdown").textContent = `Next: ${secondsUntilScan}s`;
  }, 1000);

  detectionTimerId = setInterval(() => {
    if (!currentUser) return;
    secondsUntilScan = settings.detectionIntervalSec;
    $("nextScanCountdown").textContent = `Next: ${secondsUntilScan}s`;
    if (mqttClient && mqttClient.connected) {
      mqttClient.publish(COMMAND_TOPIC, JSON.stringify({
        action: "poll",
        intervalSec: settings.detectionIntervalSec,
        minVoltageV: settings.minVoltageV
      }), err => {
        if (err) console.error("Poll publish failed:", err);
      });
    }
  }, settings.detectionIntervalSec * 1000);
}

// ==========================================
// RENDER WIRES & SUMMARY
// ==========================================
function wireView(id) {
  const data = latestWireData[id];
  if (!data) {
    return { cls: "waiting", text: "Waiting for data", voltage: "--", raw: "--", isFault: false };
  }
  if (staleFlags[id]) {
    return { cls: "nosignal", text: "No signal", voltage: "--", raw: "--", isFault: false };
  }
  const isFault = !data.connected;
  return {
    cls: data.connected ? "connected" : "fault",
    text: data.connected ? "Connected" : "Fault detected",
    voltage: `${Number(data.voltage).toFixed(2)} V`,
    raw: data.raw,
    isFault
  };
}

function renderWires() {
  let list = [...wires];

  if (isTechnician()) {
    list.sort((a, b) => {
      const aFault = wireView(`wire${a.channel}`).isFault ? 0 : 1;
      const bFault = wireView(`wire${b.channel}`).isFault ? 0 : 1;
      return aFault - bFault || a.channel - b.channel;
    });
    if (faultsOnlyFilter) {
      list = list.filter(w => wireView(`wire${w.channel}`).isFault);
    }
  }

  if (!list.length) {
    const msg = isTechnician() && faultsOnlyFilter
      ? "No active wire faults right now."
      : `No wires configured yet.${canManageWires() ? " Use “Add / manage wires” to add a channel." : ""}`;
    wireGrid.innerHTML = `<div class="empty">${esc(msg)}</div>`;
    updateSummary();
    return;
  }

  wireGrid.innerHTML = list.map(w => {
    const id = `wire${w.channel}`;
    const v = wireView(id);
    const showEdit = canManageWires();
    const showRaw = canManageWires();
    const ackInfo = v.isFault ? acknowledgedFaults[id] : null;

    const ackBadge = ackInfo
      ? `<span class="ack-pill" title="Acknowledged at ${esc(ackInfo.at)}">Ack: ${esc(ackInfo.by)}</span>`
      : "";

    const extraBtn = isTechnician() && v.isFault
      ? (!ackInfo
          ? `<button type="button" class="secondary ack-wire-btn" data-ack="${w.channel}">Ack fault</button>`
          : `<button type="button" class="secondary report-wire-btn" data-report="${w.channel}">Notify alert</button>`)
      : "";

    return `
      <article class="wire-card ${v.cls}" id="card-${id}" style="--wire:${esc(wireColor(w.channel))}">
        <div>
          <div class="wire-head">
            <span class="led" aria-hidden="true"></span>
            <h3>${esc(w.name)}</h3>
            ${showEdit
              ? `<button type="button" class="edit-wire-btn secondary sm" data-channel="${w.channel}">Edit</button>`
              : ""}
          </div>
          <div class="wire-status-row">
            <span class="status ${v.cls}" id="status-${id}">${v.text}</span>
            ${ackBadge}
            <span class="ch-tag mono">CH ${w.channel}</span>
          </div>
          <div class="voltage" id="voltage-${id}">${v.voltage}</div>
          <div class="wire-details">
            ${showRaw ? `<span>Raw: <b class="mono" id="raw-${id}">${esc(v.raw)}</b></span>` : `<span>Mode: <b>Field check</b></span>`}
            <span>Slot: <b class="mono">${w.channel}/${settings.maxChannels}</b></span>
          </div>
        </div>
        <div class="card-actions">
          <button type="button" class="test-wire-btn secondary" data-wire="${id}">Test wire</button>
          ${extraBtn}
        </div>
      </article>`;
  }).join("");

  updateSummary();
}

function updateWireCard(channel) {
  const id = `wire${channel}`;
  const card = $(`card-${id}`);
  if (!card) return;
  const v = wireView(id);
  card.className = `wire-card ${v.cls}`;
  const statusEl = $(`status-${id}`);
  statusEl.className = `status ${v.cls}`;
  statusEl.textContent = v.text;
  $(`voltage-${id}`).textContent = v.voltage;
  const rawEl = $(`raw-${id}`);
  if (rawEl) rawEl.textContent = v.raw;
}

function updateSummary() {
  let connected = 0;
  let faulty = 0;
  let ackCount = 0;
  let noSignal = 0;

  wires.forEach(w => {
    const id = `wire${w.channel}`;
    const data = latestWireData[id];
    if (!data) return;
    if (staleFlags[id]) {
      noSignal++;
    } else if (data.connected) {
      connected++;
    } else {
      faulty++;
      if (acknowledgedFaults[id]) ackCount++;
    }
  });

  const freeSlots = Math.max(0, settings.maxChannels - wires.length);
  $("totalWires").textContent = String(wires.length);
  $("freeChannelsMeta").textContent = `${freeSlots} of ${settings.maxChannels} channels free`;
  $("connectedCount").textContent = String(connected);
  $("faultCount").textContent = String(faulty);
  $("detectionMeta").textContent = noSignal
    ? `${noSignal} wire${noSignal > 1 ? "s" : ""} with no signal`
    : `Detection every ${settings.detectionIntervalSec}s`;
  $("ackCountLabel").textContent = `${ackCount} ack`;
  $("faultSummaryMeta").textContent = faulty > 0
    ? `${faulty} fault${faulty > 1 ? "s" : ""} (${ackCount} acknowledged)`
    : "No active faults";
  $("faultSummaryCard").classList.toggle("alert", faulty > 0);
}

// ==========================================
// ADD / RENAME / DELETE WIRES
// ==========================================
function showManageMsg(text, ok = false) {
  manageMsg.textContent = text;
  manageMsg.className = ok ? "msg ok" : "msg";
}

function nameTaken(name, exceptChannel) {
  return wires.some(w =>
    w.channel !== exceptChannel &&
    w.name.toLowerCase() === name.toLowerCase()
  );
}

function renderManage() {
  const free = Array.from({ length: settings.maxChannels }, (_, i) => i + 1)
    .filter(c => !hasWire(c));

  newWireChannel.innerHTML = free
    .map(c => `<option value="${c}">Channel ${c}</option>`)
    .join("");

  const noSlots = free.length === 0;
  newWireName.disabled = noSlots;
  newWireChannel.disabled = noSlots;
  addWireForm.querySelector('button[type="submit"]').disabled = noSlots;
  newWireName.placeholder = noSlots
    ? `All ${settings.maxChannels} channels are in use`
    : "Wire name, e.g. Garage lights";

  wireList.innerHTML = wires.length
    ? wires.map(w => {
        const confirmRow = pendingDeleteChannel === w.channel
          ? `<div class="confirm-box">
               <span>Delete <b>${esc(w.name)}</b> (Channel ${w.channel})? Past history stays intact.</span>
               <div class="confirm-actions">
                 <button type="button" class="danger-solid sm" data-confirm-delete="${w.channel}">Confirm delete</button>
                 <button type="button" class="secondary sm" data-cancel-delete="${w.channel}">Cancel</button>
               </div>
             </div>`
          : "";

        return `
          <form class="wire-row" data-channel="${w.channel}">
            <span class="chip" style="background:${esc(wireColor(w.channel))}"></span>
            <span class="row-ch">Channel ${w.channel}</span>
            <input type="text" value="${esc(w.name)}" maxlength="24" required
              aria-label="Wire name for channel ${w.channel}">
            <button type="submit" class="secondary sm">Rename</button>
            <button type="button" class="danger sm" data-delete="${w.channel}">Delete</button>
            ${confirmRow}
          </form>`;
      }).join("")
    : `<p class="notice">No wires configured yet. Add one above.</p>`;
}

function openManageModal(focusChannel = null) {
  if (!canManageWires()) return;
  pendingDeleteChannel = null;
  showManageMsg("");
  renderManage();
  if (!manageDialog.open) {
    manageDialog.showModal();
  }
  if (focusChannel !== null) {
    const input = wireList.querySelector(`[data-channel="${focusChannel}"] input`);
    if (input) {
      input.focus();
      input.select();
    }
  }
}

addWireBtn.addEventListener("click", () => openManageModal(null));
$("closeManageBtn").addEventListener("click", () => manageDialog.close());
$("closeManageX").addEventListener("click", () => manageDialog.close());

addWireForm.addEventListener("submit", event => {
  event.preventDefault();
  if (!canManageWires()) return;

  const name = newWireName.value.trim();
  const channel = Number(newWireChannel.value);

  if (!name) return showManageMsg("Enter a wire name.");
  if (!Number.isInteger(channel) || channel < 1 || channel > settings.maxChannels) {
    return showManageMsg(`Channel must be between 1 and ${settings.maxChannels}.`);
  }
  if (hasWire(channel)) return showManageMsg("That channel is already in use.");
  if (nameTaken(name, channel)) return showManageMsg("Another wire already uses that name.");

  wires.push({ channel, name });
  wires.sort((a, b) => a.channel - b.channel);
  saveWires();

  addWireForm.reset();
  renderWires();
  renderManage();
  showManageMsg(`Added “${name}” on Channel ${channel}.`, true);
  showToast(`Added “${name}” (Channel ${channel}).`, "ok");
});

wireList.addEventListener("submit", event => {
  event.preventDefault();
  if (!canManageWires()) return;

  const row = event.target.closest(".wire-row");
  if (!row) return;
  const channel = Number(row.dataset.channel);
  const input = row.querySelector("input");
  const name = input ? input.value.trim() : "";
  const wire = wires.find(w => w.channel === channel);

  if (!wire || !name) return showManageMsg("Wire name cannot be empty.");
  if (wire.name === name) return showManageMsg("No name change detected.");
  if (nameTaken(name, channel)) return showManageMsg("Another wire already uses that name.");

  wire.name = name;
  saveWires();
  renderWires();
  renderManage();
  showManageMsg(`Renamed Channel ${channel} to “${name}”.`, true);
  showToast(`Renamed Channel ${channel} to “${name}”.`, "ok");
});

wireList.addEventListener("click", event => {
  if (!canManageWires()) return;

  const delBtn = event.target.closest("[data-delete]");
  if (delBtn) {
    pendingDeleteChannel = Number(delBtn.dataset.delete);
    renderManage();
    return;
  }

  const cancelBtn = event.target.closest("[data-cancel-delete]");
  if (cancelBtn) {
    pendingDeleteChannel = null;
    renderManage();
    return;
  }

  const confirmBtn = event.target.closest("[data-confirm-delete]");
  if (confirmBtn) {
    const channel = Number(confirmBtn.dataset.confirmDelete);
    const targetWire = wires.find(w => w.channel === channel);
    const removedName = targetWire ? targetWire.name : `Wire ${channel}`;

    wires = wires.filter(w => w.channel !== channel);
    delete latestWireData[`wire${channel}`];
    delete previousStatuses[`wire${channel}`];
    delete lastSeen[`wire${channel}`];
    delete staleFlags[`wire${channel}`];
    delete acknowledgedFaults[`wire${channel}`];
    pendingDeleteChannel = null;
    saveWires();

    renderWires();
    renderManage();
    showManageMsg(`Deleted “${removedName}” from Channel ${channel}.`, true);
    showToast(`Deleted “${removedName}”.`, "ok");
  }
});

// ==========================================
// SETTINGS (MAX CHANNELS, INTERVAL, VOLTAGE, BROKER & EMAILJS)
// ==========================================
function showSettingsMsg(text, ok = false) {
  settingsMsg.textContent = text;
  settingsMsg.className = ok ? "msg ok" : "msg";
}

function fillSettingsForm(s) {
  maxChannelsInput.value = s.maxChannels;
  detectionIntervalInput.value = s.detectionIntervalSec;
  voltageThresholdInput.value = s.minVoltageV;
  brokerUrlInput.value = s.brokerUrl;
  technicianEmailInput.value = s.technicianEmail;
  managementEmailInput.value = s.managementEmail;
  notifyTechnicianCheck.checked = s.notifyTechnician;
  notifyManagementCheck.checked = s.notifyManagement;
}

function openSettingsModal() {
  if (!canManageWires()) return;
  showSettingsMsg("");
  fillSettingsForm(settings);
  if (!settingsDialog.open) {
    settingsDialog.showModal();
  }
}

openSettingsBtn.addEventListener("click", openSettingsModal);
$("cancelSettingsBtn").addEventListener("click", () => settingsDialog.close());
$("closeSettingsX").addEventListener("click", () => settingsDialog.close());

$("resetSettingsBtn").addEventListener("click", () => {
  fillSettingsForm(DEFAULTS);
  showSettingsMsg("Defaults loaded. Click Save settings to apply.", true);
});

settingsForm.addEventListener("submit", event => {
  event.preventDefault();
  if (!canManageWires()) return;

  const nextMax = isAdmin() ? Number(maxChannelsInput.value) : settings.maxChannels;
  const nextInterval = Number(detectionIntervalInput.value);
  const nextVoltage = Number(voltageThresholdInput.value);
  const nextBroker = isAdmin() ? brokerUrlInput.value.trim() : settings.brokerUrl;
  const nextTechEmail = technicianEmailInput.value.trim();
  const nextMgmtEmail = managementEmailInput.value.trim();
  const nextNotifyTech = notifyTechnicianCheck.checked;
  const nextNotifyMgmt = notifyManagementCheck.checked;

  if (!Number.isInteger(nextMax) || nextMax < 1 || nextMax > HARD_MAX_CHANNELS) {
    return showSettingsMsg(`Maximum channels must be a whole number from 1 to ${HARD_MAX_CHANNELS}.`);
  }
  if (!Number.isInteger(nextInterval) || nextInterval < 1 || nextInterval > 60) {
    return showSettingsMsg("Detection interval must be a whole number from 1 to 60 seconds.");
  }
  if (!Number.isFinite(nextVoltage) || nextVoltage < 0 || nextVoltage > 24) {
    return showSettingsMsg("Minimum fault voltage must be between 0 and 24 V.");
  }
  if (isAdmin() && !nextBroker.startsWith("wss://")) {
    return showSettingsMsg("MQTT broker URL must start with wss://");
  }
  if (nextNotifyTech && !nextTechEmail.includes("@")) {
    return showSettingsMsg("Enter a valid Technician email address.");
  }
  if (nextNotifyMgmt && !nextMgmtEmail.includes("@")) {
    return showSettingsMsg("Enter a valid System Management email address.");
  }

  let removedCount = 0;
  if (isAdmin()) {
    const outOfRange = wires.filter(w => w.channel > nextMax);
    if (outOfRange.length > 0) {
      removedCount = outOfRange.length;
      wires = wires.filter(w => w.channel <= nextMax);
      outOfRange.forEach(w => {
        delete latestWireData[`wire${w.channel}`];
        delete previousStatuses[`wire${w.channel}`];
    delete lastSeen[`wire${w.channel}`];
    delete staleFlags[`wire${w.channel}`];
        delete acknowledgedFaults[`wire${w.channel}`];
      });
      saveWires();
    }
  }

  const brokerChanged = isAdmin() && nextBroker !== settings.brokerUrl;

  settings = {
    maxChannels: nextMax,
    detectionIntervalSec: nextInterval,
    minVoltageV: nextVoltage,
    brokerUrl: nextBroker || DEFAULTS.brokerUrl,
    technicianEmail: nextTechEmail || DEFAULTS.technicianEmail,
    managementEmail: nextMgmtEmail || DEFAULTS.managementEmail,
    notifyTechnician: nextNotifyTech,
    notifyManagement: nextNotifyMgmt
  };
  saveSettings();
  applySettingsLabels();
  startDetectionLoop();
  renderWires();

  if (brokerChanged) {
    connectMQTT(true);
  }

  const note = removedCount > 0
    ? `Saved (removed ${removedCount} wire(s) above channel ${nextMax}).`
    : "Settings saved.";
  showSettingsMsg(note, true);
  showToast(note, "ok");
  settingsDialog.close();
});

// ==========================================
// TEST COMMANDS, TECHNICIAN TRIAGE & TELEMETRY
// ==========================================
wireGrid.addEventListener("click", event => {
  const edit = event.target.closest(".edit-wire-btn");
  if (edit && canManageWires()) {
    openManageModal(Number(edit.dataset.channel));
    return;
  }

  const ackBtn = event.target.closest("[data-ack]");
  if (ackBtn && isTechnician()) {
    const ch = Number(ackBtn.dataset.ack);
    const id = `wire${ch}`;
    const who = currentUser ? currentUser.username : "technician";
    const at = new Date().toLocaleTimeString();
    acknowledgedFaults[id] = { by: who, at };
    addHistory(ch, "FAULT", latestWireData[id]?.voltage ?? 0, `Acknowledged by ${who}`);
    renderWires();
    showToast(`Acknowledged fault on ${wireName(ch)} (CH ${ch}).`, "ok");
    return;
  }

  const reportBtn = event.target.closest("[data-report]");
  if (reportBtn && isTechnician()) {
    const ch = Number(reportBtn.dataset.report);
    const v = latestWireData[`wire${ch}`]?.voltage ?? 0;
    dispatchFaultNotifications(`${wireName(ch)} (Channel ${ch}) — Field Report`, v);
    return;
  }

  const button = event.target.closest(".test-wire-btn");
  if (!button) return;

  const wireId = button.dataset.wire;
  const ch = Number(wireId.replace("wire", ""));
  publishCommand({ action: "test", wireId });
  applyLocalTestReading(ch);
});

testAllBtn.addEventListener("click", () => {
  if (!canManageWires()) return;
  if (!wires.length) {
    showToast("No wires configured to test.", "err");
    return;
  }
  publishCommand({ action: "test" });
  wires.forEach(w => applyLocalTestReading(w.channel));
});

function applyLocalTestReading(channel) {
  // With a live broker connection the ESP32 gives the real readings.
  if (!hasWire(channel) || (mqttClient && mqttClient.connected)) return;
  const id = `wire${channel}`;
  const prev = latestWireData[id];
  const nextConnected = prev ? !prev.connected : true;
  const nominalV = Math.max(settings.minVoltageV + 0.85, 4.85 + (channel % 4) * 0.08);
  const voltage = nextConnected ? Number(nominalV.toFixed(2)) : 0.12;
  const raw = nextConnected ? 980 + channel * 6 : 24;

  processTelemetryItem({
    id: channel,
    connected: nextConnected,
    voltage,
    raw
  });
}

function publishCommand(command) {
  if (!mqttClient || !mqttClient.connected) return;
  mqttClient.publish(COMMAND_TOPIC, JSON.stringify(command), error => {
    if (error) console.error("Command publishing failed:", error);
  });
}

// ==========================================
// REAL EMAILJS DISPATCH (TECHNICIAN & SYSTEM MANAGEMENT)
// ==========================================
async function dispatchFaultNotifications(label, voltage) {
  if (typeof emailjs === "undefined") {
    showToast("EmailJS library not loaded.", "err");
    return;
  }

  // One email per unique, real address (skips duplicates and example.com placeholders).
  const recipients = [];
  const addRecipient = (role, email) => {
    const to = (email || "").trim();
    if (!to || /@example\.com$/i.test(to)) return;
    if (recipients.some(r => r.to_email.toLowerCase() === to.toLowerCase())) return;
    recipients.push({ role, to_email: to });
  };
  if (settings.notifyTechnician) addRecipient("Technician", settings.technicianEmail);
  if (settings.notifyManagement) addRecipient("System Management", settings.managementEmail);

  if (!recipients.length) {
    showToast("No valid alert email. Set a real Technician or System Management email in Settings.", "err");
    return;
  }

  // If another open tab already sent this alert a moment ago, don't send it again.
  const alertKey = `wireworks_alert_${label}`;
  if (Date.now() - Number(storageGet(alertKey) || 0) < 10000) return;
  storageSet(alertKey, String(Date.now()));

  const baseParams = {
    wire_id: label,
    voltage: `${Number(voltage).toFixed(2)} V`,
    detected_at: new Date().toLocaleString(),
    message: "A faulty or disconnected wire has been detected."
  };

  const sentRoles = [];
  const failedRoles = [];

  for (const r of recipients) {
    try {
      await emailjs.send(
        EMAILJS_SERVICE_ID,
        EMAILJS_TEMPLATE_ID,
        {
          ...baseParams,
          to_email: r.to_email,
          recipient_email: r.to_email,
          recipient_role: r.role
        }
      );
      sentRoles.push(`${r.role} (${r.to_email})`);
    } catch (err) {
      console.error(`EmailJS error for ${r.role}:`, err);
      failedRoles.push(`${r.role} (${err?.text || err?.message || "send failed"})`);
    }
  }

  if (sentRoles.length && !failedRoles.length) {
    showToast(`Email sent to ${sentRoles.join(" & ")}.`, "ok");
  } else if (sentRoles.length && failedRoles.length) {
    showToast(`Sent to ${sentRoles.join(", ")}; failed for ${failedRoles.join(", ")}.`, "err");
  } else {
    showToast(`EmailJS failed: ${failedRoles.join(", ")}.`, "err");
  }
}

// ==========================================
// MQTT CLIENT
// ==========================================
function connectMQTT(reconnectFresh = false) {
  if (reconnectFresh && mqttClient) {
    try { mqttClient.end(true); } catch (e) { /* ignore */ }
    mqttClient = null;
  }
  if (mqttClient) return;

  const mqttStatus = $("mqttStatus");
  if (typeof mqtt === "undefined") {
    mqttStatus.textContent = "Local ready";
    return;
  }

  mqttStatus.textContent = "Connecting...";

  try {
    mqttClient = mqtt.connect(settings.brokerUrl, {
      clientId: "wireworks_dashboard_" + Math.random().toString(16).slice(2, 10),
      clean: true,
      connectTimeout: 8000,
      reconnectPeriod: 4000
    });
  } catch (e) {
    mqttStatus.textContent = "Local ready";
    return;
  }

  mqttClient.on("connect", () => {
    mqttStatus.textContent = "Online";
    mqttClient.subscribe(TELEMETRY_TOPIC, err => {
      if (err) console.error("Subscription failed:", err);
    });
  });

  mqttClient.on("reconnect", () => {
    mqttStatus.textContent = "Reconnecting...";
  });

  mqttClient.on("offline", () => {
    mqttStatus.textContent = "Offline";
  });

  mqttClient.on("error", () => {
    mqttStatus.textContent = "Local ready";
  });

  mqttClient.on("message", (topic, message) => {
    if (topic !== TELEMETRY_TOPIC) return;
    try {
      const payload = JSON.parse(message.toString());
      const items = payload.wires || payload.channels || [];
      if (!Array.isArray(items)) return;
      items.forEach(processTelemetryItem);
      updateSummary();
    } catch (error) {
      console.error("Invalid telemetry message:", error);
    }
  });
}

function processTelemetryItem(item) {
  // Accepts both 1 and "wire1" as the channel id.
  const channel = Number(String(item.id).replace(/^wire/i, ""));
  if (!Number.isInteger(channel) || !hasWire(channel)) return;

  const id = `wire${channel}`;
  const rawConnected =
    item.connected === true ||
    item.connected === 1 ||
    item.connected === "true";

  const voltageValue = Number(
    item.voltage !== undefined
      ? item.voltage
      : Number(item.millivolts || 0) / 1000
  );
  const voltage = Number.isFinite(voltageValue) ? voltageValue : 0;
  const connected = rawConnected && voltage >= settings.minVoltageV;

  const oldStatus = previousStatuses[id];
  const newStatus = connected ? "CONNECTED" : "FAULT";

  if (connected) {
    delete acknowledgedFaults[id];
  }

  const wasStale = Boolean(staleFlags[id]);
  lastSeen[id] = Date.now();
  staleFlags[id] = false;

  latestWireData[id] = {
    connected,
    voltage,
    raw: item.raw !== undefined ? item.raw : "--"
  };

  const note = !rawConnected
    ? "Open circuit"
    : (!connected ? `Below ${Number(settings.minVoltageV).toFixed(2)}V` : "Nominal");

  const changed = oldStatus !== newStatus && (oldStatus !== undefined || !connected);
  if (changed) {
    addHistory(channel, newStatus, voltage, note);
  } else if (wasStale) {
    addHistory(channel, newStatus, voltage, "Signal restored");
  }

  if (newStatus === "FAULT" && oldStatus !== "FAULT") {
    dispatchFaultNotifications(`${wireName(channel)} (Channel ${channel})`, voltage);
  }

  previousStatuses[id] = newStatus;
  if (isTechnician()) {
    renderWires();
  } else {
    updateWireCard(channel);
    updateSummary();
  }
}

// ==========================================
// HISTORY & CSV EXPORTS
// ==========================================
function addHistory(channel, status, voltage, note = "") {
  history.unshift({
    date: new Date().toLocaleString(),
    wire: wireName(channel),
    channel,
    status,
    voltage: `${Number(voltage).toFixed(2)} V`,
    note
  });

  history = history.slice(0, MAX_HISTORY);
  saveHistory();
  renderHistory();
}

function filteredHistory() {
  if (historyFilterMode === "FAULT") {
    return history.filter(item => item.status === "FAULT");
  }
  if (historyFilterMode === "CONNECTED") {
    return history.filter(item => item.status === "CONNECTED");
  }
  return history;
}

function renderHistory() {
  const body = $("historyBody");
  const rows = filteredHistory();
  if (!rows.length) {
    body.innerHTML = `<tr><td colspan="6">No matching history entries.</td></tr>`;
    return;
  }

  body.innerHTML = rows.map(item => {
    const [cls, label] = {
      "FAULT": ["fault", "Fault"],
      "NO SIGNAL": ["nosignal", "No signal"]
    }[item.status] || ["connected", "Connected"];
    return `
      <tr>
        <td class="mono">${esc(item.date)}</td>
        <td>${esc(item.wire)}</td>
        <td class="mono">${esc(item.channel ?? "--")}</td>
        <td><span class="pill ${cls}">${label}</span></td>
        <td class="mono">${esc(item.voltage)}</td>
        <td>${esc(item.note || "--")}</td>
      </tr>`;
  }).join("");
}

clearHistoryBtn.addEventListener("click", () => {
  if (!canClearRecords()) return;
  if (!history.length) {
    showToast("History is already empty.", "info");
    return;
  }
  history = [];
  acknowledgedFaults = {};
  storageRemove("wireworks_history");
  renderHistory();
  renderWires();
  showToast("Cleared detection history.", "ok");
});

function csvCell(value) {
  let text = String(value ?? "");
  if (/^[=+\-@]/.test(text)) text = "'" + text;
  return `"${text.replace(/"/g, '""')}"`;
}

function downloadCSV(filename, rows) {
  const csv = rows.map(row => row.map(csvCell).join(",")).join("\r\n");
  const blob = new Blob(["\ufeff" + csv], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 500);
}

function exportHistory(faultsOnly) {
  const rows = faultsOnly
    ? history.filter(item => item.status === "FAULT")
    : filteredHistory();

  if (!rows.length) {
    showToast(
      faultsOnly
        ? "No fault records available to export yet."
        : "No log entries available to export yet.",
      "err"
    );
    return;
  }

  const stamp = new Date().toISOString().slice(0, 10);
  const slug = faultsOnly ? "fault-record" : "log";
  downloadCSV(`wireworks-${slug}-${stamp}.csv`, [
    ["Date and Time", "Wire", "Channel", "Status", "Voltage", "Notes"],
    ...rows.map(item => [
      item.date,
      item.wire,
      item.channel ?? "",
      item.status,
      item.voltage,
      item.note || ""
    ])
  ]);

  showToast(
    faultsOnly
      ? `Exported ${rows.length} fault record(s).`
      : `Exported ${rows.length} log entry(ies).`,
    "ok"
  );
}

exportLogBtn.addEventListener("click", () => exportHistory(false));
exportFaultBtn.addEventListener("click", () => exportHistory(true));
const togglePassword = document.getElementById("togglePassword");

if (togglePassword) {
    togglePassword.addEventListener("click", () => {
        const password = document.getElementById("password");

        if (password.type === "password") {
            password.type = "text";
            togglePassword.textContent = "Hide";
        } else {
            password.type = "password";
            togglePassword.textContent = "Show";
        }
    });
}
