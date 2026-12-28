# rpi_rig_monitor

Operator GUI and persistent supervisor for a Raspberry Pi behavioral and
visual-stimulation rig.

![The page during a simulated reward conditioning session: session bar with progress and the Start, Stop and Abort buttons, four key numbers, the last picture, recent trials, and licks by image type](docs/images/dashboard.png)

*A simulated session with made-up names. The picture on the page is from
[Stringer et al.](https://doi.org/10.25378/janelia.6845348),
[CC BY-NC 4.0](https://creativecommons.org/licenses/by-nc/4.0/).*

From top to bottom, the page shows:

1. whether the monitor gets data, and who is signed in in this browser;
2. the session: its state, mouse, who started it, progress and time left, with
   Start, Stop and Abort always in the same place;
3. the setup of a new session, which folds away while one runs;
4. the key numbers of the protocol, then the last picture and the recent trials;
5. rig health, and, while the rig is free, the earlier sessions.

Only what the running protocol reports is shown. A key number that is not known
shows a dash.

## Use it with rpi_vstim_suite

This repository is made to be used together with
**[rpi_vstim_suite](https://github.com/hung-lo/rpi_vstim_suite)** ("VStim" below):

- `rpi_vstim_suite` runs the experiments on the Pi. It alone controls the display,
  cameras, audio, GPIO, water, and timing, and it records the scientific data.
- `rpi_rig_monitor` (this repository) is the web page for it. From another computer
  on the lab network, people use it to start, stop, and watch those experiments,
  without a terminal on the Pi.

Install both on the rig's Pi, as described under
[Install on the rig's Pi](#install-on-the-rigs-pi). Changes to the control commands
or the telemetry affect both repositories, so test them together
([integration test](#natural-images-software-only-integration)).

| VStim protocol | Start it from the page | Entry for the protocol list |
|---|---|---|
| Natural images | Yes; see [what is left to validate on the Pi](docs/pi5_operator_remaining_validation.md) | `deploy/natural_images_registry.example.json` here |
| Spout training, reward conditioning | Yes, so far only tested in simulation | `config/monitor` in `rpi_vstim_suite` |
| Drifting gratings, retinotopy | Not yet | |

The page's live values are for watching only and may miss updates. Closing the
browser or restarting the web page does not stop a running experiment.

Without any setup, the protocol list only has a fake task that needs no hardware.
Everything else is added by an administrator in a file on the Pi, and can also come
from another repository. See [external protocol setup](docs/external_protocols.md) and
[the engine interface](docs/rpi_vstim_interface.md).

## Requirements and installation

Python 3.10+ and the pinned packages:

```bash
python3 -m venv .venv
source .venv/bin/activate
python3 -m pip install -r requirements.txt
```

## Run

Start the supervisor and Flask in separate terminals. Flask is only a client; it
does not start or stop the supervisor automatically.

Terminal 1:

```bash
python3 -m monitor.supervisor
```

Terminal 2:

```bash
export RIG_MONITOR_CONTROL_TOKEN="$(python3 -c 'import secrets; print(secrets.token_urlsafe(32))')"
python3 run_monitor.py
```

Open [http://localhost:8080](http://localhost:8080). Anyone can watch. To control
the rig, sign in with your name and the configured token, which the page calls
the rig password. You stay signed in on that browser for 12 hours, also across
page reloads and monitor restarts, or until you sign out. The page shows who
started a session, and the web log records who sent each command. Without a
configured token, the dashboard works but control is disabled.

By default Flask listens on `0.0.0.0:8080`, and telemetry listens on UDP
`0.0.0.0:5055`. Override these with `--udp-host`, `--udp-port`, `--web-host`,
`--web-port`, and `--stale-after-sec` or the corresponding `RIG_MONITOR_*`
environment variables. The supervisor stores state and task logs under
`$XDG_STATE_HOME/rpi-rig-monitor` (default `~/.local/state/rpi-rig-monitor`).
Use `--supervisor-state-dir` and `--supervisor-socket` to set deployment paths.
The supervisor stores atomic state in that directory and owner-only logs in its
`logs` subdirectory.

Prepare answers within about a second. If the experiment needs longer, the page
shows `PREPARING` until it is ready, and Abort cancels the launch. A launch that
is not ready after 5 minutes is stopped; change this with
`--prepare-timeout-sec` or `RIG_MONITOR_PREPARE_TIMEOUT_SEC`.

The supervisor launches each experiment in its own process session and captures
separate stdout/stderr logs. It persists a schema version, session metadata,
argv, PID, Linux `/proc` start time and boot ID, process group/session IDs,
endpoint, and last known lifecycle using atomic file replacement. On restart it
adopts a task only when the PID identity and task endpoint's session/protocol
agree. A live process with an unavailable endpoint is shown as degraded and is left running.
Stale records and exited tasks do not block future launches.

The supervisor tracks process and connection health; the experiment endpoint is
authoritative for task lifecycle and capabilities. Telemetry freshness is
independent and reported as `FRESH`, `STALE`, or `NONE`. Losing telemetry does
not change task state.

### Trusted protocol registry

The supervisor always registers the fake task. Optional protocols load from a
trusted JSON file configured with `RIG_MONITOR_PROTOCOL_REGISTRY` or
`--protocol-registry`. The file contains fixed executable argv components,
preset arguments, working directories, required files, and explicitly allowed
runtime fields. Protect it as executable configuration. The browser receives
only protocol/preset descriptions, availability, and field labels; it cannot
set executable paths, argv, cwd, environment, configs, or control sockets.

Missing optional executables, working directories, or preset files mark the
affected protocol or preset unavailable and leave the monitor running. Invalid
registry structure, unsafe IDs, duplicate IDs, and unsupported adapters fail
supervisor startup. The public registry API does not expose machine paths or
argv. See [`docs/external_protocols.md`](docs/external_protocols.md) for the
file format.

The Natural Images registration uses `protocol_id: natural_images`, engine ID
`natural-images`, adapter `unix_json_v1`, and the existing presets
`operator_simulation`, `pi5_hardware_smoke`, and
`pi5_hardware_smoke_licks`. A deployment example is in
[`deploy/natural_images_registry.example.json`](deploy/natural_images_registry.example.json).
It keeps the current defaults (5 simulated images and 20 images in each Pi5
smoke preset) while exposing only the supported integer `image_count` setting.
The server appends the validated value as `--image-count`; no browser value can
select a CLI flag, config path, or executable.

Named profiles live under `<supervisor-state-dir>/profiles/<protocol>/<preset>/`
as versioned, owner-only JSON files. The supervisor validates and atomically
writes them, so they survive Flask and supervisor restarts and a Pi reboot when
the state directory is on persistent storage. The browser remembers only the
selected profile ID; profile values stay on the server. Changing a profile
requires being signed in, like the experiment controls. A session launch snapshots its
parameter values, profile ID/version, and overrides into supervisor state and a
private session-metadata sidecar. VStim copies the validated launch metadata to
session `provenance.json` and `session_manifest.json`; changes to a saved
profile affect future launches only.

The trusted registry maps `control_state_flag` and the expected
`control_state_artifact_type` to a unique path under `<state-dir>/control-state/`,
and may map `session_metadata_flag` to the supervisor-created provenance
sidecar. Missing executable/config paths mark an entry unavailable. Neither
path is available to browser input.

Manual bait buttons are rendered only when the running engine advertises the
corresponding runtime capability. The monitor sends the semantic `bait_left` or
`bait_right` action through the existing authenticated supervisor/control
socket path and never accesses GPIO. Current Natural Images presets, including
the real Pi5 smoke presets, keep reward disabled and do not advertise bait; no
active bait button is available for them. An accepted command is not displayed
as proof of delivery. The optional physical BCM23 button remains off unless a
future engine configuration explicitly enables it.

See [`docs/behavioral_settings_and_manual_bait.md`](docs/behavioral_settings_and_manual_bait.md)
for the parameter contract, profile operations, deployment guidance, and
rollback steps.

### Install on the rig's Pi

Two services start at boot: the supervisor, which runs experiments, and the web
page. They expect this repo in `/home/pi/rpi_rig_monitor` and
[`rpi_vstim_suite`](https://github.com/hung-lo/rpi_vstim_suite) in
`/home/pi/rpi_vstim_suite`, each with its own `.venv`, and the user `pi`. For
another layout, edit the paths in both unit files first.

```bash
cd /home/pi/rpi_rig_monitor
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
sudo install -d -m 0755 /etc/rpi-rig-monitor
sudo cp -n deploy/natural_images_registry.example.json /etc/rpi-rig-monitor/protocols.json
sudo install -m 0600 deploy/web.env.example /etc/rpi-rig-monitor/web.env
sudo nano /etc/rpi-rig-monitor/web.env    # choose the rig password
sudo install -m 0644 deploy/rpi-rig-supervisor.service deploy/rpi-rig-web.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now rpi-rig-supervisor.service rpi-rig-web.service
```

The example list has natural images. For spout training and reward conditioning, add
the two entries from `config/monitor` in `rpi_vstim_suite` to its `protocols`. The
section "From the monitor" in that repository's `docs/behavior_sessions.md` says what
to change in them for your rig before using real water.

`cp -n` keeps a protocol list that is already there. On a rig where these files
exist, compare them before replacing anything, and only restart the services
while no session is being prepared. If something does not start, look at
`journalctl -u rpi-rig-supervisor -u rpi-rig-web -e`.

Session state and logs are kept in `/var/lib/rpi-rig-monitor`, and the supervisor
socket is in `/run/rpi-rig-monitor`. Both services must run as the same user,
because only that user can open the socket. Experiments inherit the supervisor
service's settings, so it deliberately shares `/tmp` and the home folder with
sessions started by hand; VStim's reward-valve lock depends on that.

`KillMode=process` is also deliberate: restarting either service does not stop a
running experiment. Use Stop or Abort on the page for that. If the supervisor
cannot be reached, the page says so and keeps controls disabled. A Pi reboot
does end a running experiment.

### Open it like an app on the 2P PC

Nothing needs to be installed on the PC. In Edge or Chrome, open
`http://<pi-address>:8080`, then choose **Install this site as an app** (Edge) or
**Install page as app** (Chrome) in the browser menu. It then opens in its own
window from the desktop or Start menu. A Windows shortcut with this target does
the same:

```text
msedge.exe --app=http://<pi-address>:8080
```

Closing the window or restarting the PC does not affect a running session. Give
the Pi a fixed address so that the shortcut keeps working.

### Prototype security boundary

This is for a trusted lab LAN and local operator, not public internet exposure.
The page sends the rig password once, when signing in, and keeps a signed cookie
that page scripts and other sites cannot use. Scripts can send the password as a
bearer token instead. It is never put in a URL or logged, but the connection is
not encrypted, so use a password that protects nothing else. Names are typed, not
verified. Control requires a request ID and accepts only registered protocol IDs
and fixed actions. Telemetry UDP remains observational
and is never a command path.

## Hardware-free operator exercise

Start the monitor with the token configured, open the dashboard, and sign in with
your name and that token. Select **Fake task (hardware-free)** and its **Standard** preset,
enter an optional subject ID such as `example_mouse`, prepare, then verify the
session reaches `READY`. Try Bait left while READY, start the task, then test
Stop and Abort in separate sessions. The fake task writes operator bait as
`OPERATOR_REWARD` to its session log and never accesses hardware.

While a fake task is running, close the browser or restart `run_monitor.py`.
The task continues; Flask reconnects to the existing supervisor. Restarting the
supervisor also leaves the task running: the new supervisor verifies its saved
Linux process identity and reconnects to its control socket. UDP telemetry may
be disabled or stale without changing task state. A second launch is rejected
until the known task is terminal. A session started outside the monitor also
blocks new launches while its telemetry arrives. Once it has been silent for a
minute, Prepare asks you to confirm that it has really stopped.

### Natural Images software-only integration

The optional cross-repository test runs the real VStim console entry point under
Python 3.13 against `config/rigs/natural_images.operator_simulation.toml` from a
configured VStim source tree. Set `RPI_VSTIM_CHECKOUT`,
`RPI_VSTIM_EXECUTABLE`, and `RPI_VSTIM_PYTHON`; set
`RPI_VSTIM_PYTHONPATH` only when that Python environment needs an extra package
path such as Pillow. Then run:

```bash
python3 -m pytest -m vstim_integration -q
```

The test uses a temporary trusted registry and output directory. It restarts
Flask and the supervisor at READY and RUNNING, exercises START, STOP, both ABORT
paths, natural completion, telemetry loss, registry reload, and preparation
failure. The supervisor validates VStim's durable terminal state after the
engine socket closes; lifecycle is never inferred from an exit code. Normal
monitor tests skip this integration when the configured VStim checkout is
unavailable. This validates the real engine software-only through
`FakeDisplayBackend`; Pi GUI, physical KMS, cameras, GPIO, audio, and reward
delivery remain untested.

## Existing telemetry demos

Run the reward-conditioning-style demo in a second terminal:

```bash
python3 tools/send_demo_telemetry.py
```

The demo is finite and stops after `--total-trials` completed trials. Use
`--session-id` to select a stable ID; otherwise each invocation gets a unique
UTC-based ID. `--contingency-phase acquisition` and `--contingency-phase
reversal` exercise the partial-reversal display; `--legacy` exercises the
older counter shape. Synthetic reward volume is `3.0 µL/train`, not a real
calibration.

The spout-training telemetry view can be exercised with:

```bash
python3 tools/send_spout_demo_telemetry.py
```

The page still shows the older reward-conditioning numbers when a session sends
them. Cumulative counters come from telemetry. VStim's spout training and
reward conditioning report single drops and trials without totals, so
`monitor/suite_telemetry.py` adds those up, and shows a dash as soon as one is
missing. Started in a terminal, these sessions report only every 8–12 seconds, so
they count as `STALE` after 30 seconds, and their bait water is not known. “Likely consumed” is a contact-based estimate, not a
direct intake measurement. Stimulus previews use a local natural-image library
at `/home/pi/stimulus_assets/stringer_natimg2800_center_crop_png` by default;
set `--image-dir` or `RIG_MONITOR_IMAGE_DIR` to use another directory.

## Telemetry and status

Telemetry is UTF-8 JSON over UDP. The backend accepts `state`, `trial_complete`,
`session`, and `event` messages, retains up to 50 recent trials/events, and
preserves unknown protocol fields in a generic state envelope. The browser polls
the API every 300 ms. After five seconds without a packet by default, telemetry
shows `STALE` while the last known values remain visible.

`/api/state` reports `FRESH`, `STALE`, or `NONE` telemetry separately from
supervisor process/control connectivity and task lifecycle. `/health` checks
the UDP receiver and supervisor connection. A healthy monitor does not certify
hardware health; those values are reported by the experiment engine.

## Tests

```bash
python3 -m unittest discover -s tests -v
```

Supervisor, registry, and external-process fixture tests use local processes
and sockets; no GPIO, KMS, camera, or audio device is used.
