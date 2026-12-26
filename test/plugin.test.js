"use strict";

const { test, describe, after } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const plugin = require("../index.js");

const STATUS_ID = "doimus-cleaning-planner";
const T0 = Date.UTC(2026, 11, 20, 10, 0, 0) / 1000;

const dirs = [];
const previousDataDir = process.env.DOIMUS_DATA;
after(() => {
  plugin.stop();
  plugin.__setNow(null);
  if (previousDataDir === undefined) delete process.env.DOIMUS_DATA;
  else process.env.DOIMUS_DATA = previousDataDir;
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

function freshDataDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cleaning-planner-"));
  dirs.push(dir);
  process.env.DOIMUS_DATA = dir;
  return dir;
}

function harness(config, devices = []) {
  const h = {
    registered: [],
    updates: [],
    commands: [],
    notifications: [],
    disposed: 0,
    logs: [],
    subscribed: 0,
    handlers: { snapshot: null, event: null, command: null, action: null },
  };
  const slot = (name) => (fn) => {
    h.handlers[name] = fn;
    return () => {
      if (h.handlers[name] === fn) {
        h.handlers[name] = null;
        h.disposed++;
      }
    };
  };
  h.api = {
    registerDevice: (device) => h.registered.push(device),
    updateDeviceState: (id, state) => h.updates.push({ id, state: { ...state } }),
    setDeviceValue: (id, key, value) => h.commands.push({ id, key, value }),
    notify: (title, body, data) => h.notifications.push({ title, body, data }),
    subscribeDeviceEvents: () => {
      h.subscribed++;
      if (h.handlers.snapshot) h.handlers.snapshot(devices);
    },
    onDeviceSnapshot: slot("snapshot"),
    onDeviceEvent: slot("event"),
    onCommand: slot("command"),
    onAction: slot("action"),
    getConfig: () => config,
    log: (level, message) => h.logs.push({ level, message }),
  };
  h.emit = (ev) => h.handlers.event && h.handlers.event(ev);
  h.command = (...args) => h.handlers.command && h.handlers.command(...args);
  h.action = (...args) => h.handlers.action && h.handlers.action(...args);
  h.status = () => h.updates.filter((u) => u.id === STATUS_ID).pop().state;
  h.card = () => h.registered.filter((d) => d.id === STATUS_ID).pop();
  h.subtitle = () => h.card().metadata.subtitle;
  return h;
}

function device(id, name, type, state, caps) {
  return {
    id,
    name,
    type,
    room: "",
    plugin_id: "test",
    capabilities: caps || Object.keys(state),
    state,
  };
}

const vacuum = (state = {}) => device("vac-1", "Robot", "vacuum", {
  on: false, paused: false, charging: false, battery: 80, ...state,
}, ["on", "paused", "charge", "battery"]);
const people = (count) => device("people-at-home", "People at home", "sensor", { people_home: count }, ["people_home"]);

const BASE = {
  run_when_away: true,
  away_delay_minutes: 10,
  earliest_time: "09:00",
  latest_time: "18:00",
  max_runs_per_day: 1,
  min_battery_percent: 20,
  pause_on_arrival: true,
  override_minutes: 30,
  interval_seconds: 60,
  timezone: "UTC",
};

function boot(config = BASE, devices = [], at = T0) {
  freshDataDir();
  plugin.__setNow(() => at * 1000);
  const h = harness(config, devices);
  plugin.start(config, h.api);
  return h;
}

describe("virtual card", () => {
  test("registers one intelligence card with declarative rows", () => {
    const h = boot(BASE, []);
    const card = h.card();
    assert.strictEqual(card.id, STATUS_ID);
    assert.strictEqual(card.metadata.virtual, true);
    assert.strictEqual(card.metadata.kind, "intelligence");
    assert.strictEqual(card.metadata.icon, "recycling");
    assert.deepStrictEqual(card.capabilities, ["on"]);
    assert.deepStrictEqual(
      card.metadata.ui.sections[0].rows.map((r) => [r.type, r.key]),
      [
        ["value", "status_text"],
        ["value", "mode"],
        ["value", "cleaning"],
        ["value", "runs_today"],
        ["value", "details"],
      ],
    );
    assert.match(h.status().status_text, /No robot vacuum found/);
    assert.deepStrictEqual(h.commands, []);
    plugin.stop();
  });
});

describe("away cleaning", () => {
  test("starts after the away delay inside cleaning hours", () => {
    const h = boot(BASE, [vacuum(), people(0)]);
    assert.deepStrictEqual(h.commands, []);
    assert.match(h.status().status_text, /Empty house — cleaning starts in 10 min/);
    plugin.__setNow(() => (T0 + 11 * 60) * 1000);
    plugin.__tick();
    assert.deepStrictEqual(h.commands, [{ id: "vac-1", key: "on", value: true }]);
    assert.strictEqual(h.status().mode, "cleaning");
    assert.strictEqual(h.status().cleaning, "Robot");
    assert.strictEqual(h.status().runs_today, 1);
    assert.match(h.status().status_text, /Robot started cleaning — nobody is home/);
    assert.strictEqual(h.notifications.length, 1);
    assert.deepStrictEqual(h.notifications[0], {
      title: "Cleaning Planner",
      body: "Robot started cleaning — nobody is home",
      data: { deviceId: STATUS_ID },
    });
    h.emit({ deviceId: "vac-1", state: { on: false } });
    assert.strictEqual(h.notifications.length, 2);
    assert.match(h.notifications[1].body, /Robot stopped cleaning/);
    plugin.stop();
  });

  test("does not start while someone is home", () => {
    const h = boot(BASE, [vacuum(), people(1)]);
    plugin.__setNow(() => (T0 + 20 * 60) * 1000);
    plugin.__tick();
    assert.deepStrictEqual(h.commands, []);
    assert.match(h.status().status_text, /Waiting for an empty house/);
    plugin.stop();
  });

  test("does not start outside cleaning hours", () => {
    const at = Date.UTC(2026, 11, 20, 19, 0, 0) / 1000;
    const h = boot(BASE, [vacuum(), people(0)], at);
    plugin.__setNow(() => (at + 15 * 60) * 1000);
    plugin.__tick();
    assert.deepStrictEqual(h.commands, []);
    assert.strictEqual(h.status().mode, "outside_hours");
    assert.match(h.status().status_text, /Outside cleaning hours \(09:00–18:00\)/);
    plugin.stop();
  });

  test("stops after the daily run limit", () => {
    const h = boot(BASE, [vacuum(), people(0)]);
    plugin.__setNow(() => (T0 + 11 * 60) * 1000);
    plugin.__tick();
    assert.equal(h.commands.length, 1);
    h.emit({ deviceId: "vac-1", state: { on: false } });
    plugin.__tick();
    assert.equal(h.commands.length, 1);
    assert.strictEqual(h.status().mode, "done");
    assert.match(h.status().status_text, /Cleaned today/);
    plugin.stop();
  });

  test("skips a low battery", () => {
    const h = boot(BASE, [vacuum({ battery: 10 }), people(0)]);
    plugin.__setNow(() => (T0 + 11 * 60) * 1000);
    plugin.__tick();
    assert.deepStrictEqual(h.commands, []);
    assert.match(h.status().details, /battery 10% below 20%/);
    plugin.stop();
  });

  test("needs presence data to plan", () => {
    const h = boot(BASE, [vacuum()]);
    plugin.__setNow(() => (T0 + 11 * 60) * 1000);
    plugin.__tick();
    assert.deepStrictEqual(h.commands, []);
    assert.strictEqual(h.status().mode, "no_presence");
    assert.match(h.status().status_text, /Presence sensors needed/);
    plugin.stop();
  });
});

describe("arrival pause and resume", () => {
  test("pauses a clean it started when someone comes home, then resumes", () => {
    const h = boot(BASE, [vacuum(), people(0)]);
    plugin.__setNow(() => (T0 + 11 * 60) * 1000);
    plugin.__tick();
    assert.deepStrictEqual(h.commands, [{ id: "vac-1", key: "on", value: true }]);
    h.emit({ deviceId: "vac-1", state: { on: true, paused: false } });
    h.emit({ deviceId: "people-at-home", state: { people_home: 1 } });
    assert.deepStrictEqual(h.commands.slice(-1), [{ id: "vac-1", key: "paused", value: true }]);
    assert.strictEqual(h.status().mode, "paused_by_us");
    assert.match(h.status().status_text, /paused — someone came home/);
    assert.match(h.notifications.slice(-1)[0].body, /Robot paused — someone came home/);
    h.emit({ deviceId: "people-at-home", state: { people_home: 0 } });
    assert.deepStrictEqual(h.commands.slice(-1), [{ id: "vac-1", key: "paused", value: false }]);
    assert.match(h.status().status_text, /resumed — nobody is home/);
    assert.match(h.notifications.slice(-1)[0].body, /Robot resumed — nobody is home/);
    plugin.stop();
  });

  test("leaves a vacuum started by hand alone", () => {
    const h = boot(BASE, [vacuum({ on: true }), people(0)]);
    assert.deepStrictEqual(h.commands, []);
    h.emit({ deviceId: "people-at-home", state: { people_home: 1 } });
    assert.deepStrictEqual(h.commands, []);
    assert.match(h.status().details, /cleaning \(not started by the planner\)/);
    plugin.stop();
  });

  test("notify: false suppresses action notifications", () => {
    const config = { ...BASE, notify: false };
    const h = boot(config, [vacuum(), people(0)]);
    plugin.__setNow(() => (T0 + 11 * 60) * 1000);
    plugin.__tick();
    assert.equal(h.commands.length, 1);
    assert.deepStrictEqual(h.notifications, []);
    plugin.stop();
  });

  test("respects a vacuum stopped by hand for the override period", () => {
    const config = { ...BASE, max_runs_per_day: 3 };
    const h = boot(config, [vacuum(), people(0)]);
    plugin.__setNow(() => (T0 + 11 * 60) * 1000);
    plugin.__tick();
    assert.equal(h.commands.length, 1);
    h.emit({ deviceId: "vac-1", state: { on: false } });
    plugin.__tick();
    assert.equal(h.commands.length, 1);
    assert.match(h.status().details, /left alone after a hand change/);
    plugin.__setNow(() => (T0 + 11 * 60 + 31 * 60) * 1000);
    plugin.__tick();
    assert.equal(h.commands.length, 2);
    plugin.stop();
  });
});

describe("actions and persistence", () => {
  test("cleaning.run starts an empty house immediately", () => {
    const h = boot(BASE, [vacuum(), people(0)]);
    const result = h.action("cleaning.run");
    assert.strictEqual(result.ok, true);
    assert.match(result.message, /Started cleaning: Robot/);
    assert.deepStrictEqual(h.commands, [{ id: "vac-1", key: "on", value: true }]);
    plugin.stop();
  });

  test("cleaning.run refuses while someone is home", () => {
    const h = boot(BASE, [vacuum(), people(1)]);
    const result = h.action("cleaning.run");
    assert.strictEqual(result.ok, false);
    assert.deepStrictEqual(h.commands, []);
    plugin.stop();
  });

  test("testConfig reports vacuums, presence and hours", () => {
    const h = boot(BASE, [vacuum(), people(0)]);
    const result = h.action("testConfig");
    assert.strictEqual(result.ok, true);
    assert.match(result.message, /1 vacuum\(s\), nobody home, hours 09:00–18:00/);
    plugin.stop();
  });

  test("persists the master switch across restarts", () => {
    const devices = [vacuum(), people(0)];
    const h = boot(BASE, devices);
    h.command(STATUS_ID, "on", false);
    assert.match(h.status().status_text, /paused/);
    plugin.stop();
    const h2 = harness(BASE, devices);
    plugin.__setNow(() => T0 * 1000);
    plugin.start(BASE, h2.api);
    assert.strictEqual(h2.status().on, false);
    assert.deepStrictEqual(h2.commands, []);
    plugin.stop();
  });
});
