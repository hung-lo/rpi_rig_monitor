const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");

const root = path.join(__dirname, "..");
const source = fs.readFileSync(path.join(root, "static/dashboard.js"), "utf8");
const template = fs.readFileSync(path.join(root, "templates/dashboard.html"), "utf8");
const css = fs.readFileSync(path.join(root, "static/dashboard.css"), "utf8");

class Element {
  constructor(tagName, id) {
    this.tagName = tagName || "div";
    this.id = id || "";
    this.children = [];
    this.listeners = {};
    this.attributes = {};
    this.className = "";
    this.text = "";
    this.hidden = false;
    this.disabled = false;
    this.value = "";
    this.title = "";
    this.open = false;
    this.parentNode = null;
    this.src = "";
  }
  get firstChild() { return this.children[0] || null; }
  get lastElementChild() { return this.children[this.children.length - 1] || null; }
  get textContent() { return this.text; }
  set textContent(value) { this.text = String(value); this.children = []; }
  get innerHTML() { return this.text; }
  set innerHTML(value) { this.textContent = value; }
  get classList() {
    const element = this;
    return {
      add(...names) { const classes = new Set(element.className.split(/\s+/).filter(Boolean)); names.forEach((name) => classes.add(name)); element.className = [...classes].join(" "); },
      remove(...names) { const classes = new Set(element.className.split(/\s+/).filter(Boolean)); names.forEach((name) => classes.delete(name)); element.className = [...classes].join(" "); },
      contains(name) { return element.className.split(/\s+/).includes(name); },
      toggle(name, force) { const classes = new Set(element.className.split(/\s+/).filter(Boolean)); const add = force === undefined ? !classes.has(name) : !!force; if (add) classes.add(name); else classes.delete(name); element.className = [...classes].join(" "); return add; },
    };
  }
  checkValidity() {
    if (this.required && !this.value) return false;
    if (this.value === "") return !this.required;
    const value = Number(this.value);
    if (this.type === "number" && (!Number.isInteger(value) || value < Number(this.min) || value > Number(this.max))) return false;
    if (this.pattern && !new RegExp("^(?:" + this.pattern + ")$").test(this.value)) return false;
    return true;
  }
  appendChild(child) {
    child.parentNode = this;
    this.children.push(child);
    if (this.tagName === "select" && this.children.length === 1) this.value = child.value;
    return child;
  }
  removeChild(child) {
    this.children.splice(this.children.indexOf(child), 1);
    child.parentNode = null;
    if (this.tagName === "select" && !this.children.length) this.value = "";
    return child;
  }
  setAttribute(name, value) { this.attributes[name] = String(value); if (name === "src") this.src = String(value); }
  removeAttribute(name) { delete this.attributes[name]; if (name === "src") this.src = ""; }
  addEventListener(name, callback) { (this.listeners[name] ||= []).push(callback); }
  dispatch(name) { (this.listeners[name] || []).forEach((callback) => callback({ target: this, preventDefault() {} })); }
}

class OptionElement extends Element {
  constructor(label, value) { super("option"); this.textContent = label; this.value = value; }
}

const protocols = ["natural_images", "reward_conditioning", "spout_training", "fake"].map((protocol_id) => ({
  protocol_id,
  display_name: protocol_id,
  available: true,
  runtime_fields: [],
  presets: [{ preset_id: protocol_id + "_preset", display_name: "Standard", available: true,
    parameters: protocol_id === "natural_images" ? [{ name: "image_count", display_name: "Image count",
      type: "integer", default: 5, minimum: 1, maximum: 2800, units: "images",
      description: "Number of images." }] : [] }],
}));

function baseState(overrides = {}) {
  return Object.assign({
    protocol: null,
    session_id: null,
    phase: null,
    trial: null,
    total_trials: null,
    block: null,
    total_blocks: null,
    image: null,
    stimulus_role: null,
    stimulus_state: null,
    lick_state: null,
    lick_aggregate_available: false,
    recent_trials: [],
    recent_events: [],
    last_trial: null,
    connected: false,
    status: "NO TELEMETRY",
    telemetry_freshness: "NONE",
    last_packet_age_sec: null,
    control_enabled: true,
    rig: { session: { id: null, protocol: null, state: "IDLE", elapsed_s: null, eta_s: null },
      hardware: {}, integrity: {}, protocol: {} },
    supervisor: { available: true, session_id: null, protocol_id: null, protocol_display_name: null,
      preset_display_name: null, subject_id: null, state: "IDLE", elapsed_s: null, eta_s: null,
      capabilities: {}, process_running: false, control_connected: true },
  }, overrides);
}

async function createDashboard(initialState, choices = protocols, profileResponse = []) {
  const elements = new Map();
  const getElement = (id, tagName = "div") => {
    if (!elements.has(id)) elements.set(id, new Element(tagName, id));
    return elements.get(id);
  };
  for (const match of template.matchAll(/<[^>]*\bid="([^"]+)"[^>]*>/g)) {
    const tag = match[0];
    const tagName = /^<([a-z0-9-]+)/i.exec(tag)[1].toLowerCase();
    const element = getElement(match[1], tagName);
    element.hidden = /\shidden(?:\s|>)/.test(tag);
    element.open = /\sopen(?:\s|>)/.test(tag);
    const className = /\bclass="([^"]*)"/.exec(tag);
    if (className) element.className = className[1];
  }
  const preview = getElement("preview");
  getElement("preview-image").parentNode = preview;
  ["connection", "supervisor-connection"].forEach((id) => {
    const element = getElement(id);
    element.appendChild(new Element("span"));
    element.appendChild(new Element("span"));
  });

  let state = initialState, operator = null, confirmAnswer = true;
  const questions = [];
  let intervalCallback = null;
  const document = {
    getElementById(id) { return getElement(id); },
    createElement(tag) { return new Element(tag); },
    createElementNS(_namespace, tag) { return new Element(tag); },
  };
  const requests = [];
  const fetch = (url, options = {}) => {
    requests.push({ url, options });
    const payload = url === "/api/protocols" ? choices :
      (url.indexOf("/api/profiles?") === 0 ? profileResponse : { operator, ...state });
    return Promise.resolve({ ok: true, json: () => Promise.resolve(payload) });
  };
  const storage = new Map();
  const localStorage = { getItem(key) { return storage.has(key) ? storage.get(key) : null; },
    setItem(key, value) { storage.set(key, String(value)); }, removeItem(key) { storage.delete(key); } };
  const window = { crypto: { randomUUID: () => "test-request" }, confirm(question) { questions.push(question); return confirmAnswer; },
    setInterval(callback) { intervalCallback = callback; return 1; } };
  vm.runInNewContext(source, { document, fetch, Option: OptionElement, window, localStorage,
    console, encodeURIComponent, Date });
  const flush = async () => { for (let index = 0; index < 4; index += 1) await new Promise(setImmediate); };
  await flush();
  return {
    element: getElement,
    hasElement(id) { return elements.has(id); },
    setState(value) { state = value; },
    async poll() { intervalCallback(); await flush(); },
    async flush() { await flush(); },
    async signIn() { operator = "Test User"; await this.poll(); },
    answerConfirm(value) { confirmAnswer = value; },
    questions,
    controls() { return requests.filter((item) => item.url === "/api/control").map((item) => JSON.parse(item.options.body)); },
    requests,
  };
}

function runtimeInput(app, name) {
  return app.element("runtime-fields").children.map((field) =>
    field.children.find((child) => child.id === "runtime-" + name)).find(Boolean);
}

function parameterInput(app, name) {
  const wrapper = app.element("parameter-fields").children.find((item) =>
    item.children.some((child) => child.id === "parameter-" + name));
  return wrapper && wrapper.children.find((child) => child.id === "parameter-" + name);
}

test("Natural Images shows the selected preview, sequence and independent lick channels", async () => {
  const sessionId = "session-natural-7";
  const app = await createDashboard(baseState({
    protocol: "natural-images", session_id: sessionId, connected: true, status: "LIVE",
    telemetry_freshness: "FRESH", last_packet_age_sec: 0.1,
    stimulus_state: { phase: "TASK", stimulus_kind: "natural_image", image_id: "natimg_center_0007",
      image_filename: "natimg_center_0007.png", sequence_index: 3, sequence_total: 5 },
    lick_state: { channels: {
      left: { available: true, status: "available", contact_active: true, last_lick_age_sec: 0.2,
        recent_lick_count_2s: 2, total_lick_onset_count_session: 8 },
      right: { available: true, status: "available", contact_active: false, last_lick_age_sec: 3,
        recent_lick_count_2s: 0, total_lick_onset_count_session: 1 },
    } },
    rig: { session: { id: sessionId, protocol: "natural-images", state: "RUNNING" }, hardware: {}, integrity: {},
      protocol: { phase: "TASK", sequence_index: 3, image: "natimg_center_0007" } },
    supervisor: { ...baseState().supervisor, session_id: sessionId, protocol_id: "natural_images",
      protocol_display_name: "Natural Images", preset_display_name: "Pi5 simulation", subject_id: "mouse_7",
      state: "RUNNING", process_running: true, control_connected: true },
  }));
  assert.equal(app.element("preview-image").src, "/api/stimulus-image/session-natural-7/natimg_center_0007.png");
  assert.equal(app.element("image").textContent, "natimg_center_0007");
  assert.equal(app.element("lick-card").hidden, false);
  assert.equal(app.element("trial").textContent, "3 / 5");
  assert.equal(app.element("lick-left-contact").textContent, "Active");
  assert.equal(app.element("lick-left-recent").textContent, "2");
  assert.equal(app.element("lick-right-contact").textContent, "Inactive");
  assert.equal(app.element("lick-right-total").textContent, "1");
  assert.equal(app.element("outcome-summary").hidden, true);
  assert.equal(app.element("operator-subject").textContent, "mouse_7");
});

test("Natural gray and stale/terminal states clear the prior image and live contact", async () => {
  const sessionId = "natural-gray";
  const fresh = baseState({ protocol: "natural_images", session_id: sessionId, telemetry_freshness: "FRESH",
    connected: true, stimulus_state: { phase: "TASK", stimulus_kind: "natural_image",
      image_id: "natimg_center_0002", image_filename: "natimg_center_0002.png", sequence_index: 1 },
    lick_state: { channels: { left: { available: true, status: "available", contact_active: true,
      last_lick_age_sec: 0.1, recent_lick_count_2s: 1, total_lick_onset_count_session: 1 } } },
    rig: { session: { id: sessionId, protocol: "natural-images", state: "RUNNING" }, hardware: {}, integrity: {}, protocol: {} },
    supervisor: { ...baseState().supervisor, session_id: sessionId, state: "RUNNING", process_running: true,
      control_connected: true } });
  const app = await createDashboard(fresh);
  assert.match(app.element("preview-image").src, /natimg_center_0002\.png$/);

  app.setState({ ...fresh, stimulus_state: { phase: "ITI", stimulus_kind: "gray" } });
  await app.poll();
  assert.equal(app.element("preview-image").src, "");
  assert.equal(app.element("image").textContent, "Gray");

  app.setState({ ...fresh, telemetry_freshness: "STALE", connected: false });
  await app.poll();
  assert.equal(app.element("stimulus-role").textContent, "UNKNOWN");
  assert.equal(app.element("lick-left-contact").textContent, "Unknown (stale)");
  assert.equal(app.element("lick-left-onset").textContent, "—");
  assert.equal(app.element("lick-left-recent").textContent, "1 (stale)");

  app.setState({ ...fresh, telemetry_freshness: "STALE", supervisor: { ...fresh.supervisor, state: "COMPLETE" } });
  await app.poll();
  assert.equal(app.element("stimulus-role").textContent, "Session ended");
  assert.equal(app.element("stimulus-preview-empty").textContent, "Session ended");
  assert.equal(app.element("lick-left-status").textContent, "Session ended");
  for (const terminal of ["ERROR", "ABORTED"]) {
    app.setState({ ...fresh, telemetry_freshness: "FRESH", supervisor: { ...fresh.supervisor, state: terminal } });
    await app.poll();
    assert.equal(app.element("stimulus-role").textContent, "Session ended");
  }
});

test("Reward conditioning keeps the current trial and last outcome in the main task card", async () => {
  const app = await createDashboard(baseState({ protocol: "reward_conditioning", session_id: "reward-1",
    phase: "TASK", trial: 4, total_trials: 20, contingency_phase: "reversal",
    last_trial: { trial: 3, stimulus_role: "rewarded", reward_scheduled: true, reward_delivered: true,
      reward_contacted: true, anticipatory_lick: true },
    telemetry_freshness: "FRESH", connected: true }));
  assert.equal(app.element("phase").textContent, "TASK");
  assert.equal(app.element("trial").textContent, "4 / 20");
  assert.equal(app.element("legacy-behavior-view").hidden, false);
  assert.equal(app.element("last-summary").textContent, "Rewarded cue + anticipatory lick");
  assert.equal(app.element("outcome-summary").hidden, false);
});

test("Spout training prioritizes reward progress and only reports present aggregate lick data", async () => {
  const state = baseState({ protocol: "spout_training", session_id: "spout-1", phase: "TRAINING",
    training_reward_index: 3, maximum_training_rewards: 10, next_reward_in_sec: 2.5,
    total_lick_onset_count_session: 6, recent_lick_count_2s: 2, licking_active: true,
    lick_aggregate_available: true, telemetry_freshness: "FRESH", connected: true });
  const app = await createDashboard(state);
  assert.equal(app.element("spout-session-view").hidden, false);
  assert.equal(app.element("spout-reward-progress").textContent, "3 / 10");
  assert.equal(app.element("spout-next-reward").textContent, "2.5 s");
  assert.match(app.element("lick-aggregate-summary").textContent, /session total: 6/);
  assert.equal(app.element("spout-lick-status").textContent, "LICKING");

  app.setState(baseState({ protocol: "spout_training", phase: "TRAINING", telemetry_freshness: "FRESH" }));
  await app.poll();
  assert.equal(app.element("lick-card").hidden, true);
  assert.equal(app.element("lick-left-recent").textContent, "—");
});

test("Unknown and missing telemetry never appear live or fabricate lick counts", async () => {
  const app = await createDashboard(baseState());
  assert.equal(app.element("connection").lastElementChild.textContent, "NO TELEMETRY");
  assert.equal(app.element("lick-left-status").textContent, "No telemetry");
  assert.equal(app.element("lick-left-contact").textContent, "Unknown");
  assert.equal(app.element("lick-left-recent").textContent, "—");
  assert.equal(app.element("lick-right-total").textContent, "—");
  assert.equal(app.element("lick-aggregate-summary").hidden, true);
});

test("Fake task retains its generic trial view without inventing reward metrics", async () => {
  const app = await createDashboard(baseState({ protocol: "fake", session_id: "fake-1", phase: "RUNNING",
    trial: 2, total_trials: 8, telemetry_freshness: "FRESH", connected: true }));
  for (const id of ["stimulus-card", "history-card", "details-column", "live-grid"]) assert.equal(app.element(id).hidden, true, id);
  assert.equal(app.element("phase").textContent, "RUNNING");
  assert.equal(app.element("trial").textContent, "2 / 8");
  assert.equal(app.element("legacy-behavior-view").hidden, true);
  assert.equal(app.element("lick-left-status").textContent, "Not available");
});

test("Controls remain visible and follow runtime capabilities and terminal state", async () => {
  const sessionId = "control-1";
  const running = baseState({ protocol: "natural_images", session_id: sessionId,
    rig: { session: { id: sessionId, protocol: "natural-images", state: "RUNNING" }, hardware: {}, integrity: {}, protocol: {} },
    supervisor: { ...baseState().supervisor, session_id: sessionId, state: "RUNNING", process_running: true,
      control_connected: true, capabilities: { start: false, stop: true, abort: true } } });
  const app = await createDashboard(running);
  assert.equal(app.element("stop-button").hidden, false);
  assert.equal(app.element("abort-button").hidden, false);
  assert.equal(app.element("stop-button").disabled, true);
  await app.signIn();
  assert.equal(app.element("start-button").disabled, true);
  assert.equal(app.element("stop-button").disabled, false);
  assert.equal(app.element("abort-button").disabled, false);

  app.setState({ ...running, supervisor: { ...running.supervisor, state: "COMPLETE", process_running: false,
    capabilities: { start: false, stop: false, abort: false } },
    rig: { ...running.rig, session: { ...running.rig.session, state: "COMPLETE" } } });
  await app.poll();
  assert.equal(app.element("stop-button").disabled, true);
  assert.equal(app.element("abort-button").disabled, true);
  assert.equal(app.element("prepare-button").disabled, false);
});

test("Protocol switching changes the preset list without moving controls", async () => {
  const app = await createDashboard(baseState());
  app.element("protocol-select").value = "spout_training";
  app.element("protocol-select").dispatch("change");
  assert.equal(app.element("preset-select").value, "spout_training_preset");
  assert.equal(app.element("prepare-button").hidden, false);
  assert.equal(app.element("stop-button").hidden, false);
});

test("Natural Images settings expose only validated image count and mark edits for future sessions", async () => {
  const app = await createDashboard(baseState());
  const input = parameterInput(app, "image_count");
  assert.equal(input.value, "5");
  assert.match(app.element("resolved-settings-summary").textContent, /Image count: 5 images/);
  input.value = "12";
  input.dispatch("input");
  assert.equal(app.element("settings-dirty").textContent, "Unsaved changes");
  assert.match(app.element("resolved-settings-summary").textContent, /Image count: 12 images/);
  assert.equal(app.element("parameter-fields").children.some((wrapper) =>
    wrapper.children.some((child) => child.id === "parameter-rule_switch_block")), false);
  assert.match(app.element("settings-future-note").textContent, /future session only/);
  assert.equal(app.element("profile-save-button").disabled, true);
  await app.signIn();
  app.element("profile-name").value = "short run";
  app.element("profile-name").dispatch("input");
  assert.equal(app.element("profile-save-button").disabled, false);
});

test("Runtime subject validation works with modern Unicode-set patterns", async () => {
  const choices = protocols.map((protocol) => protocol.protocol_id === "natural_images" ? {
    ...protocol,
    runtime_fields: [{ name: "subject_id", display_name: "Subject / Mouse ID", required: true,
      type: "subject_id" }],
  } : protocol);
  const app = await createDashboard(baseState(), choices);
  const subject = runtimeInput(app, "subject_id");
  subject.value = "Fucci-Tri_7";
  assert.doesNotThrow(() => new RegExp("^(?:" + subject.pattern + ")$", "v"));
  assert.equal(subject.checkValidity(), true);
  subject.value = "../mouse";
  assert.equal(subject.checkValidity(), false);
  assert.match(template, /id="settings-future-note"/);
});

test("Saved profile loads validated values and returns explicitly to preset defaults", async () => {
  const profile = { profile_id: "profile-0123456789abcdef0123456789abcdef", name: "Six images",
    version: 2, parameters: { image_count: 6 }, valid: true };
  const app = await createDashboard(baseState(), protocols, [profile]);
  app.element("session-profile-select").value = profile.profile_id;
  app.element("session-profile-select").dispatch("change");
  assert.equal(parameterInput(app, "image_count").value, "6");
  assert.equal(app.element("settings-dirty").textContent, "Profile v2");
  app.element("settings-defaults-button").dispatch("click");
  assert.equal(parameterInput(app, "image_count").value, "5");
  assert.equal(app.element("settings-dirty").textContent, "Defaults");
});

test("Invalid saved profile can be corrected for a future prepare without reusing its identity", async () => {
  const profile = { profile_id: "profile-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", name: "Old profile",
    version: 3, parameters: { image_count: "invalid" }, valid: false, error: "deprecated value" };
  const app = await createDashboard(baseState(), protocols, [profile]);
  await app.signIn();
  app.element("session-profile-select").value = profile.profile_id;
  app.element("session-profile-select").dispatch("change");
  assert.equal(app.element("profile-update-button").disabled, true);
  assert.match(app.element("profile-message").textContent, /save them as a new profile/);
  const input = parameterInput(app, "image_count");
  input.value = "9";
  input.dispatch("input");
  assert.equal(app.element("profile-update-button").disabled, false);
  assert.equal(app.element("prepare-button").disabled, false);
  app.element("prepare-button").dispatch("click");
  await app.flush();
  const request = app.requests.find((item) => item.url === "/api/control");
  assert.deepEqual(JSON.parse(request.options.body).parameters, { image_count: 9 });
  assert.equal(Object.prototype.hasOwnProperty.call(JSON.parse(request.options.body), "profile_ref"), false);
});

test("Manual bait stays hidden unless the engine advertises it and never reports delivery from HTTP ack", async () => {
  const sessionId = "bait-capability";
  const unsupported = await createDashboard(baseState({ protocol: "natural_images", session_id: sessionId,
    supervisor: { ...baseState().supervisor, session_id: sessionId, protocol_id: "natural_images",
      state: "READY", process_running: true, control_connected: true,
      capabilities: { start: true, stop: false, abort: true, bait_left: false } } }));
  assert.equal(unsupported.element("bait-left-button").hidden, true);
  assert.equal(unsupported.element("manual-bait-area").hidden, true);

  const supported = await createDashboard(baseState({ protocol: "external_reward", session_id: sessionId,
    supervisor: { ...baseState().supervisor, session_id: sessionId, protocol_id: "external_reward",
      state: "READY", process_running: true, control_connected: true,
      capabilities: { start: true, abort: true, bait_left: true } } }));
  await supported.signIn();
  assert.equal(supported.element("manual-bait-area").hidden, false);
  assert.equal(supported.element("bait-left-button").hidden, false);
  assert.equal(supported.element("bait-left-button").disabled, false);
  supported.element("bait-left-button").dispatch("click");
  await supported.flush();
  const request = supported.requests.find((item) => item.url === "/api/control");
  assert.deepEqual(JSON.parse(request.options.body), { command: "bait_left", request_id: "test-request" });
  assert.match(supported.element("control-message").textContent, /completion is not reported/);
  // While the drop is given, the button waits in place; it goes away with the session.
  const during = (state) => baseState({ protocol: "external_reward", session_id: sessionId,
    supervisor: { ...baseState().supervisor, session_id: sessionId, state, process_running: true,
      control_connected: true, capabilities: { abort: true, bait_left: false } } });
  supported.setState(during("RUNNING"));
  await supported.poll();
  assert.equal(supported.element("bait-left-button").hidden, false);
  assert.equal(supported.element("bait-left-button").disabled, true);
  supported.setState(during("COMPLETE"));
  await supported.poll();
  assert.equal(supported.element("manual-bait-area").hidden, true);
});

test("Long session and protocol strings remain text, and diagnostic details stay open while polling", async () => {
  const sessionId = "session-" + "x".repeat(120);
  const longProtocol = "protocol " + "y".repeat(300);
  const app = await createDashboard(baseState({ session_id: sessionId, protocol: "fake",
    telemetry_freshness: "FRESH", rig: { session: { id: sessionId, protocol: longProtocol,
      state: "READY" }, hardware: {}, integrity: {}, protocol: { opaque: { value: "keep" } } },
    supervisor: { ...baseState().supervisor, session_id: sessionId, protocol_display_name: longProtocol,
      subject_id: "mouse <script> text", state: "READY", process_running: true } }));
  app.element("protocol-diagnostics").open = true;
  assert.equal(app.element("operator-session-id").textContent, sessionId);
  assert.equal(app.element("operator-session-id").title, sessionId);
  assert.equal(app.element("operator-protocol").textContent, longProtocol);
  assert.equal(app.element("operator-subject").textContent, "mouse <script> text");
  assert.match(app.element("protocol-raw").textContent, /"opaque"/);
  await app.poll();
  assert.equal(app.element("protocol-diagnostics").open, true);
  assert.match(css, /max-width:\s*1880px/);
  assert.match(css, /max-width:\s*1399px\) and \(min-width:\s*1000px/);
  assert.match(css, /max-width:\s*999px/);
  assert.match(css, /max-width:\s*600px/);
});

test("Signing in sends the name and password once and keeps neither on the page", async () => {
  const app = await createDashboard(baseState());
  assert.equal(app.element("sign-in-form").hidden, false);
  assert.match(app.element("control-help").textContent, /Sign in/);
  app.element("operator-name").value = "Dana";
  app.element("control-token").value = "rig-password";
  app.element("sign-in-form").dispatch("submit");
  await app.flush();
  const request = app.requests.find((item) => item.url === "/api/sign-in");
  assert.deepEqual(JSON.parse(request.options.body), { operator: "Dana", token: "rig-password" });
  assert.equal(app.element("control-token").value, "");
  await app.signIn();
  assert.equal(app.element("sign-in-form").hidden, true);
  assert.equal(app.element("signed-in").hidden, false);
  assert.equal(app.element("signed-in-name").textContent, "Test User");
  assert.equal(app.requests.some((item) => item.options.headers && item.options.headers.Authorization), false);
});

test("Protocol menus open before a mouse ID is entered, and the page says what Prepare still needs", async () => {
  const choices = protocols.map((protocol) => ({ ...protocol, runtime_fields: [{ name: "subject_id",
    display_name: "Subject / Mouse ID", required: true, type: "subject_id" }] }));
  const app = await createDashboard(baseState(), choices);
  assert.equal(app.element("protocol-select").disabled, false);
  assert.equal(app.element("prepare-hint").hidden, true);
  await app.signIn();
  assert.equal(app.element("protocol-select").disabled, false);
  assert.equal(app.element("preset-select").disabled, false);
  assert.equal(app.element("prepare-button").disabled, true);
  assert.equal(app.element("prepare-hint").textContent, "Enter Subject / Mouse ID to prepare a session.");
  const subject = runtimeInput(app, "subject_id");
  subject.value = "../mouse";
  subject.dispatch("input");
  assert.match(app.element("prepare-hint").textContent, /can only contain/);
  subject.value = "mouse_7";
  subject.dispatch("input");
  assert.equal(app.element("prepare-hint").hidden, true);
  assert.equal(app.element("prepare-button").disabled, false);
});

test("Stop and Abort ask first, name the session's owner, and do nothing when declined", async () => {
  const sessionId = "confirm-1";
  const running = baseState({ protocol: "natural_images", session_id: sessionId,
    supervisor: { ...baseState().supervisor, session_id: sessionId, protocol_id: "natural_images",
      protocol_display_name: "Natural Images", subject_id: "mouse_7", operator: "Dana", state: "RUNNING",
      process_running: true, control_connected: true, capabilities: { stop: true, abort: true } } });
  const app = await createDashboard(running);
  await app.signIn();
  assert.equal(app.element("session-operator").textContent, "Dana");
  app.answerConfirm(false);
  app.element("abort-button").dispatch("click");
  app.element("stop-button").dispatch("click");
  await app.flush();
  assert.equal(app.questions.length, 2);
  assert.match(app.questions[0], /Abort this session now[^]*Natural Images, subject mouse_7, started by Dana/);
  assert.match(app.questions[1], /Stop this session/);
  assert.deepEqual(app.controls(), []);
  app.answerConfirm(true);
  app.element("abort-button").dispatch("click");
  await app.flush();
  assert.deepEqual(app.controls(), [{ command: "abort", request_id: "test-request" }]);
});

test("A launch that takes no commands yet can still be cancelled", async () => {
  const app = await createDashboard(baseState({ supervisor: { ...baseState().supervisor, session_id: "slow-1",
    protocol_id: "natural_images", state: "PREPARING", process_running: true, control_connected: false,
    capabilities: { abort: true } } }));
  await app.signIn();
  assert.match(app.element("control-help").textContent, /^Preparing/);
  assert.equal(app.element("supervisor-connection").lastElementChild.textContent, "SUPERVISOR ONLINE");
  assert.equal(app.element("protocol-select").disabled, true);
  assert.equal(app.element("start-button").disabled, true);
  assert.equal(app.element("abort-button").disabled, false);
  app.setState(baseState({ supervisor: { ...baseState().supervisor, session_id: "slow-1", state: "ERROR",
    launch_error: "experiment exited during preparation: camera 2 is not connected" } }));
  await app.poll();
  assert.match(app.element("control-help").textContent, /camera 2 is not connected/);
});

test("A session started elsewhere blocks launches while it reports, and needs a decision once silent", async () => {
  const outside = (age, blocks) => baseState({ session_id: "outside-1", protocol: "natural-images",
    rig: { session: { id: "outside-1", protocol: "natural-images", state: "RUNNING" }, hardware: {}, integrity: {}, protocol: {} },
    unmanaged_session: { session_id: "outside-1", last_packet_age_sec: age, blocks_launch: blocks } });
  const app = await createDashboard(outside(2, true));
  await app.signIn();
  assert.equal(app.element("prepare-button").disabled, true);
  assert.match(app.element("control-help").textContent, /blocked until it ends/);
  app.setState(outside(3600, false));
  await app.poll();
  assert.equal(app.element("prepare-button").disabled, false);
  app.answerConfirm(false);
  app.element("prepare-button").dispatch("click");
  await app.flush();
  assert.match(app.questions[0], /last heard from 60 min ago/);
  assert.deepEqual(app.controls(), []);
  app.answerConfirm(true);
  app.element("prepare-button").dispatch("click");
  await app.flush();
  assert.equal(app.controls()[0].ignore_silent_session, "outside-1");
});

test("Reversal readiness waits for a full session, as in the suite's own summary", async () => {
  const session = (plus, plusLicked, minus, minusLicked, state) => baseState({
    protocol: "reward-conditioning", protocol_version: "exposure_reward_partial_reversal_v1", session_id: "r-1",
    task_r_plus_cue_trials_completed_session: plus, task_r_plus_cue_anticipatory_lick_trials_session: plusLicked,
    task_r_minus_cue_trials_completed_session: minus, task_r_minus_cue_anticipatory_lick_trials_session: minusLicked,
    rig: { session: { state: state || "RUNNING" } }, connected: true, telemetry_freshness: "FRESH" });
  const app = await createDashboard(session(2, 2, 2, 0));
  const readiness = async (...values) => {
    app.setState(session(...values));
    await app.poll();
    return app.element("reversal-readiness").textContent;
  };
  assert.equal(app.element("reversal-readiness").textContent, "AFTER 500 TRIALS");
  assert.equal(await readiness(0, 0, 3, 0), "AFTER 500 TRIALS");
  assert.equal(await readiness(250, 250, 249, 0), "AFTER 500 TRIALS");
  assert.equal(await readiness(250, 200, 250, 0), "READY CANDIDATE");
  assert.equal(await readiness(250, 199, 250, 0), "NOT YET");
  assert.equal(await readiness(250, 250, 250, 125), "CHECK DISCRIMINATION");
  assert.equal(await readiness(250, 200, 250, 0, "COMPLETE"), "READY CANDIDATE");
  for (const ended of ["COMPLETE", "ABORTED", "ERROR"]) {
    assert.equal(await readiness(200, 200, 200, 0, ended), "NOT ASSESSED");
  }
  // A lost packet leaves the counts unknown, so there is nothing to judge.
  assert.equal(await readiness(null, null, null, null), "—");
});

test("The suite's own protocol names open the matching panels", async () => {
  const app = await createDashboard(baseState({ protocol: "spout-training", session_id: "s-1", phase: "TRAINING",
    training_reward_index: 3, maximum_training_rewards: 60, connected: true, telemetry_freshness: "FRESH" }));
  assert.equal(app.element("spout-session-view").hidden, false);
  assert.equal(app.element("spout-reward-progress").textContent, "3 / 60");
  app.setState(baseState({ protocol: "reward-conditioning", protocol_version: "exposure_reward_partial_reversal_v1",
    session_id: "r-1", trial: 4, total_trials: 200, image: "natimg_center_0007.png", stimulus_is_last_trial: true,
    task_r_plus_cue_trials_completed_session: null, task_r_plus_cue_anticipatory_lick_trials_session: null,
    connected: true, telemetry_freshness: "FRESH", last_packet_age_sec: 6 }));
  await app.poll();
  assert.equal(app.element("partial-reversal-behavior-view").hidden, false);
  assert.equal(app.element("trial").textContent, "4 / 200");
  assert.equal(app.element("stimulus-title").textContent, "STIMULUS OF THE LAST FINISHED TRIAL");
  assert.equal(app.element("r-plus-anticipatory-rate").textContent, "—");
  assert.equal(app.element("telemetry-age").textContent, "6 s ago");
});

test("Setup folds away while a session runs, and stays as people leave it in between", async () => {
  const running = baseState({ supervisor: { ...baseState().supervisor, session_id: "fold-1", state: "RUNNING",
    process_running: true } });
  const app = await createDashboard(baseState());
  assert.equal(app.element("launch-options").open, true);
  app.setState(running);
  await app.poll();
  assert.equal(app.element("launch-options").open, false);
  assert.equal(app.element("setup-title").textContent, "Settings for the next session");
  app.element("launch-options").open = true;
  await app.poll();
  assert.equal(app.element("launch-options").open, true);
  app.element("launch-options").open = false;
  app.setState({ ...running, supervisor: { ...running.supervisor, state: "COMPLETE", process_running: false } });
  await app.poll();
  assert.equal(app.element("launch-options").open, true);
});

test("A new session never shows the numbers of the mouse before it", async () => {
  const before = baseState({ protocol: "spout-training", session_id: "mouse-a", phase: "TRAINING",
    training_reward_index: 30, maximum_training_rewards: 60, connected: true, telemetry_freshness: "FRESH",
    rig: { session: { id: "mouse-a", state: "RUNNING" }, hardware: {}, integrity: {}, protocol: { mouse: "a" } },
    supervisor: { ...baseState().supervisor, session_id: "mouse-a", state: "RUNNING", subject_id: "a" } });
  const app = await createDashboard(before);
  assert.equal(app.element("session-data").hidden, false);
  // The first session ended without a last packet, so the telemetry still calls it running.
  for (const state of ["PREPARING", "ERROR"]) {
    app.setState({ ...before, supervisor: { ...before.supervisor, session_id: "mouse-b", state, subject_id: "b",
      session_history: [{ session_id: "mouse-a" }] } });
    await app.poll();
    assert.equal(app.element("operator-state").textContent, state);
    assert.equal(app.element("operator-subject").textContent, "b");
    assert.equal(app.element("session-data").hidden, true);
    assert.equal(app.element("session-progress").hidden, true);
    assert.equal(app.element("no-session-data").hidden, state === "ERROR");
    assert.equal(app.element("protocol-raw").textContent, "No protocol state received");
  }
});

test("A session started elsewhere stays on the page after it ends, unless a launch failed since", async () => {
  const outside = (state) => baseState({ protocol: "natural-images", session_id: "by-hand", connected: true,
    rig: { session: { id: "by-hand", protocol: "natural-images", state: "COMPLETE" }, hardware: {}, integrity: {}, protocol: {} },
    supervisor: { ...baseState().supervisor, session_id: "from-page", state, launch_error: state === "ERROR" ? "no camera" : null } });
  const app = await createDashboard(outside("COMPLETE"));
  assert.equal(app.element("operator-session-id").textContent, "by-hand");
  assert.equal(app.element("session-data").hidden, false);
  app.setState(outside("ERROR"));
  await app.poll();
  assert.equal(app.element("operator-session-id").textContent, "from-page");
  assert.equal(app.element("session-data").hidden, true);
  assert.equal(app.element("control-help").className, "control-help");
  await app.signIn();
  assert.equal(app.element("control-help").textContent, "no camera");
  assert.equal(app.element("control-help").className, "control-help problem");
});

test("Progress follows the trial count, or else the experiment's own time estimate", async () => {
  const session = (extra, times) => baseState({ session_id: "p-1", connected: true, telemetry_freshness: "FRESH", ...extra,
    supervisor: { ...baseState().supervisor, session_id: "p-1", state: "RUNNING", ...times } });
  const app = await createDashboard(session({ protocol: "reward-conditioning", trial: 50, total_trials: 200 }, { elapsed_s: 90, eta_s: 10 }));
  assert.equal(app.element("progress-bar").value, 0.25);
  app.setState(session({ protocol: "natural-images", stimulus_state: { phase: "TASK", sequence_index: 2 } }, { elapsed_s: 30, eta_s: 10 }));
  await app.poll();
  assert.equal(app.element("trial").textContent, "2");
  assert.equal(app.element("progress-bar").value, 0.75);
  app.setState(session({ protocol: "natural-images" }, { elapsed_s: 30, eta_s: null }));
  await app.poll();
  assert.equal(app.element("progress-bar").hidden, true);
  assert.equal(app.element("trial-fact").hidden, true);
});

test("Rig health lists what is reported and marks problems", async () => {
  const app = await createDashboard(baseState({ session_id: "h-1", protocol: "natural-images", connected: true }));
  assert.equal(app.element("rig-health-empty").hidden, false);
  app.setState(baseState({ session_id: "h-1", protocol: "natural-images", connected: true, rig: { session: {}, protocol: {},
    hardware: { display: "ready", camera_1: null, storage: "session_open", gpio: "error: line busy" },
    integrity: { event_drops: 0, writer_errors: null, camera_errors: 3 } } }));
  await app.poll();
  const read = (id) => app.element(id).children.map((item) => [...item.children.map((child) => child.textContent), item.className]);
  assert.equal(app.element("rig-health-empty").hidden, true);
  assert.deepEqual(read("hardware-strip"), [["Display", "ready", ""], ["Storage", "session open", ""], ["GPIO", "error: line busy", "problem"]]);
  assert.deepEqual(read("integrity-strip"), [["Event drops", "0", ""], ["Camera errors", "3", "problem"]]);
});

test("Earlier sessions show who ran what while the rig is free", async () => {
  const item = { session_id: "old-1", subject_id: "mouse_3", protocol_display_name: "Spout Training", preset_display_name: "Simulation",
    operator: "Dana", state: "ERROR", launch_error: "camera 2 is not connected", started_at_utc: null };
  const idle = baseState({ supervisor: { ...baseState().supervisor, session_history: [item] } });
  const app = await createDashboard(idle);
  assert.equal(app.element("earlier-sessions-card").hidden, false);
  assert.deepEqual(app.element("earlier-sessions").children[0].children.map((cell) => cell.textContent),
    ["—", "mouse_3", "Spout Training · Simulation", "Dana", "Failed", "camera 2 is not connected"]);
  app.setState({ ...idle, supervisor: { ...idle.supervisor, session_id: "new-1", state: "RUNNING" } });
  await app.poll();
  assert.equal(app.element("earlier-sessions-card").hidden, true);
});

test("Trials show one table heading, and image roles in short", async () => {
  const app = await createDashboard(baseState({ protocol: "reward-conditioning", session_id: "t-1",
    protocol_version: "exposure_reward_partial_reversal_v1", connected: true, telemetry_freshness: "FRESH",
    recent_trials: [{ trial: 2, stimulus_role: "low_U_to_U_06", reward_eligible: false, reward_scheduled: false, anticipatory_lick: false },
      { trial: 1, stimulus_role: "medium_R_to_U", reward_eligible: true, reward_scheduled: true, reward_delivered: true, anticipatory_lick: true }] }));
  assert.deepEqual(["reward-conditioning-history-head", "partial-reversal-history-head", "spout-history-head"].map((id) => app.element(id).hidden),
    [true, false, true]);
  assert.deepEqual(app.element("history").children.map((row) => row.children.map((cell) => cell.textContent)),
    [["2", "low U→U #6", "R−", "None", "No"], ["1", "medium R→U", "R+", "Given", "Yes"]]);
});
