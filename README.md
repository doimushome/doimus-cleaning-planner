# doimus-cleaning-planner

A local Doimus **intelligence** for robot vacuums. It cleans while nobody is
home, inside your cleaning hours, pauses a clean it started when someone
arrives, and resumes on the next empty window. Works with the fleet's vacuum
drivers (Roborock, Ecovacs, Samsung) through their declared `on` / `paused`
controls.

## What it does

- **Away cleaning.** When the hub's `people-at-home` count reaches 0, stays at
  **Wait after leaving** (10 min) inside **Cleaning hours** (09:00–18:00) and
  the vacuum is idle with enough battery (**Minimum battery to start**, 20%),
  it starts one clean (`on: true`).
- **Daily cap.** **Maximum cleaning runs per day** (1) limits how many times
  the planner starts a clean each local day.
- **Pause on arrival, resume when empty.** A vacuum started by the planner is
  paused (`paused: true`) when someone comes home and resumed (`paused: false`)
  the next time the house is empty.
- **Manual changes win.** A vacuum started or stopped by hand is left alone and
  pauses the planner for that vacuum for the override period. A vacuum started
  by hand is never paused by the planner.
- **One plain-language card.** `on`, `status_text`, `mode`, `cleaning`,
  `runs_today` and `details` are available to automations too.
- **`cleaning.run` action.** Starts an empty-house clean immediately from an
  automation or action surface (refused while someone is home).

## Setup

1. Install the plugin with `devices:read`, `devices:write`, `devices:virtual`
   and `notifications`.
2. Install a vacuum plugin (Roborock, Ecovacs, Samsung) and install presence
   sensors (`doimus-ble-presence` / `doimus-lan-presence`) so the hub has a
   `people-at-home` count.
3. Open **Intelligence → Cleaning Planner** and leave the card switch on.

## Configuration

| Setting | Default | Meaning |
|---|---|---|
| Clean while nobody is home | on | Enable automatic away cleaning. |
| Wait after leaving | 10 min | Empty-house delay before starting. |
| Cleaning hours start / end | 09:00 / 18:00 | Local window for new cleans. |
| Maximum cleaning runs per day | 1 | Daily start cap. |
| Minimum battery to start | 20% | Skip a vacuum below this level. |
| Pause when someone comes home | on | Pause and later resume planner-started cleans. |
| Send notifications | on | Push when cleaning starts, pauses, resumes or stops. |
| Respect hand changes | 30 min | Pause after a manual change. |
| Check interval / timezone | 60 s / hub | Advanced options. |

## Limits

- The planner needs the hub's `people-at-home` aggregate; without presence
  sensors it cannot know when nobody is home and reports that on the card.
- It controls only `on` and `paused`; room selection, suction level, maps and
  docking stay with the vacuum plugin and the app.
- Ownership, paused-by-us state and the daily count are stored in
  `$DOIMUS_DATA/doimus-cleaning-planner.json` (mode 0600), so a restart keeps
  the plan.
- A vacuum paused by hand is never resumed automatically.
- Cleaning while someone is home is not scheduled; use the app for that.

## Development

```bash
npm test
node --check index.js
```

## License

MIT — see [LICENSE.md](LICENSE.md).
