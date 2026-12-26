"use strict";

const fs = require("node:fs");
const path = require("node:path");

// doimus-cleaning-planner — local robot-vacuum coordinator. It starts vacuums
// when the house is empty inside the cleaning hours, pauses a clean it started
// when someone comes home, resumes on the next empty window, and respects hand
// changes. It commands only vacuums that declare `on` / `paused`.

const STATUS_ID = "doimus-cleaning-planner";
const PEOPLE_ID = "people-at-home";
const DATA_FILE = "doimus-cleaning-planner.json";

const STATUS_UI = {
  sections: [
    {
      rows: [
        { type: "value", key: "status_text", label: "Status" },
        { type: "value", key: "mode", label: "Mode" },
        { type: "value", key: "cleaning", label: "Cleaning" },
        { type: "value", key: "runs_today", label: "Runs today" },
        { type: "value", key: "details", label: "Vacuums and schedule", format: "long_text" },
      ],
    },
  ],
};

let state = null;
let clockOverride = null;

function nowMs() {
  return clockOverride ? clockOverride() : Date.now();
}

function log(level, message) {
  if (state && state.api && typeof state.api.log === "function") {
    state.api.log(level, `[Cleaning Planner] ${message}`);
  }
}

function notify(current, body) {
  if (!current || !current.cfg.notify) return;
  if (typeof current.api.notify !== "function") return;
  current.api.notify("Cleaning Planner", body, { deviceId: STATUS_ID });
}

function dataFile() {
  const dir = process.env.DOIMUS_DATA || path.join(process.env.HOME || ".", ".doimus");
  return path.join(dir, DATA_FILE);
}

function loadData() {
  try {
    const raw = JSON.parse(fs.readFileSync(dataFile(), "utf8"));
    return {
      enabled: typeof raw.enabled === "boolean" ? raw.enabled : true,
      runs: raw.runs && typeof raw.runs === "object" ? raw.runs : { date: "", count: 0 },
      owned: Array.isArray(raw.owned) ? raw.owned : [],
      pausedByUs: Array.isArray(raw.pausedByUs) ? raw.pausedByUs : [],
    };
  } catch {
    return { enabled: true, runs: { date: "", count: 0 }, owned: [], pausedByUs: [] };
  }
}

function saveData(current) {
  const file = dataFile();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({
      enabled: current.enabled,
      runs: current.data.runs,
      owned: [...current.owned],
      pausedByUs: [...current.pausedByUs],
    }), { mode: 0o600 });
    fs.renameSync(tmp, file);
    current.dirty = false;
  } catch (error) {
    log("warn", `could not persist cleaning data: ${error.message}`);
  }
}

function num(value, fallback) {
  if (value === "" || value === null || value === undefined) return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function clamp(n, lo, hi) {
  return Math.min(hi, Math.max(lo, n));
}

function truthyOn(value) {
  return value === true || value === 1 || value === "1" || value === "true";
}

function parseClock(text) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(text || "").trim());
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return null;
  return hour * 60 + minute;
}

function localParts(now, timezone) {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).formatToParts(new Date(now));
    const pick = (type) => parts.find((p) => p.type === type).value;
    const hour = Number(pick("hour")) % 24;
    return {
      date: `${pick("year")}-${pick("month")}-${pick("day")}`,
      minutes: hour * 60 + Number(pick("minute")),
    };
  } catch {
    const d = new Date(now);
    return {
      date: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`,
      minutes: d.getHours() * 60 + d.getMinutes(),
    };
  }
}

function clockText(minutes) {
  const h = Math.floor(minutes / 60) % 24;
  const m = minutes % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

function readConfig(raw) {
  const cfg = raw && typeof raw === "object" ? raw : {};
  const defaultTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const earliest = parseClock(cfg.earliest_time || "09:00") ?? 9 * 60;
  const latest = parseClock(cfg.latest_time || "18:00") ?? 18 * 60;
  return {
    runWhenAway: cfg.run_when_away !== false,
    awayDelayMs: clamp(num(cfg.away_delay_minutes, 10), 0, 240) * 60000,
    earliest,
    latest,
    earliestText: clockText(earliest),
    latestText: clockText(latest),
    maxRuns: clamp(Math.round(num(cfg.max_runs_per_day, 1)), 1, 10),
    minBattery: clamp(Math.round(num(cfg.min_battery_percent, 20)), 0, 100),
    pauseOnArrival: cfg.pause_on_arrival !== false,
    notify: cfg.notify !== false,
    overrideMs: clamp(num(cfg.override_minutes, 30), 0, 480) * 60000,
    intervalMs: clamp(num(cfg.interval_seconds, 60), 15, 3600) * 1000,
    timezone: String(cfg.timezone || "").trim() || defaultTz,
  };
}

function noteMirror(current, device) {
  const id = device && (device.id || device.deviceId);
  if (!id || id === STATUS_ID) return null;
  let entry = current.mirror.get(id);
  if (!entry) {
    entry = { id, name: "", type: "", room: "", capabilities: [], state: {}, virtual: false };
    current.mirror.set(id, entry);
  }
  if (device.name !== undefined) entry.name = String(device.name);
  if (device.type !== undefined) entry.type = String(device.type);
  if (typeof device.room === "string") entry.room = device.room.trim();
  if (device.metadata && device.metadata.virtual !== undefined) entry.virtual = Boolean(device.metadata.virtual);
  if (Array.isArray(device.capabilities)) entry.capabilities = device.capabilities.slice();
  if (device.state && typeof device.state === "object") {
    for (const [key, value] of Object.entries(device.state)) {
      if (value !== null && value !== undefined) entry.state[key] = value;
    }
  }
  return entry;
}

function labelFor(entry) {
  return (entry && (entry.name || entry.id)) || "";
}

function isVacuum(entry) {
  return Boolean(entry) && !entry.virtual && entry.id !== STATUS_ID &&
    entry.type === "vacuum" && entry.capabilities.includes("on");
}

function peopleHome(current) {
  const direct = current.mirror.get(PEOPLE_ID);
  const candidates = direct ? [direct] : [...current.mirror.values()];
  for (const entry of candidates) {
    if (entry.id !== PEOPLE_ID && !entry.capabilities.includes("people_home")) continue;
    const value = num(entry.state.people_home, null);
    if (value !== null) return Math.round(value);
  }
  return null;
}

function withinHours(minutes, cfg) {
  if (cfg.earliest <= cfg.latest) return minutes >= cfg.earliest && minutes < cfg.latest;
  return minutes >= cfg.earliest || minutes < cfg.latest;
}

function isCleaning(entry) {
  return truthyOn(entry.state.on) && !truthyOn(entry.state.paused);
}

function evaluate(current) {
  if (!current || current.stopped) return;
  const now = Number(current.now());
  const cfg = current.cfg;
  const local = localParts(now, cfg.timezone);
  const home = peopleHome(current);
  const vacuums = [...current.mirror.values()].filter(isVacuum);

  if (current.data.runs.date !== local.date) {
    current.data.runs = { date: local.date, count: 0 };
    current.dirty = true;
  }
  if (home === 0) {
    if (current.awaySince === null) current.awaySince = now;
  } else {
    current.awaySince = null;
  }

  const validIds = new Set(vacuums.map((entry) => entry.id));
  for (const id of [...current.owned]) if (!validIds.has(id)) current.owned.delete(id);
  for (const id of [...current.pausedByUs]) if (!validIds.has(id)) current.pausedByUs.delete(id);

  const statuses = [];
  let changedText = "";
  const inHours = withinHours(local.minutes, cfg);

  if (current.enabled) {
    for (const entry of vacuums) {
      const id = entry.id;
      const override = (current.overrides.get(id) || 0) > now;
      const cleaning = isCleaning(entry);
      const paused = truthyOn(entry.state.paused);
      const hasPaused = entry.capabilities.includes("paused");
      const owned = current.owned.has(id);
      const pausedByUs = current.pausedByUs.has(id);

      if (override) {
        statuses.push({ entry, text: "left alone after a hand change" });
        continue;
      }
      if (!cleaning && !paused && owned) {
        current.owned.delete(id);
        current.dirty = true;
        if (!changedText) changedText = `${labelFor(entry)} finished cleaning`;
        notify(current, `${labelFor(entry)} finished cleaning`);
      }
      if (pausedByUs && !paused) {
        current.pausedByUs.delete(id);
        current.dirty = true;
      }

      if (home !== null && home > 0) {
        if (cfg.pauseOnArrival && owned && cleaning && hasPaused) {
          current.api.setDeviceValue(id, "paused", true);
          entry.state.paused = true;
          current.lastIssued.set(`${id}:paused`, { value: true, at: now });
          current.owned.delete(id);
          current.pausedByUs.add(id);
          current.dirty = true;
          changedText = `${labelFor(entry)} paused — someone came home`;
          notify(current, changedText);
          statuses.push({ entry, text: "paused after someone came home" });
        } else if (pausedByUs) {
          statuses.push({ entry, text: "paused until the next empty window" });
        } else if (cleaning) {
          statuses.push({ entry, text: "cleaning (not started by the planner)" });
        } else {
          statuses.push({ entry, text: "waiting for an empty house" });
        }
        continue;
      }

      if (home === 0) {
        if (pausedByUs && paused && hasPaused) {
          current.api.setDeviceValue(id, "paused", false);
          entry.state.paused = false;
          current.lastIssued.set(`${id}:paused`, { value: false, at: now });
          current.pausedByUs.delete(id);
          current.owned.add(id);
          current.dirty = true;
          changedText = `${labelFor(entry)} resumed — nobody is home`;
          notify(current, changedText);
          statuses.push({ entry, text: "resumed cleaning" });
          continue;
        }
        if (cleaning) {
          statuses.push({ entry, text: owned ? "cleaning while you are away" : "cleaning (not started by the planner)" });
          continue;
        }
        if (paused) {
          statuses.push({ entry, text: "paused by hand" });
          continue;
        }
        const battery = num(entry.state.battery, null);
        if (battery !== null && battery < cfg.minBattery) {
          statuses.push({ entry, text: `battery ${Math.round(battery)}% below ${cfg.minBattery}%` });
          continue;
        }
        if (!cfg.runWhenAway) {
          statuses.push({ entry, text: "run while away is turned off" });
          continue;
        }
        if (!inHours) {
          statuses.push({ entry, text: `outside cleaning hours (${cfg.earliestText}–${cfg.latestText})` });
          continue;
        }
        if (current.data.runs.count >= cfg.maxRuns) {
          statuses.push({ entry, text: "cleaned today" });
          continue;
        }
        const waited = now - (current.awaySince ?? now);
        if (waited < cfg.awayDelayMs) {
          const left = Math.ceil((cfg.awayDelayMs - waited) / 60000);
          statuses.push({ entry, text: `empty house — starting in ${left} min` });
          continue;
        }
        current.api.setDeviceValue(id, "on", true);
        entry.state.on = true;
        current.lastIssued.set(`${id}:on`, { value: true, at: now });
        current.owned.add(id);
        current.data.runs.count += 1;
        current.dirty = true;
        changedText = `${labelFor(entry)} started cleaning — nobody is home`;
        notify(current, changedText);
        statuses.push({ entry, text: "started cleaning" });
        log("info", `${labelFor(entry)}: cleaning started (away, run ${current.data.runs.count}/${cfg.maxRuns})`);
        continue;
      }
      statuses.push({ entry, text: "waiting" });
    }
  } else {
    for (const entry of vacuums) statuses.push({ entry, text: "planner paused" });
  }

  const cleaningNames = vacuums.filter(isCleaning).map(labelFor);
  const pausedNames = vacuums.filter((entry) => current.pausedByUs.has(entry.id)).map(labelFor);
  let mode = "idle";
  if (!current.enabled) mode = "paused";
  else if (!vacuums.length) mode = "no_vacuums";
  else if (home === null) mode = "no_presence";
  else if (cleaningNames.length) mode = "cleaning";
  else if (pausedNames.length) mode = "paused_by_us";
  else if (home === 0 && !inHours) mode = "outside_hours";
  else if (home === 0 && current.data.runs.count >= cfg.maxRuns) mode = "done";
  else if (home === 0) mode = "away_waiting";
  else mode = "waiting";

  let statusText = "No robot vacuum found";
  if (!current.enabled) statusText = "Cleaning planner paused";
  else if (!vacuums.length) statusText = "No robot vacuum found";
  else if (home === null) statusText = "Presence sensors needed to know when nobody is home";
  else if (changedText) statusText = changedText;
  else if (cleaningNames.length) {
    statusText = cleaningNames.length === 1
      ? `Cleaning — ${cleaningNames[0]}${home > 0 ? " (started by hand)" : " while you're away"}`
      : `Cleaning — ${cleaningNames.join(", ")}`;
  } else if (pausedNames.length) statusText = `Cleaning paused for ${pausedNames.join(", ")} — someone is home`;
  else if (mode === "outside_hours") statusText = `Outside cleaning hours (${cfg.earliestText}–${cfg.latestText})`;
  else if (mode === "done") statusText = "Cleaned today — no more runs planned";
  else if (current.awaySince !== null) {
    const left = Math.ceil((cfg.awayDelayMs - (now - current.awaySince)) / 60000);
    statusText = left > 0 ? `Empty house — cleaning starts in ${left} min` : "Empty house — cleaning soon";
  } else if (home > 0) statusText = "Waiting for an empty house — someone is home";

  const lines = [];
  for (const status of statuses) {
    lines.push(`${labelFor(status.entry)}: ${status.text}`);
  }
  lines.push(`Schedule: ${cfg.earliestText}–${cfg.latestText}, ${cfg.maxRuns} run${cfg.maxRuns === 1 ? "" : "s"}/day, wait ${cfg.awayDelayMs / 60000} min after leaving.`);
  if (home === null) lines.push("Presence: no people-at-home count yet.");
  else lines.push(`Presence: ${home === 0 ? "nobody home" : `${home} at home`}.`);
  const details = lines.join("\n");

  const subtitle = !current.enabled
    ? "Paused — cleaning planner is off"
    : vacuums.length ? statusText : "Waiting for a robot vacuum";

  const patch = {
    on: current.enabled,
    status_text: statusText,
    mode,
    cleaning: cleaningNames.join(", "),
    runs_today: current.data.runs.count,
    details,
  };
  current.api.updateDeviceState(STATUS_ID, patch);
  if (subtitle !== current.subtitle) {
    current.subtitle = subtitle;
    current.api.registerDevice(statusDevice(patch, subtitle));
  }
  if (current.dirty) saveData(current);
}

function statusDevice(statePatch, subtitle) {
  return {
    id: STATUS_ID,
    name: "Cleaning Planner",
    type: "sensor",
    capabilities: ["on"],
    state: statePatch,
    metadata: {
      virtual: true,
      kind: "intelligence",
      icon: "recycling",
      subtitle,
      ui: STATUS_UI,
    },
  };
}

function start(config, api) {
  stop();
  const runtime = (typeof api.getConfig === "function" && api.getConfig()) || config;
  const cfg = readConfig(runtime);
  const data = loadData();
  state = {
    api,
    cfg,
    data,
    mirror: new Map(),
    overrides: new Map(),
    lastIssued: new Map(),
    owned: new Set(data.owned),
    pausedByUs: new Set(data.pausedByUs),
    awaySince: null,
    enabled: data.enabled !== false,
    dirty: false,
    subtitle: null,
    timer: null,
    disposers: [],
    stopped: false,
    now: nowMs,
  };

  const patch = {
    on: state.enabled,
    status_text: "No robot vacuum found",
    mode: "no_vacuums",
    cleaning: "",
    runs_today: 0,
    details: "No robot vacuum yet.",
  };
  state.api.registerDevice(statusDevice(
    patch,
    state.enabled ? "Waiting for a robot vacuum" : "Paused — cleaning planner is off",
  ));

  state.disposers.push(
    api.onCommand((id, key, value) => {
      const current = state;
      if (!current || current.stopped || id !== STATUS_ID || key !== "on") return;
      current.enabled = Boolean(value);
      current.dirty = true;
      evaluate(current);
      log("info", current.enabled ? "Cleaning planner enabled from the app" : "Cleaning planner paused from the app");
    }),
  );

  state.disposers.push(
    api.onAction((action) => {
      const current = state;
      if (!current) return { ok: false, message: "Plugin is not running." };
      if (action === "cleaning.run") {
        if (!current.enabled) return { ok: false, message: "Cleaning Planner is paused — switch it on first." };
        const vacuums = [...current.mirror.values()].filter(isVacuum);
        if (!vacuums.length) return { ok: false, message: "No robot vacuum found." };
        if (peopleHome(current) !== 0) return { ok: false, message: "Someone is home — cleaning is only for an empty house." };
        const now = Number(current.now());
        const started = [];
        for (const entry of vacuums) {
          if (truthyOn(entry.state.on) || truthyOn(entry.state.paused)) continue;
          current.api.setDeviceValue(entry.id, "on", true);
          entry.state.on = true;
          current.lastIssued.set(`${entry.id}:on`, { value: true, at: now });
          current.owned.add(entry.id);
          started.push(labelFor(entry));
        }
        if (started.length) {
          current.data.runs.count += 1;
          current.dirty = true;
          notify(current, `Started cleaning: ${started.join(", ")}`);
          evaluate(current);
        }
        return started.length
          ? { ok: true, message: `Started cleaning: ${started.join(", ")}.` }
          : { ok: false, message: "All vacuums are already cleaning or paused." };
      }
      if (action !== "testConfig") throw new Error(`unknown action: ${action}`);
      if (!current.enabled) return { ok: false, message: "Cleaning Planner is paused — switch it on first." };
      const vacuums = [...current.mirror.values()].filter(isVacuum);
      if (!vacuums.length) return { ok: false, message: "No robot vacuum found yet." };
      const home = peopleHome(current);
      if (home === null) return { ok: false, message: "No presence sensors (people-at-home) found yet — install BLE or LAN presence." };
      return {
        ok: true,
        message: `${vacuums.length} vacuum(s), ${home === 0 ? "nobody home" : `${home} at home`}, hours ${current.cfg.earliestText}–${current.cfg.latestText}.`,
      };
    }),
  );

  state.disposers.push(
    api.onDeviceSnapshot((devices) => {
      const current = state;
      if (!current || current.stopped) return;
      current.mirror.clear();
      for (const device of Array.isArray(devices) ? devices : []) noteMirror(current, device);
      log("info", `Mirrored ${current.mirror.size} devices from the hub snapshot`);
      evaluate(current);
    }),
  );

  state.disposers.push(
    api.onDeviceEvent((event) => {
      const current = state;
      if (!current || current.stopped || !event || !event.deviceId) return;
      const id = String(event.deviceId);
      const before = current.mirror.get(id);
      const previous = {
        on: before && before.state ? before.state.on : undefined,
        paused: before && before.state ? before.state.paused : undefined,
      };
      const entry = noteMirror(current, event);
      if (!entry) return;
      if (isVacuum(entry) && event.state) {
        const now = Number(current.now());
        let handChange = false;
        for (const key of ["on", "paused"]) {
          if (!(key in event.state)) continue;
          const incoming = truthyOn(event.state[key]);
          const prior = previous[key] === undefined ? undefined : truthyOn(previous[key]);
          const issued = current.lastIssued.get(`${id}:${key}`);
          if (prior !== undefined && incoming !== prior && !(issued && issued.value === incoming)) {
            handChange = true;
          }
        }
        if (handChange) {
          // A clean we started stopping is usually the vacuum finishing, not
          // someone interfering — announce it either way before the override.
          if (current.owned.has(id) && event.state.on !== undefined &&
              truthyOn(previous.on) && !truthyOn(event.state.on)) {
            notify(current, `${labelFor(entry)} stopped cleaning`);
          }
          current.overrides.set(id, now + current.cfg.overrideMs);
          current.owned.delete(id);
          current.pausedByUs.delete(id);
          log("info", `${labelFor(entry)}: changed by hand — leaving it alone`);
        }
      }
      const relevant = id === PEOPLE_ID || isVacuum(entry) || entry.state.people_home !== undefined;
      if (relevant) evaluate(current);
    }),
  );

  api.subscribeDeviceEvents();
  state.timer = setInterval(() => evaluate(state), cfg.intervalMs);
  state.timer.unref();
}

function setConfig(config) {
  const api = state && state.api;
  if (!api) return;
  stop();
  start(config, api);
}

function stop() {
  if (!state) return;
  const current = state;
  if (current.dirty) saveData(current);
  current.stopped = true;
  if (current.timer) clearInterval(current.timer);
  current.timer = null;
  while (current.disposers.length) current.disposers.pop()();
  if (state === current) state = null;
}

function __tick() {
  evaluate(state);
}
function __setNow(fn) {
  clockOverride = fn || null;
}

module.exports = { start, setConfig, stop, __tick, __setNow };
