(function () {
  "use strict";
  var $ = function (id) { return document.getElementById(id); };
  function text(value) { return value === null || value === undefined || value === "" ? "—" : String(value); }
  function formatEta(seconds) {
    if (seconds === null || seconds === undefined || isNaN(Number(seconds))) return "—";
    var total = Math.max(0, Math.round(Number(seconds))), h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), s = total % 60;
    return (h ? String(h).padStart(2, "0") + ":" : "") + String(m).padStart(2, "0") + ":" + String(s).padStart(2, "0");
  }
  function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }
  function addPair(parent, label, value) {
    var wrapper = document.createElement("div"), heading = document.createElement("strong"), content = document.createElement("div");
    heading.textContent = label; content.className = "value"; content.textContent = text(value); wrapper.appendChild(heading); wrapper.appendChild(content); parent.appendChild(wrapper);
  }
  function addCell(row, value, className) { var cell = document.createElement("td"); cell.textContent = text(value); if (className) cell.className = className; row.appendChild(cell); }
  function finiteNumber(value) { return typeof value === "number" && isFinite(value); }
  function lifecycleState(data) {
    var supervisor = data.supervisor || {}, rigSession = data.rig && data.rig.session || {};
    if (supervisor.state && supervisor.session_id &&
        (!data.session_id || supervisor.session_id === data.session_id)) return String(supervisor.state).toUpperCase();
    return String(rigSession.state || "").toUpperCase();
  }
  // The session in the page's header. The supervisor's own session comes first. One started elsewhere is
  // shown when the supervisor runs nothing, and stays after it ends, unless a failed launch needs a look.
  // Until a new session sends its first packet, the last telemetry is still that of the session before
  // it: its numbers belong to another mouse.
  function shownSession(data) {
    var supervisor = data.supervisor || {}, observed = data.rig && data.rig.session || {};
    var startedElsewhere = !!observed.id && observed.id !== supervisor.session_id &&
      !(supervisor.session_history || []).some(function (item) { return item.session_id === observed.id; });
    var managed = !!(supervisor.available && supervisor.session_id && (isActive(supervisor.state) ||
      !data.unmanaged_session && (!startedElsewhere || supervisor.state === "ERROR")));
    return { managed: managed, observed: observed, source: managed ? supervisor : observed,
      telemetryIsOlder: managed && !!data.session_id && data.session_id !== supervisor.session_id };
  }
  function formatFraction(numerator, denominator) {
    if (!finiteNumber(numerator) || !finiteNumber(denominator)) return "—";
    if (denominator === 0) return "0 / 0 (—)";
    return String(numerator) + " / " + String(denominator) + " (" + Math.round(100 * numerator / denominator) + "%)";
  }
  function formatWater(value, approximate) {
    if (!finiteNumber(value)) return "—";
    var formatted = value >= 1000 ? (value / 1000).toFixed(2).replace(/\.00$/, "").replace(/(\.\d)0$/, "$1") + " mL" : String(Number(value.toFixed(2))) + " µL";
    return approximate ? "~" + formatted : formatted;
  }
  function setHidden(id, hidden) { $(id).hidden = hidden; }
  function isTerminal(state) { return ["COMPLETE", "ERROR", "ABORTED"].indexOf(state) >= 0; }
  function isActive(state) { return ["PREPARING", "READY", "RUNNING", "FINISHING"].indexOf(state) >= 0; }
  // A large share with its counts below; a count that is not known stays a dash.
  function renderRate(id, numerator, denominator, unit) {
    var known = finiteNumber(numerator) && finiteNumber(denominator), rate = known && denominator > 0;
    $(id).textContent = rate ? Math.round(100 * numerator / denominator) + "%" : "—";
    $(id + "-detail").textContent = !known ? "Not known" : denominator === 0 ? "No " + unit + " yet" : numerator + " of " + denominator + " " + unit;
    $(id + "-meter").value = rate ? numerator / denominator : 0;
    setHidden(id + "-meter", !rate);
  }
  // Facts that a protocol does not report are left out instead of shown as a dash.
  function renderFact(id, holder, value) { $(id).textContent = value; if (holder) holder.hidden = value === "—"; }
  function renderRow(id, value) { renderFact(id, $(id).parentNode, value); }
  function roleLabel(role) {
    var parts = /^(high|medium|low)_([RU])_to_([RU])(?:_([0-9]+))?$/.exec(String(role || ""));
    return parts ? parts[1] + " " + parts[2] + "→" + parts[3] + (parts[4] ? " #" + Number(parts[4]) : "") : text(role);
  }
  function formatInteger(value) { return finiteNumber(value) ? String(value) : "—"; }
  function formatSeconds(value) { return finiteNumber(value) ? String(Number(value.toFixed(1))) + " s" : "—"; }
  function formatDuration(seconds) {
    if (seconds < 90) return Math.round(seconds) + " s";
    return seconds < 5400 ? Math.round(seconds / 60) + " min" : Number((seconds / 3600).toFixed(1)) + " h";
  }
  function formatAge(value) { return finiteNumber(value) ? String(Number(value.toFixed(2))) + " s ago" : "—"; }
  var requestedImage = null;
  var requestedNaturalImage = null;
  var SVG_NS = "http://www.w3.org/2000/svg";
  function svgElement(name, attributes, content) {
    var element = document.createElementNS(SVG_NS, name);
    Object.keys(attributes || {}).forEach(function (key) { element.setAttribute(key, attributes[key]); });
    if (content !== undefined) element.textContent = content;
    return element;
  }
  function renderLickTimeline(trial) {
    var svg = $("lick-timeline"), minTime = -0.5, maxTime = 4.0, stimulusOffset = 1.5, left = 30, right = 570, baseline = 138;
    clear(svg);
    var lickTimes = trial && Array.isArray(trial.lick_times_sec) ? trial.lick_times_sec : null;
    setHidden("lick-timeline-section", !lickTimes);
    if (!lickTimes) return;
    function xFor(time) { return left + ((time - minTime) / (maxTime - minTime)) * (right - left); }
    // This is protocol-intended epoch timing for operator feedback, not photodiode measurement.
    svg.appendChild(svgElement("path", { d: "M " + left + " 49 H " + xFor(0) + " V 30 H " + xFor(stimulusOffset) + " V 49 H " + right, "class": "stimulus-epoch" }));
    svg.appendChild(svgElement("text", { x: (xFor(0) + xFor(stimulusOffset)) / 2, y: 20, "text-anchor": "middle", "class": "timeline-message" }, "VISUAL STIMULUS"));
    svg.appendChild(svgElement("rect", { x: xFor(0), y: 74, width: xFor(1) - xFor(0), height: 48, "class": "anticipatory-band" }));
    svg.appendChild(svgElement("text", { x: (xFor(0) + xFor(1)) / 2, y: 67, "text-anchor": "middle", "class": "timeline-message" }, "ANTICIPATORY 0–1 s"));
    svg.appendChild(svgElement("line", { x1: left, y1: baseline, x2: right, y2: baseline, "class": "axis" }));
    [[-0.5, "-0.5"], [0, "0"], [1, "1.0"], [4, "4.0 s"]].forEach(function (label) {
      var x = xFor(label[0]);
      svg.appendChild(svgElement("line", { x1: x, y1: baseline - 5, x2: x, y2: baseline + 5, "class": "axis-tick" }));
      svg.appendChild(svgElement("text", { x: x, y: 181, "text-anchor": "middle" }, label[1]));
    });
    var numericLicks = lickTimes.filter(function (value) { return typeof value === "number" && isFinite(value); });
    var validLicks = numericLicks.filter(function (value) { return value >= minTime && value <= maxTime; });
    validLicks.forEach(function (value) { var x = xFor(value); svg.appendChild(svgElement("line", { x1: x, y1: baseline - 18, x2: x, y2: baseline + 18, "class": "lick-tick" })); });
    if (!validLicks.length) {
      var message = lickTimes.length === 0 ? "No licks" : (numericLicks.length ? "No licks in displayed window" : "Lick timing unavailable");
      svg.appendChild(svgElement("text", { x: 300, y: 130, "text-anchor": "middle", "class": "timeline-message" }, message));
    }
    var stimX = xFor(0);
    svg.appendChild(svgElement("line", { x1: stimX, y1: 78, x2: stimX, y2: 161, "class": "stim-marker" }));
    svg.appendChild(svgElement("text", { x: stimX + 5, y: 96, "class": "marker-label stim-label" }, "STIM"));
    if (trial.reward_omission === true || trial.reward_delivered === true) {
      var rewardX = xFor(1), rewardClass = trial.reward_omission === true ? "omission-marker" : "reward-marker", rewardLabel = trial.reward_omission === true ? "OMISSION" : "REWARD";
      svg.appendChild(svgElement("line", { x1: rewardX, y1: 78, x2: rewardX, y2: 161, "class": rewardClass }));
      svg.appendChild(svgElement("text", { x: rewardX + 5, y: 96, "class": "marker-label " + (trial.reward_omission === true ? "omission-label" : "reward-label") }, rewardLabel));
    }
  }
  function setPreview(filename) {
    var image = $("preview-image"), message = $("preview-message"), empty = $("stimulus-preview-empty");
    if (!filename) { requestedImage = null; image.hidden = true; image.removeAttribute("src"); message.hidden = true; empty.hidden = false; return; }
    if (filename === requestedImage) return;
    requestedImage = filename; image.hidden = true; message.hidden = true; empty.hidden = true;
    image.onload = function () { if (requestedImage === filename) { image.hidden = false; message.hidden = true; empty.hidden = true; } };
    image.onerror = function () { if (requestedImage === filename) { image.hidden = true; message.hidden = false; empty.hidden = true; } };
    image.src = "/stimulus-image/" + encodeURIComponent(filename);
  }
  function clearNaturalPreview(message, className) {
    var image = $("preview-image"), empty = $("stimulus-preview-empty"), preview = image.parentNode;
    requestedNaturalImage = null;
    image.hidden = true; image.removeAttribute("src"); $("preview-message").hidden = true;
    empty.textContent = message; empty.hidden = false;
    preview.classList.remove("gray", "stale");
    if (className) preview.classList.add(className);
  }
  function setNaturalPreview(sessionId, filename) {
    var identity = sessionId + "/" + filename;
    if (identity === requestedNaturalImage) return;
    requestedImage = null; requestedNaturalImage = identity;
    var image = $("preview-image"), empty = $("stimulus-preview-empty"), message = $("preview-message");
    image.hidden = true; message.hidden = true; empty.hidden = true;
    image.onload = function () { if (requestedNaturalImage === identity) { image.hidden = false; message.hidden = true; } };
    image.onerror = function () { if (requestedNaturalImage === identity) { image.hidden = true; message.hidden = false; } };
    image.src = "/api/stimulus-image/" + encodeURIComponent(sessionId) + "/" + encodeURIComponent(filename);
  }
  function renderNaturalStimulus(data, isNatural) {
    if (!isNatural) { requestedNaturalImage = null; return; }
    var current = data.stimulus_state;
    var terminal = isTerminal(lifecycleState(data));
    var fresh = data.telemetry_freshness === "FRESH";
    if (terminal) {
      $("image").textContent = "—"; $("stimulus-role").textContent = "Session ended";
      clearNaturalPreview("Session ended", "gray");
      return;
    }
    if (!fresh) {
      $("image").textContent = "—"; $("stimulus-role").textContent = "UNKNOWN";
      clearNaturalPreview("STALE / UNKNOWN", "stale");
      return;
    }
    if (!current || typeof current !== "object") {
      $("image").textContent = "—"; $("stimulus-role").textContent = "Unavailable";
      clearNaturalPreview("Image assets unavailable", "gray");
      return;
    }
    var phase = text(current.phase);
    $("stimulus-role").textContent = phase;
    if (current.stimulus_kind === "gray") {
      $("image").textContent = "Gray";
      clearNaturalPreview("Gray interval · " + phase, "gray");
      return;
    }
    var filename = current.image_filename;
    if (current.stimulus_kind !== "natural_image" || typeof filename !== "string" ||
        !/^natimg_center_[0-9]{4}\.png$/.test(filename) || Number(filename.slice(14, 18)) >= 2800 ||
        !data.session_id) {
      $("image").textContent = "—";
      clearNaturalPreview("Image preview unavailable", "gray");
      return;
    }
    $("image").textContent = text(current.image_id);
    $("preview-image").parentNode.classList.remove("gray", "stale");
    setNaturalPreview(data.session_id, filename);
  }
  function renderLickActivity(data) {
    var licks = data.lick_state, fresh = data.telemetry_freshness === "FRESH";
    var ended = isTerminal(lifecycleState(data));
    var channels = licks && licks.channels;
    var hasChannels = channels && (channels.left || channels.right);
    var aggregate = $("lick-aggregate-summary");
    var hasAggregate = data.lick_aggregate_available === true;
    var inUse = ["left", "right"].some(function (name) {
      var status = channels && channels[name] && channels[name].status;
      return channels && channels[name] && status !== "not_requested" && status !== "not_configured";
    });
    setHidden("lick-card", !inUse && !(hasAggregate && !hasChannels));
    setHidden("natural-lick-feedback", !inUse);
    if (hasAggregate && !hasChannels) {
      aggregate.hidden = false;
      aggregate.textContent = "Both spouts together · last 2 s: " + formatInteger(data.recent_lick_count_2s) +
        (!fresh ? " (stale)" : "") + " · session total: " + formatInteger(data.total_lick_onset_count_session) +
        (!fresh ? " (stale)" : "");
    } else {
      aggregate.hidden = true;
      aggregate.textContent = "";
    }
    ["left", "right"].forEach(function (name) {
      var channel = channels && channels[name];
      var status = channel && channel.status;
      var available = channel && channel.available === true;
      var onset = $("lick-" + name + "-onset");
      var recent = available && status === "available" && fresh && !ended &&
        finiteNumber(channel.last_lick_age_sec) && channel.last_lick_age_sec >= 0 &&
        channel.last_lick_age_sec <= 1.5;
      var label = ended ? "Session ended" : !fresh ? (data.telemetry_freshness === "NONE" ? "No telemetry" : "STALE") :
        status === "not_requested" ? "GPIO not requested" :
        status === "not_configured" ? "Not configured" :
        status === "session_ended" || ended ? "Session ended" :
        available ? "Available" : (hasAggregate ? "Channel data unavailable" : "Not available");
      $("lick-" + name + "-status").textContent = label;
      if (!available || !fresh || ended) {
        $("lick-" + name + "-contact").textContent = ended ? "—" : !fresh ?
          (data.telemetry_freshness === "NONE" ? "Unknown" : "Unknown (stale)") : "—";
        onset.textContent = "—";
      } else {
        $("lick-" + name + "-contact").textContent = channel.contact_active === true ? "Active" :
          channel.contact_active === false ? "Inactive" : "Unknown";
        onset.textContent = recent ? "LICK" : "—";
      }
      onset.className = recent ? "onset-active" : "";
      ["recent", "total"].forEach(function (metric) {
        var field = metric === "recent" ? "recent_lick_count_2s" : "total_lick_onset_count_session";
        var hasCount = channel && finiteNumber(channel[field]);
        var value = hasCount ? formatInteger(channel[field]) : "—";
        if (hasCount && !fresh) value += " (stale)";
        $("lick-" + name + "-" + metric).textContent = value;
      });
    });
  }
  function rewardLabel(trial) {
    if (trial.reward_omission === true) return "Left out";
    if (trial.reward_delivered === true) return "Given";
    if (trial.reward_eligible === false) return "None";
    if (trial.reward_scheduled === false) return "None";
    return "Unknown";
  }
  function rewardContactLabel(trial) {
    if (trial.reward_contacted === true) return "Yes";
    if (trial.reward_contacted === false && trial.reward_delivered === true) return "No";
    if (trial.reward_delivered === false || trial.reward_omission === true || trial.reward_scheduled === false) return "N/A";
    return "Unknown";
  }
  function renderRewardBehavior(data) {
    renderRate("reward-contact-rate", data.task_reward_trains_contacted_session, data.task_reward_trains_verified_session, "rewards");
    renderRate("rewarded-cue-anticipatory-rate", data.task_rewarded_high_cue_anticipatory_lick_trials_session, data.task_rewarded_high_cue_trials_completed_session, "trials");
    renderRate("unrewarded-cue-anticipatory-rate", data.task_unrewarded_high_cue_anticipatory_lick_trials_session, data.task_unrewarded_high_cue_trials_completed_session, "trials");
    renderRow("low-prob-cue-anticipatory-rate", protocolFraction(data.task_low_probability_cue_anticipatory_lick_trials_session, data.task_low_probability_cue_trials_completed_session));
    $("water-delivered").textContent = formatWater(data.task_water_delivered_ul_session, false);
    renderRow("water-likely-consumed", formatWater(data.task_water_likely_consumed_ul_session, true));
    $("reward-volume").textContent = formatWater(data.reward_volume_ul_per_train, false);
  }
  function protocolFraction(numerator, denominator) {
    return finiteNumber(numerator) && finiteNumber(denominator) && denominator > 0 ? formatFraction(numerator, denominator) : "—";
  }
  function protocolRate(numerator, denominator) {
    return finiteNumber(numerator) && finiteNumber(denominator) && denominator > 0 ? numerator / denominator : null;
  }
  // rpi_vstim judges reversal readiness only after this many trials; a few early trials mean little.
  var FULL_SESSION_TRIALS = 500;
  function renderPartialReversalBehavior(data) {
    var plusRate = protocolRate(data.task_r_plus_cue_anticipatory_lick_trials_session, data.task_r_plus_cue_trials_completed_session);
    var minusRate = protocolRate(data.task_r_minus_cue_anticipatory_lick_trials_session, data.task_r_minus_cue_trials_completed_session);
    renderRow("new-reward-contact-rate", protocolFraction(data.task_reward_trains_contacted_session, data.task_reward_trains_verified_session));
    renderRate("r-plus-anticipatory-rate", data.task_r_plus_cue_anticipatory_lick_trials_session, data.task_r_plus_cue_trials_completed_session, "trials");
    renderRate("r-minus-anticipatory-rate", data.task_r_minus_cue_anticipatory_lick_trials_session, data.task_r_minus_cue_trials_completed_session, "trials");
    $("r-discrimination").textContent = plusRate === null || minusRate === null ? "—" : (plusRate >= minusRate ? "+" : "") + Math.round((plusRate - minusRate) * 100) + " pp";
    renderRow("r-plus-omission-rate", protocolFraction(data.task_r_plus_omission_anticipatory_lick_trials_session, data.task_r_plus_omission_trials_completed_session));
    var readiness = "—";
    var plusTrials = data.task_r_plus_cue_trials_completed_session, minusTrials = data.task_r_minus_cue_trials_completed_session;
    if (finiteNumber(plusTrials) && finiteNumber(minusTrials) && plusTrials + minusTrials < FULL_SESSION_TRIALS) {
      readiness = isTerminal(lifecycleState(data)) ? "NOT ASSESSED" : "AFTER " + FULL_SESSION_TRIALS + " TRIALS";
    } else if (plusRate !== null && finiteNumber(minusTrials)) {
      readiness = plusRate < 0.8 ? "NOT YET" : (minusRate !== null && (minusRate >= 0.5 || plusRate - minusRate < 0.2) ? "CHECK DISCRIMINATION" : "READY CANDIDATE");
    }
    $("reversal-readiness").textContent = readiness;
    $("high-r-plus-rate").textContent = protocolFraction(data.task_high_r_plus_cue_anticipatory_lick_trials_session, data.task_high_r_plus_cue_trials_completed_session);
    $("high-r-minus-rate").textContent = protocolFraction(data.task_high_r_minus_cue_anticipatory_lick_trials_session, data.task_high_r_minus_cue_trials_completed_session);
    $("medium-r-plus-rate").textContent = protocolFraction(data.task_medium_r_plus_cue_anticipatory_lick_trials_session, data.task_medium_r_plus_cue_trials_completed_session);
    $("medium-r-minus-rate").textContent = protocolFraction(data.task_medium_r_minus_cue_anticipatory_lick_trials_session, data.task_medium_r_minus_cue_trials_completed_session);
    $("low-r-minus-rate").textContent = protocolFraction(data.task_low_r_minus_cue_anticipatory_lick_trials_session, data.task_low_r_minus_cue_trials_completed_session);
    $("new-water-delivered").textContent = formatWater(data.task_water_delivered_ul_session, false);
    $("new-bait-water").textContent = formatWater(data.bait_water_ul_session, false);
    $("new-total-water").textContent = formatWater(data.total_water_ul_session, false);
    renderRow("new-water-likely-consumed", formatWater(data.task_water_likely_consumed_ul_session, true));
    renderRow("new-reward-volume", formatWater(data.reward_volume_ul_per_train, false));
  }
  function renderSpoutBehavior(data) {
    var fresh = data.telemetry_freshness === "FRESH";
    var ended = isTerminal(lifecycleState(data));
    renderRate("spout-retrieval-rate", data.retrieval_success_count_session, data.completed_training_reward_count, "rewards");
    var windowRewards = finiteNumber(data.criterion_window_rewards) ? data.criterion_window_rewards : 20;
    $("spout-recent20-title").textContent = "Last " + windowRewards + " rewards";
    if (data.criterion_evaluable) renderRate("spout-recent20", data.recent_20_success_count, windowRewards, "collected");
    else {
      $("spout-recent20").textContent = "—"; setHidden("spout-recent20-meter", true);
      $("spout-recent20-detail").textContent = "Known after " + windowRewards + " rewards";
    }
    var criterion = data.training_passed === true ? "PASS" : (!data.criterion_evaluable ? "NOT YET" : data.phase === "COMPLETE" ? "NOT REACHED" : "NOT YET");
    $("spout-criterion").textContent = criterion;
    setHidden("spout-pass-reward-row", !(data.training_passed === true && finiteNumber(data.training_pass_reward_index)));
    $("spout-pass-reward").textContent = formatInteger(data.training_pass_reward_index);
    $("spout-training-water").textContent = formatWater(data.task_water_delivered_ul_session, false);
    $("spout-bait-water").textContent = formatWater(data.bait_water_ul_session, false);
    $("spout-total-water").textContent = formatWater(data.total_water_ul_session, false);
    renderRow("spout-reward-volume", formatWater(data.reward_volume_ul, false));
    $("spout-bait-drops").textContent = finiteNumber(data.bait_total) ? formatInteger(data.completed_bait_reward_count) + " / " + data.bait_total : formatInteger(data.completed_bait_reward_count);
    renderRate("spout-bait-contact", data.bait_contacted_count_session, data.completed_bait_reward_count, "drops");
    $("spout-manual-bait-water").textContent = formatWater(data.bait_water_ul_session, false);
    var hasLicks = data.lick_aggregate_available === true;
    setHidden("spout-lick-tile", !hasLicks);
    $("spout-recent-licks").textContent = hasLicks ? formatInteger(data.recent_lick_count_2s) + (!fresh ? " (stale)" : "") : "—";
    var lastLickAge = formatAge(data.last_lick_age_sec);
    $("spout-last-lick").textContent = hasLicks ? lastLickAge + (!fresh && finiteNumber(data.last_lick_age_sec) ? " (stale)" : "") : "—";
    var licking = fresh && !ended && data.licking_active === true;
    $("spout-lick-status").textContent = !hasLicks ? "Not available" : ended ? "Session ended" : !fresh ? "STALE" : licking ? "LICKING" : "quiet";
    $("spout-lick-status").className = licking ? "licking" : "quiet";
    var lastBait = data.last_bait_contacted === true ? "Last one contacted" : data.last_bait_contacted === false ? "Last one not contacted" : "";
    if (lastBait && finiteNumber(data.last_bait_first_lick_latency_sec)) lastBait += " after " + formatSeconds(data.last_bait_first_lick_latency_sec);
    $("spout-last-bait").textContent = data.manual_start_requested === true ? "Training starts after this drop" :
      data.phase === "MANUAL_START_DELAY" ? "Training is starting" : lastBait || (data.phase === "MANUAL_BAIT" ? "Waiting for operator" : "");
  }
  function spoutContact(value) { return value === true ? "Yes" : value === false ? "No" : "—"; }
  function currentRewardLabel(trial) { return trial.reward_eligible === true ? "R+" : trial.reward_eligible === false ? "R−" : "—"; }
  function renderHistory(data, isSpout, isNewProtocol) {
    var body = $("history");
    clear(body);
    setHidden("reward-conditioning-history-head", isSpout || isNewProtocol);
    setHidden("partial-reversal-history-head", isSpout || !isNewProtocol);
    setHidden("spout-history-head", !isSpout);
    $("history-title").textContent = isSpout ? "RECENT REWARDS" : "RECENT TRIALS";
    var rows = (data.recent_trials || []).slice(0, 20);
    // Lick columns appear once a protocol sends those numbers.
    var lickColumns = [["spout-lick-head-latency", "first_lick_latency_sec", formatSeconds], ["spout-lick-head-05", "lick_count_reward_to_0p5_sec", formatInteger],
      ["spout-lick-head-25", "lick_count_reward_to_2p5_sec", formatInteger]].filter(function (column) {
      var known = isSpout && rows.some(function (trial) { return finiteNumber(trial[column[1]]); });
      setHidden(column[0], !known); return known;
    });
    if (!rows.length) { var empty = document.createElement("tr"), emptyCell = document.createElement("td"); emptyCell.colSpan = 5; emptyCell.className = "empty"; emptyCell.textContent = isSpout ? "No scheduled rewards" : "No trial history"; empty.appendChild(emptyCell); body.appendChild(empty); return; }
    rows.forEach(function (trial) {
      var row = document.createElement("tr");
      if (isSpout) { addCell(row, trial.training_reward_index !== undefined ? trial.training_reward_index : trial.trial); addCell(row, spoutContact(trial.reward_contacted), trial.reward_contacted ? "yes" : "no"); lickColumns.forEach(function (column) { addCell(row, column[2](trial[column[1]])); }); }
      else if (isNewProtocol) { addCell(row, trial.trial); addCell(row, roleLabel(trial.stimulus_role)); addCell(row, currentRewardLabel(trial)); addCell(row, rewardLabel(trial)); addCell(row, trial.anticipatory_lick === true ? "Yes" : trial.anticipatory_lick === false ? "No" : "—", trial.anticipatory_lick ? "yes" : "no"); }
      else { addCell(row, trial.trial); addCell(row, trial.stimulus_role); addCell(row, rewardLabel(trial)); addCell(row, trial.reward_omission ? "Yes" : "No"); addCell(row, trial.anticipatory_lick ? "Yes" : "No", trial.anticipatory_lick ? "yes" : "no"); }
      body.appendChild(row);
    });
  }
  function trialSummary(trial) {
    var condition;
    if (trial.reward_omission === true) condition = "Reward omission";
    else if (trial.reward_scheduled === true) condition = "Rewarded cue";
    else if (trial.reward_scheduled === false) condition = "Unrewarded cue";
    else if (trial.stimulus_role) condition = String(trial.stimulus_role);
    else return "Trial summary unavailable";
    if (typeof trial.anticipatory_lick !== "boolean") return condition;
    return condition + " + " + (trial.reward_scheduled === false ? (trial.anticipatory_lick ? "lick" : "no lick") : (trial.anticipatory_lick ? "anticipatory lick" : "no anticipatory lick"));
  }
  function renderProgress(data, session, isSpout, isNatural, isBaitView) {
    var stimulus = isNatural && data.stimulus_state || {};
    var done = isSpout ? data.training_reward_index : isNatural ? stimulus.sequence_index : data.trial;
    var total = isSpout ? data.maximum_training_rewards : isNatural && finiteNumber(stimulus.sequence_total) ? stimulus.sequence_total : data.total_trials;
    var of = function (value, all) { return finiteNumber(value) ? value + (finiteNumber(all) ? " / " + all : "") : "—"; };
    renderFact("trial", $("trial-fact"), isSpout ? "—" : of(done, total));
    renderFact("spout-reward-progress", $("spout-reward-fact"), isSpout && !isBaitView ? of(done, total) : "—");
    renderFact("phase", $("phase-fact"), text(isNatural ? stimulus.phase : data.phase));
    renderFact("phase-contingency", $("contingency-fact"), isSpout ? "—" : text(data.contingency_phase));
    renderFact("block", $("block-fact"), of(data.block, data.total_blocks));
    renderFact("spout-next-reward", $("next-reward-fact"), !isSpout || isBaitView || data.phase === "COMPLETE" ? "—" : formatSeconds(data.next_reward_in_sec));
    // Without a trial count, the experiment's own estimate of the time left says how far it is.
    var elapsed = session.source.elapsed_s, eta = session.source.eta_s, running = String(session.source.state).toUpperCase() === "RUNNING";
    var fraction = finiteNumber(done) && finiteNumber(total) && total > 0 ? done / total :
      running && finiteNumber(elapsed) && finiteNumber(eta) && elapsed + eta > 0 ? elapsed / (elapsed + eta) : null;
    $("progress-bar").value = fraction === null ? 0 : Math.min(1, fraction);
    setHidden("progress-bar", fraction === null);
    setHidden("session-progress", $("session-data").hidden);
  }
  function render(data) {
    var supervisor = data.supervisor || {}, rigSession = data.rig && data.rig.session || {};
    var supervisorMatches = supervisor.session_id && (!data.session_id || supervisor.session_id === data.session_id);
    var activeProtocol = supervisorMatches ? (supervisor.protocol_id || supervisor.protocol || data.protocol || rigSession.protocol) :
      (data.protocol || rigSession.protocol);
    // The suite writes protocol names with hyphens, and the registry with underscores.
    activeProtocol = String(activeProtocol || "").replace(/-/g, "_");
    var isSpout = activeProtocol === "spout_training";
    var isNewProtocol = activeProtocol === "exposure_reward_partial_reversal_v1" || data.protocol_version === "exposure_reward_partial_reversal_v1" || data.new_reward_protocol_behavior_available === true;
    var isNatural = activeProtocol === "natural_images";
    var isLegacyReward = activeProtocol === "reward_conditioning";
    var isBaitPhase = data.phase === "BAIT" || data.phase === "MANUAL_BAIT" || data.phase === "MANUAL_START_DELAY";
    var isBaitView = isSpout && (isBaitPhase || (!data.phase && data.manual_bait_active === true));
    var isWater = isSpout || isNewProtocol || isLegacyReward;
    var session = shownSession(data), active = isActive(String(session.source.state || "").toUpperCase());
    var hasData = !session.telemetryIsOlder && (!!data.session_id || finiteNumber(data.last_packet_age_sec));
    setHidden("session-data", !hasData);
    setHidden("no-session-data", hasData || !active);
    $("no-session-data").textContent = "Waiting for the first data of this session.";
    renderRow("telemetry-age", finiteNumber(data.last_packet_age_sec) ? formatDuration(data.last_packet_age_sec) + " ago" : "—");
    // Water sessions report a trial once it is over, so the picture is not what is on screen now.
    var isLastTrial = data.stimulus_is_last_trial === true && !isNatural;
    $("stimulus-title").textContent = isLastTrial ? "STIMULUS OF THE LAST FINISHED TRIAL" : "CURRENT STIMULUS";
    $("trial-label").textContent = isNatural ? "Image" : isLastTrial ? "Trials finished" : "Trial";
    renderNaturalStimulus(data, isNatural);
    renderLickActivity(data);
    // Silence is only a warning while a session should be reporting.
    $("connection").className = "status " + (data.connected ? "live" : active ? "stale" : "off"); $("connection").lastElementChild.textContent = data.status || "STALE";
    setHidden("reward-conditioning-session-view", isSpout); setHidden("spout-session-view", !isSpout);
    var showStimulus = !isSpout && (isNatural || isWater || !!data.image);
    var showOutcome = !isSpout && !isNatural && (isWater || !!data.last_trial);
    setHidden("stimulus-view", !showStimulus); setHidden("outcome-summary", !showOutcome);
    setHidden("stimulus-card", !showStimulus && !showOutcome);
    setHidden("history-card", isNatural || !(isWater || (data.recent_trials || []).length));
    setHidden("legacy-behavior-view", isNewProtocol || !isLegacyReward); setHidden("legacy-details", isNewProtocol || !isLegacyReward);
    setHidden("partial-reversal-behavior-view", isSpout || isNatural || !isNewProtocol); setHidden("partial-reversal-details", isSpout || isNatural || !isNewProtocol);
    if (isSpout) {
      setHidden("spout-behavior-scheduled", isBaitView);
      setHidden("spout-behavior-manual", !isBaitView);
    }
    if (isSpout) {
      setPreview(null);
      renderSpoutBehavior(data);
    } else if (isNatural) {
      renderLickTimeline(null);
    } else {
      $("image").textContent = text(data.image); $("stimulus-role").textContent = roleLabel(data.stimulus_role); setPreview(data.image);
      if (isNewProtocol) renderPartialReversalBehavior(data); else renderRewardBehavior(data);
      renderLickTimeline(data.last_trial);
    }
    renderProgress(data, session, isSpout, isNatural, isBaitView);
    var columns = ["stimulus-card", "history-card"].filter(function (id) { return !$(id).hidden; }).length;
    var hasDetails = ["partial-reversal-details", "legacy-details", "lick-card"].some(function (id) { return !$(id).hidden; });
    setHidden("details-column", !hasDetails);
    $("live-grid").className = "grid live-grid columns-" + (columns + (hasDetails ? 1 : 0)) + (isNatural ? " picture-first" : "");
    setHidden("live-grid", !columns && !hasDetails);
    var last = data.last_trial, lastNode = $("last-trial"), summaryNode = $("last-summary");
    clear(lastNode);
    summaryNode.textContent = last ? trialSummary(last) : "No completed trial received";
    if (last) {
      addPair(lastNode, "Trial", last.trial);
      addPair(lastNode, "Water", rewardLabel(last));
      if (["Yes", "No"].indexOf(rewardContactLabel(last)) >= 0) addPair(lastNode, "Reward contacted", rewardContactLabel(last));
      if (isNewProtocol) addPair(lastNode, "Cue", currentRewardLabel(last));
      if (last.reward_trajectory !== undefined && last.reward_trajectory !== null) addPair(lastNode, "Trajectory", last.reward_trajectory);
    }
    renderHistory(data, isSpout, isNewProtocol);
  }
  var signedInOperator = null;
  var protocolChoices = [];
  var runtimeFieldInputs = {};
  var parameterInputs = {};
  var profileChoices = [];
  var selectedProfile = null;
  var profileBaseParameters = {};
  var profileRequestSequence = 0;
  var baitBusyUntil = {};
  var pendingControlIds = {};
  var hardwareLabels = { display: "Display", camera_1: "Camera 1", camera_2: "Camera 2", storage: "Storage", gpio: "GPIO", irig: "IRIG", chrony: "Chrony", audio: "Audio" };
  var integrityLabels = { event_drops: "Event drops", writer_errors: "Writer errors", kms_completed: "KMS completed", kms_long_intervals: "KMS long intervals", camera_errors: "Camera errors" };
  var PROBLEM = /error|fail|fault|lost|missing|disconnect|unavailable|degraded/i;
  function addStatus(parent, label, value, isProblem) {
    var item = document.createElement("div"), name = document.createElement("span"), content = document.createElement("strong");
    if (isProblem) item.className = "problem";
    name.textContent = label; content.textContent = statusValue(value); item.appendChild(name); item.appendChild(content); parent.appendChild(item);
  }
  function renderHardwareStatus(parent, values, compact) {
    clear(parent);
    var words = function (value) { return typeof value === "string" ? value.replace(/_/g, " ") : value; };
    Object.keys(hardwareLabels).forEach(function (key) {
      if (compact && (values[key] === null || values[key] === undefined)) return;
      if ((key === "camera_1" || key === "camera_2") && Array.isArray(values.cameras) && values.cameras.length) return;
      addStatus(parent, hardwareLabels[key], words(values[key]), PROBLEM.test(statusValue(values[key])));
    });
    (values.cameras || []).forEach(function (camera, index) {
      if (!camera || typeof camera !== "object") return;
      var cameraId = camera.camera_id || camera.id || camera.role || "Camera " + (index + 1);
      var label = camera.role && camera.role !== cameraId ? cameraId + " (" + camera.role + ")" : cameraId;
      addStatus(parent, label, words(camera.state || "unknown"), PROBLEM.test(camera.state || ""));
    });
  }
  function renderIntegrityStatus(parent, values, compact) {
    clear(parent);
    Object.keys(integrityLabels).forEach(function (key) {
      var isError = ["event_drops", "writer_errors", "camera_errors"].indexOf(key) >= 0;
      if (compact && (!isError || values[key] === null || values[key] === undefined)) return;
      addStatus(parent, integrityLabels[key], values[key], isError && values[key] > 0);
    });
  }
  function statusValue(value) {
    if (value === null || value === undefined) return "—";
    if (typeof value === "object") { try { value = JSON.stringify(value); } catch (_error) { value = "[value]"; } }
    return String(value).length > 100 ? String(value).slice(0, 97) + "…" : String(value);
  }
  function selectedProtocol() {
    return protocolChoices.find(function (item) { return item.protocol_id === $("protocol-select").value; });
  }
  function selectedPreset() {
    var protocol = selectedProtocol();
    return protocol && protocol.presets.find(function (item) { return item.preset_id === $("preset-select").value; });
  }
  function settingKey(protocolId, presetId) { return "rig-monitor-profile:" + protocolId + ":" + presetId; }
  function rememberSelection() {
    try {
      localStorage.setItem("rig-monitor-protocol", $("protocol-select").value || "");
      localStorage.setItem("rig-monitor-preset:" + $("protocol-select").value, $("preset-select").value || "");
    } catch (_error) { /* Storage is optional; profiles remain server-side. */ }
  }
  function parameterDefaults(preset) {
    var result = {};
    (preset && Array.isArray(preset.parameters) ? preset.parameters : []).forEach(function (parameter) {
      result[parameter.name] = parameter.default;
    });
    return result;
  }
  function readParameterValues() {
    var result = {};
    Object.keys(parameterInputs).forEach(function (name) {
      var input = parameterInputs[name];
      if (input.value !== "" && /^-?\d+$/.test(input.value)) result[name] = Number(input.value);
    });
    return result;
  }
  function parameterInputsValid() {
    return Object.keys(parameterInputs).every(function (name) { return parameterInputs[name].checkValidity(); });
  }
  function settingsValid() {
    return parameterInputsValid();
  }
  function sameParameters(left, right) {
    var keys = Object.keys(left || {}), otherKeys = Object.keys(right || {});
    return keys.length === otherKeys.length && keys.every(function (key) { return left[key] === right[key]; });
  }
  function updateSettingsSummary() {
    var preset = selectedPreset(), values = readParameterValues(), definitions = preset && preset.parameters || [];
    var summary = definitions.map(function (parameter) {
      var suffix = parameter.units ? " " + parameter.units : "";
      return parameter.display_name + ": " + text(values[parameter.name]) + suffix;
    });
    $("resolved-settings-summary").textContent = summary.length ? summary.join(" · ") : "No editable settings for this preset.";
    var dirty = !sameParameters(values, profileBaseParameters);
    var label = selectedProfile ? (selectedProfile.valid === false && !dirty ? "Invalid profile" :
      (dirty ? "Unsaved changes" : "Profile v" + selectedProfile.version)) : (dirty ? "Unsaved changes" : "Defaults");
    $("settings-dirty").textContent = label;
    $("settings-dirty").className = "settings-dirty" + (dirty || (selectedProfile && selectedProfile.valid === false) ? " dirty" : "");
    var hasFields = definitions.length > 0, authorized = !!signedInOperator;
    $("profile-save-button").disabled = !hasFields || !authorized || !parameterInputsValid() || !$("profile-name").value.trim();
    $("profile-update-button").disabled = !hasFields || !authorized || !selectedProfile ||
      !Number.isInteger(selectedProfile.version) || !parameterInputsValid() || !$("profile-name").value.trim();
    $("profile-delete-button").disabled = !authorized || !selectedProfile;
    $("settings-defaults-button").disabled = !hasFields;
  }
  function setProfileSelection(profileId) {
    var selected = profileChoices.find(function (item) { return item.profile_id === profileId; });
    selectedProfile = selected || null;
    profileBaseParameters = selected ? Object.assign({}, selected.parameters || {}) : parameterDefaults(selectedPreset());
    if (selected) {
      Object.keys(parameterInputs).forEach(function (name) {
        if (Object.prototype.hasOwnProperty.call(selected.parameters || {}, name)) {
          parameterInputs[name].value = String(selected.parameters[name]);
        } else parameterInputs[name].value = "";
      });
      $("profile-name").value = selected.name || "";
      $("profile-message").textContent = selected.valid === false ?
        "This saved profile needs correction: " + (selected.error || "invalid settings") +
        ". Correct supported values and update it, or save them as a new profile if its schema is obsolete." : "";
    } else {
      Object.keys(parameterInputs).forEach(function (name) {
        parameterInputs[name].value = String(profileBaseParameters[name]);
      });
      $("profile-name").value = "";
      $("profile-message").textContent = "";
    }
    try {
      if (selected) localStorage.setItem(settingKey($("protocol-select").value, $("preset-select").value), selected.profile_id);
      else localStorage.removeItem(settingKey($("protocol-select").value, $("preset-select").value));
    } catch (_error) { /* Selection persistence is optional. */ }
    updateSettingsSummary();
    renderOperatorFromLastState();
  }
  function loadProfiles(preferredProfileId) {
    var protocol = $("protocol-select").value, preset = $("preset-select").value;
    var sequence = ++profileRequestSequence, select = $("session-profile-select");
    profileChoices = []; clear(select); select.appendChild(new Option("Protocol defaults", ""));
    if (!protocol || !preset) { setProfileSelection(""); return; }
    fetch("/api/profiles?protocol_id=" + encodeURIComponent(protocol) + "&preset_id=" + encodeURIComponent(preset),
      { cache: "no-store" }).then(function (response) {
      if (!response.ok) throw new Error("Saved profiles unavailable");
      return response.json();
    }).then(function (items) {
      if (sequence !== profileRequestSequence || protocol !== $("protocol-select").value || preset !== $("preset-select").value) return;
      profileChoices = Array.isArray(items) ? items : [];
      profileChoices.forEach(function (profile) {
        var label = profile.name || "Invalid profile";
        if (profile.valid === false) label += " · needs correction";
        select.appendChild(new Option(label, profile.profile_id));
      });
      var stored = preferredProfileId || null;
      try { stored = localStorage.getItem(settingKey(protocol, preset)); } catch (_error) { stored = null; }
      if (preferredProfileId) stored = preferredProfileId;
      if (stored && profileChoices.some(function (item) { return item.profile_id === stored; })) {
        select.value = stored;
        setProfileSelection(stored);
      } else setProfileSelection("");
    }).catch(function (error) {
      if (sequence === profileRequestSequence) $("profile-message").textContent = error.message;
    });
  }
  function renderSessionSettings() {
    var container = $("parameter-fields"), preset = selectedPreset();
    clear(container); parameterInputs = {}; selectedProfile = null;
    profileBaseParameters = parameterDefaults(preset);
    (preset && Array.isArray(preset.parameters) ? preset.parameters : []).forEach(function (parameter) {
      if (parameter.type !== "integer") return;
      var wrapper = document.createElement("div"), label = document.createElement("label");
      var input = document.createElement("input"), help = document.createElement("small");
      wrapper.className = "parameter-field"; input.type = "number"; input.step = "1";
      input.min = String(parameter.minimum); input.max = String(parameter.maximum);
      input.required = true; input.id = "parameter-" + parameter.name; input.value = String(parameter.default);
      label.textContent = parameter.display_name; label.htmlFor = input.id;
      help.textContent = parameter.description + " (" + parameter.minimum + "–" + parameter.maximum +
        (parameter.units ? " " + parameter.units : "") + ")";
      input.title = parameter.description;
      wrapper.appendChild(label); wrapper.appendChild(input); wrapper.appendChild(help); container.appendChild(wrapper);
      parameterInputs[parameter.name] = input;
      input.addEventListener("input", function () { updateSettingsSummary(); renderOperatorFromLastState(); });
    });
    $("session-profile-select").value = "";
    updateSettingsSummary();
    loadProfiles();
  }
  function renderPresets() {
    var select = $("preset-select"), protocol = selectedProtocol(); clear(select);
    if (!protocol) {
      select.appendChild(new Option("No available presets", "")); select.disabled = true;
      renderRuntimeFields(); renderSessionSettings(); return;
    }
    protocol.presets.forEach(function (preset) {
      var option = new Option(preset.display_name + (preset.available ? "" : " · unavailable"), preset.preset_id);
      option.disabled = preset.available !== true;
      if (preset.unavailable_reason) option.title = preset.unavailable_reason;
      select.appendChild(option);
    });
    var firstAvailable = protocol.presets.find(function (preset) { return preset.available === true; });
    var remembered = null;
    try { remembered = localStorage.getItem("rig-monitor-preset:" + protocol.protocol_id); } catch (_error) { remembered = null; }
    if (remembered && protocol.presets.some(function (preset) { return preset.preset_id === remembered && preset.available === true; })) select.value = remembered;
    else if (firstAvailable) select.value = firstAvailable.preset_id;
    renderRuntimeFields(); renderSessionSettings(); rememberSelection();
  }
  function renderRuntimeFields() {
    var container = $("runtime-fields"), protocol = selectedProtocol(); clear(container);
    runtimeFieldInputs = {};
    (protocol ? protocol.runtime_fields : []).forEach(function (field) {
      if (field.type !== "subject_id") return;
      var wrapper = document.createElement("div"), label = document.createElement("label"), input = document.createElement("input");
      wrapper.className = "field"; input.type = "text"; input.name = field.name; input.maxLength = 64;
      input.pattern = "[A-Za-z0-9][A-Za-z0-9_\\-]{0,63}"; input.required = field.required === true;
      input.autocomplete = "off"; label.textContent = field.display_name; label.htmlFor = "runtime-" + field.name;
      input.id = "runtime-" + field.name;
      wrapper.appendChild(label); wrapper.appendChild(input); container.appendChild(wrapper); runtimeFieldInputs[field.name] = input;
      input.addEventListener("input", renderOperatorFromLastState);
    });
  }
  function prepareHint(protocol, preset) {
    if (!protocol || protocol.available !== true || !preset || preset.available !== true) {
      return "Choose a protocol and preset that are available on this rig.";
    }
    var missing = protocol.runtime_fields.find(function (field) {
      var input = runtimeFieldInputs[field.name];
      return !input || ((field.required || input.value !== "") && !input.checkValidity());
    });
    if (missing) {
      var input = runtimeFieldInputs[missing.name];
      return input && input.value !== "" ? missing.display_name + " can only contain letters, digits, - and _." :
        "Enter " + missing.display_name + " to prepare a session.";
    }
    return settingsValid() ? "" : "Correct the session settings to prepare a session.";
  }
  function presetNotes(supervisor) {
    var protocol = protocolChoices.find(function (item) { return item.protocol_id === supervisor.protocol_id; });
    var preset = protocol && protocol.presets.find(function (item) { return item.preset_id === supervisor.preset_id; });
    return preset && preset.description || "";
  }
  // The experiment withdraws bait while a drop is given and offers it again after; the button waits in place.
  var baitOffered = {}, BAIT_PAUSE_MS = 15000;
  function baitInReach(name, supervisor) {
    if ((supervisor.capabilities || {})[name] === true) baitOffered[name] = { session: supervisor.session_id, at: Date.now() };
    var offer = baitOffered[name];
    return !!offer && offer.session === supervisor.session_id && isActive(supervisor.state) && Date.now() - offer.at < BAIT_PAUSE_MS;
  }
  var lastOperatorState = null, setupMadeRoom = null;
  function renderOperatorFromLastState() { if (lastOperatorState) renderOperator(lastOperatorState); }
  function renderOperator(data) {
    lastOperatorState = data;
    var supervisor = data.supervisor || {}, shown = shownSession(data);
    var rig = shown.telemetryIsOlder ? {} : data.rig || {};
    var managed = shown.managed, session = shown.observed, source = shown.source;
    var observedActive = isActive(session.state) && session.id;
    var state = managed ? supervisor.state : (observedActive ? session.state + " · UNMANAGED" :
      (!supervisor.available ? "UNKNOWN · SUPERVISOR OFFLINE" : (session.state || "IDLE")));
    var sessionId = managed ? supervisor.session_id : session.id;
    var protocol = managed ? (supervisor.protocol_display_name || supervisor.protocol_id || supervisor.protocol) : session.protocol;
    if (managed && supervisor.preset_display_name) protocol += " · " + supervisor.preset_display_name;
    var eta = source.eta_s, elapsed = source.elapsed_s;
    var capabilities = supervisor.capabilities || {};
    signedInOperator = data.control_enabled === true && data.operator ? data.operator : null;
    var canControl = supervisor.available === true && !!signedInOperator;
    var taskControlAvailable = supervisor.control_connected === true;
    var terminal = ["IDLE", "COMPLETE", "ERROR", "ABORTED"].indexOf(supervisor.state) >= 0;
    var unmanaged = data.unmanaged_session || null;
    var unmanagedActive = !!unmanaged && unmanaged.blocks_launch === true;
    var rigFree = supervisor.available === true && terminal && !unmanagedActive && supervisor.process_running !== true;
    var protocolChoice = selectedProtocol(), presetChoice = selectedPreset();
    var hint = canControl && rigFree ? prepareHint(protocolChoice, presetChoice) : "";
    var prepareAllowed = canControl && rigFree && !hint;
    $("operator-state").textContent = state || "IDLE";
    var stateNode = $("operator-state"), stateText = String(state || "IDLE").toUpperCase();
    stateNode.className = "state-pill" + (stateText.indexOf("ERROR") >= 0 || stateText.indexOf("ABORTED") >= 0 ? " state-error" :
      stateText.indexOf("RUNNING") >= 0 ? " state-running" : stateText.indexOf("READY") >= 0 ? " state-ready" : "");
    $("operator-session-id").textContent = text(sessionId); $("operator-session-id").title = text(sessionId);
    $("operator-protocol").textContent = protocol || (sessionId ? "Protocol not reported" : "No session"); $("operator-protocol").title = text(protocol);
    renderRow("operator-subject", text(source.subject_id)); renderRow("session-operator", text(managed ? supervisor.operator : null));
    setHidden("session-facts", !sessionId);
    renderRow("operator-elapsed", finiteNumber(elapsed) ? formatEta(elapsed) : "—");
    renderRow("operator-eta", finiteNumber(eta) && isActive(source.state) ? formatEta(eta) : "—");
    setHidden("session-times", !finiteNumber(elapsed));
    $("supervisor-connection").className = "status " + (supervisor.available ? "live" : "stale");
    $("supervisor-connection").lastElementChild.textContent = !supervisor.available ? "SUPERVISOR OFFLINE" :
      (supervisor.process_running && !taskControlAvailable && supervisor.state !== "PREPARING" ?
        "SUPERVISOR ONLINE · TASK CONTROL DEGRADED" : "SUPERVISOR ONLINE");
    setHidden("sign-in-form", !!signedInOperator); setHidden("signed-in", !signedInOperator);
    $("signed-in-name").textContent = text(signedInOperator);
    ["operator-name", "control-token", "sign-in-button"].forEach(function (id) { $(id).disabled = data.control_enabled !== true; });
    $("protocol-select").disabled = !rigFree || protocolChoices.length === 0;
    $("preset-select").disabled = !rigFree || !protocolChoice || !protocolChoice.presets.length;
    $("prepare-button").disabled = !prepareAllowed;
    $("prepare-hint").textContent = hint; setHidden("prepare-hint", !hint);
    ["start", "stop", "abort", "bait_left", "bait_right"].forEach(function (name) {
      var button = $(name.replace("_", "-") + "-button");
      // The supervisor itself can cancel a launch that does not take commands yet.
      var reachable = taskControlAvailable || (name === "abort" && supervisor.state === "PREPARING");
      button.disabled = !canControl || !reachable || capabilities[name] !== true;
      if (name.indexOf("bait_") === 0) button.hidden = !baitInReach(name, supervisor);
    });
    var activeSession = isActive(supervisor.state), rigBusy = activeSession || unmanagedActive;
    // Setup makes room for a running session and comes back after it; in between it stays as people leave it.
    if (rigBusy !== setupMadeRoom) {
      setupMadeRoom = rigBusy; $("launch-options").open = !rigBusy;
      $("setup-title").textContent = rigBusy ? "Settings for the next session" : "New session";
    }
    renderEarlierSessions(supervisor.session_history || [], rigBusy);
    $("preset-description").textContent = presetChoice && presetChoice.description || "";
    setHidden("preset-description", !(presetChoice && presetChoice.description));
    $("session-settings").classList.toggle("active-session-settings", activeSession);
    setHidden("manual-bait-area", $("bait-left-button").hidden && $("bait-right-button").hidden);
    ["bait_left", "bait_right"].forEach(function (name) {
      var button = $(name.replace("_", "-") + "-button");
      var busy = Date.now() < (baitBusyUntil[name] || 0) || baitBusyUntil[name] === Infinity;
      button.disabled = !canControl || !taskControlAvailable || capabilities[name] !== true || busy;
    });
    $("settings-future-note").textContent = activeSession ?
      "A session is active. Changes here affect future sessions only; its resolved plan is fixed." :
      "These values apply to a future session only. A prepared session keeps its resolved settings.";
    updateSettingsSummary();
    var help = "";
    if (data.control_enabled !== true) help = "Browser controls are disabled until the server is configured with RIG_MONITOR_CONTROL_TOKEN.";
    else if (!signedInOperator) help = "Sign in with your name and the rig password to control the rig. Anyone can watch without signing in.";
    else if (!supervisor.available) help = "Supervisor unavailable. Task state is unknown unless telemetry is still arriving; no launch is attempted.";
    else if (supervisor.state === "PREPARING" && supervisor.process_running) help = supervisor.launch_error ||
      "Preparing the display, cameras and pictures. Start becomes available when the experiment is ready.";
    else if (supervisor.process_running && !taskControlAvailable) help = "Experiment process is alive but its control endpoint is unavailable. The task is left running.";
    else if (supervisor.recovery_state === "STALE") help = "Saved process identity is stale; no controls were sent to that PID.";
    else if (supervisor.launch_error) help = supervisor.launch_error + (supervisor.engine_error_summary ? ": " + supervisor.engine_error_summary : "");
    else if (supervisor.recovery_diagnostic) help = supervisor.recovery_diagnostic;
    else if (supervisor.engine_error_summary) help = supervisor.engine_error_summary;
    else if (unmanagedActive) help = "A session started outside this monitor is running. New launches are blocked until it ends.";
    else if (unmanaged) help = "A session started outside this monitor was last heard from " + formatDuration(unmanaged.last_packet_age_sec) + " ago and never reported ending.";
    else if (supervisor.process_running === true && terminal) help = "The previous experiment process has not exited. New launches are blocked.";
    else if (supervisor.state === "READY" && capabilities.start === true) help = ("Ready. Press Start to begin. " + presetNotes(supervisor)).trim();
    $("control-help").textContent = help; setHidden("control-help", !help);
    $("control-help").className = "control-help" + (signedInOperator && (!supervisor.available || supervisor.launch_error || supervisor.engine_error_summary) ? " problem" : "");

    var hardwareValues = rig.hardware || {};
    renderHardwareStatus($("hardware-status"), hardwareValues, false);
    renderHardwareStatus($("hardware-strip"), hardwareValues, true);
    renderIntegrityStatus($("integrity-status"), rig.integrity || {}, false);
    renderIntegrityStatus($("integrity-strip"), rig.integrity || {}, true);
    setHidden("rig-health-empty", !!$("hardware-strip").firstChild || !!$("integrity-strip").firstChild);
    $("hardware-raw").textContent = Object.keys(hardwareValues).length ? JSON.stringify(hardwareValues, null, 2) : "No hardware status received";
    $("integrity-raw").textContent = Object.keys(rig.integrity || {}).length ? JSON.stringify(rig.integrity, null, 2) : "No integrity status received";
    var protocolNode = $("protocol-status"); clear(protocolNode);
    var protocolState = rig.protocol || {}, protocolKeys = Object.keys(protocolState);
    var summaryKeys = protocolKeys.filter(function (key) {
      return ["state", "phase", "trial", "total_trials", "block", "total_blocks", "image",
        "stimulus_role", "stimulus_kind", "sequence_index"].indexOf(key) >= 0;
    });
    if (!summaryKeys.length) { var emptyProtocol = document.createElement("span"); emptyProtocol.className = "empty"; emptyProtocol.textContent = protocolKeys.length ? "No summary fields · see raw details" : "No protocol state received"; protocolNode.appendChild(emptyProtocol); }
    summaryKeys.forEach(function (key) { addStatus(protocolNode, key.replace(/_/g, " "), protocolState[key]); });
    $("protocol-raw").textContent = protocolKeys.length ? JSON.stringify(protocolState, null, 2) : "No protocol state received";
    var eventsNode = $("recent-events"); clear(eventsNode);
    var events = (supervisor.recent_events || []).concat(shown.telemetryIsOlder ? [] : data.recent_events || []).slice(0, 12);
    $("events-raw").textContent = events.length ? JSON.stringify(events, null, 2) : "No events received";
    if (!events.length) { var emptyEvents = document.createElement("span"); emptyEvents.className = "empty"; emptyEvents.textContent = "No events received"; eventsNode.appendChild(emptyEvents); }
    events.forEach(function (item) {
      var row = document.createElement("div"), label = document.createElement("strong"), detail = document.createElement("span");
      label.textContent = item.event || item.type || "event";
      var description = item.channel || item.session_id || (item.trial !== undefined ? "trial " + item.trial : "");
      detail.textContent = description; row.appendChild(label); row.appendChild(detail); eventsNode.appendChild(row);
    });
  }
  function renderEarlierSessions(sessions, rigBusy) {
    var body = $("earlier-sessions"); clear(body);
    setHidden("earlier-sessions-card", rigBusy || !sessions.length);
    sessions.slice(0, 8).forEach(function (item) {
      var row = document.createElement("tr"), started = new Date(item.started_at_utc || NaN);
      addCell(row, isNaN(started) ? "—" : started.toLocaleString([], { dateStyle: "medium", timeStyle: "short" }));
      addCell(row, item.subject_id);
      addCell(row, [item.protocol_display_name || item.protocol_id, item.preset_display_name].filter(Boolean).join(" · "));
      addCell(row, item.operator);
      addCell(row, { COMPLETE: "Finished", ABORTED: "Aborted", ERROR: "Failed" }[item.state] || item.state, item.state === "ERROR" ? "failed" : "");
      var reason = document.createElement("td"); reason.className = "wide"; reason.textContent = item.launch_error || item.engine_error_summary || ""; row.appendChild(reason);
      body.appendChild(row);
    });
  }
  var protocolsLoading = false;
  function loadProtocols() {
    if (protocolsLoading) return;
    protocolsLoading = true;
    fetch("/api/protocols", { cache: "no-store" }).then(function (response) {
      if (!response.ok) throw new Error("protocol registry unavailable");
      return response.json();
    }).then(function (items) {
      protocolChoices = items;
      var select = $("protocol-select"); clear(select);
      protocolChoices.forEach(function (item) {
        var option = new Option(item.display_name + (item.available ? "" : " · unavailable"), item.protocol_id);
        option.disabled = item.available !== true;
        if (item.unavailable_reason) option.title = item.unavailable_reason;
        select.appendChild(option);
      });
      var firstAvailable = protocolChoices.find(function (item) { return item.available === true; });
      var remembered = null;
      try { remembered = localStorage.getItem("rig-monitor-protocol"); } catch (_error) { remembered = null; }
      if (remembered && protocolChoices.some(function (item) { return item.protocol_id === remembered && item.available === true; })) select.value = remembered;
      else if (firstAvailable) select.value = firstAvailable.protocol_id;
      select.disabled = !firstAvailable;
      renderPresets(); renderOperatorFromLastState();
    }).catch(function () { $("protocol-select").innerHTML = "<option value=''>Supervisor unavailable</option>"; })
      .then(function () { protocolsLoading = false; });
  }
  function confirmCommand(command) {
    var supervisor = lastOperatorState && lastOperatorState.supervisor || {};
    var unmanaged = lastOperatorState && lastOperatorState.unmanaged_session;
    if (command === "prepare" && unmanaged && !unmanaged.blocks_launch) {
      return window.confirm("Session " + unmanaged.session_id + " was started outside this monitor. It was last heard from " +
        formatDuration(unmanaged.last_packet_age_sec) + " ago and never reported ending.\n\n" +
        "Check the rig first: if it is still running, both sessions would use the same hardware. Prepare a new session anyway?");
    }
    if (command !== "stop" && command !== "abort") return true;
    var details = [supervisor.protocol_display_name || supervisor.protocol_id,
      supervisor.subject_id ? "subject " + supervisor.subject_id : null,
      supervisor.operator ? "started by " + supervisor.operator : null].filter(Boolean).join(", ");
    var question = supervisor.state === "PREPARING" || supervisor.state === "READY" ? "Cancel this session before it starts?" :
      command === "stop" ? "Stop this session? It finishes cleanly and cannot be resumed." :
        "Abort this session now? It ends immediately, is marked as aborted and cannot be resumed.";
    return window.confirm(question + (details ? "\n\n" + details : ""));
  }
  function signIn(event) {
    event.preventDefault();
    var password = $("control-token").value;
    $("control-message").textContent = "Signing in…";
    fetch("/api/sign-in", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ operator: $("operator-name").value, token: password }) })
      .then(function (response) { return response.json().then(function (value) {
        if (!response.ok) throw new Error(value.error || "sign-in failed");
        $("control-token").value = ""; $("control-message").textContent = "";
        poll();
      }); })
      .catch(function (error) { $("control-message").textContent = error.message; });
  }
  function signOut() {
    fetch("/api/sign-in", { method: "DELETE" }).then(function () { $("operator-name").value = ""; poll(); })
      .catch(function (error) { $("control-message").textContent = error.message; });
  }
  function sendControl(command) {
    if (!confirmCommand(command)) return;
    var requestId = pendingControlIds[command];
    if (!requestId) {
      requestId = window.crypto && window.crypto.randomUUID ? window.crypto.randomUUID() : Date.now().toString(36) + "-" + Math.random().toString(36).slice(2);
      pendingControlIds[command] = requestId;
    }
    var body = { command: command, request_id: requestId }, receivedResponse = false;
    if (command === "prepare") {
      body.protocol_id = $("protocol-select").value;
      body.preset_id = $("preset-select").value;
      body.fields = {};
      Object.keys(runtimeFieldInputs).forEach(function (name) {
        if (runtimeFieldInputs[name].value !== "") body.fields[name] = runtimeFieldInputs[name].value;
      });
      body.parameters = readParameterValues();
      if (selectedProfile && selectedProfile.valid === true) {
        body.profile_ref = { profile_id: selectedProfile.profile_id, version: selectedProfile.version };
      }
      var unmanaged = lastOperatorState && lastOperatorState.unmanaged_session;
      if (unmanaged) body.ignore_silent_session = unmanaged.session_id;
    }
    var isBait = command === "bait_left" || command === "bait_right";
    if (isBait) {
      baitBusyUntil[command] = Infinity;
      $(command.replace("_", "-") + "-button").disabled = true;
    }
    $("control-message").textContent = isBait ? "Manual bait request submitted to supervisor…" :
      "Sending " + command.replace(/_/g, " ") + "…";
    var responseStatus = null;
    fetch("/api/control", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })
      .then(function (response) { responseStatus = response.status; return response.json().then(function (value) { receivedResponse = true; if (!response.ok) throw new Error(value.error || "command rejected"); return value; }); })
      .then(function (value) {
        delete pendingControlIds[command];
        if (isBait) {
          baitBusyUntil[command] = Date.now() + 1500;
          $("control-message").textContent = "Engine accepted the manual bait request. Delivery completion is not reported to this monitor.";
        } else $("control-message").textContent = "";
        poll();
      })
      .catch(function (error) {
        if (receivedResponse) delete pendingControlIds[command];
        var baitUncertain = isBait && (!receivedResponse || responseStatus >= 500);
        if (isBait) baitBusyUntil[command] = baitUncertain ? Infinity : 0;
        $("control-message").textContent = baitUncertain ?
          "Manual bait response is uncertain. No retry was sent; inspect the engine before another request." :
          (isBait ? "Manual bait request rejected: " : "") + error.message;
      });
  }
  function mutateProfile(action) {
    var protocol = $("protocol-select").value, preset = $("preset-select").value;
    var body = { action: action, protocol_id: protocol, preset_id: preset };
    if (action === "save") {
      body.name = $("profile-name").value.trim(); body.parameters = readParameterValues();
    } else if (action === "update") {
      if (!selectedProfile) return;
      body.profile_id = selectedProfile.profile_id; body.version = selectedProfile.version;
      body.name = $("profile-name").value.trim(); body.parameters = readParameterValues();
    } else {
      if (!selectedProfile || !window.confirm("Delete saved profile ‘" + selectedProfile.name + "’?")) return;
      body.profile_id = selectedProfile.profile_id;
      body.version = selectedProfile.version === undefined ? null : selectedProfile.version;
    }
    $("profile-message").textContent = action === "delete" ? "Deleting profile…" : "Saving profile…";
    fetch("/api/profiles", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })
      .then(function (response) { return response.json().then(function (value) {
        if (!response.ok) throw new Error(value.error || "profile operation failed");
        return value;
      }); })
      .then(function (value) {
        if (action === "delete") {
          selectedProfile = null;
          try { localStorage.removeItem(settingKey(protocol, preset)); } catch (_error) { /* optional */ }
          $("profile-message").textContent = "Profile deleted.";
          loadProfiles("");
        } else {
          var saved = value;
          $("profile-message").textContent = action === "save" ? "Profile saved." : "Profile updated.";
          loadProfiles(saved.profile_id);
        }
      })
      .catch(function (error) { $("profile-message").textContent = error.message; });
  }
  $("sign-in-form").addEventListener("submit", signIn);
  $("sign-out-button").addEventListener("click", signOut);
  $("protocol-select").addEventListener("change", function () { rememberSelection(); renderPresets(); renderOperatorFromLastState(); });
  $("preset-select").addEventListener("change", function () { renderSessionSettings(); rememberSelection(); renderOperatorFromLastState(); });
  $("session-profile-select").addEventListener("change", function (event) { setProfileSelection(event.target.value); });
  $("profile-name").addEventListener("input", updateSettingsSummary);
  $("profile-save-button").addEventListener("click", function () { mutateProfile("save"); });
  $("profile-update-button").addEventListener("click", function () { mutateProfile("update"); });
  $("profile-delete-button").addEventListener("click", function () { mutateProfile("delete"); });
  $("settings-defaults-button").addEventListener("click", function () { setProfileSelection(""); });
  [["prepare-button", "prepare"], ["start-button", "start"], ["stop-button", "stop"], ["abort-button", "abort"], ["bait-left-button", "bait_left"], ["bait-right-button", "bait_right"]].forEach(function (item) {
    $(item[0]).addEventListener("click", function () { sendControl(item[1]); });
  });
  loadProtocols();
  var pollInFlight = false;
  function poll() {
    if (pollInFlight) return;
    pollInFlight = true;
    fetch("/api/state", { cache: "no-store" })
      .then(function (response) { return response.json(); })
      .then(function (data) {
        render(data); renderOperator(data);
        if (!protocolChoices.length && data.supervisor && data.supervisor.available) loadProtocols();
      })
      .catch(function () {
        $("connection").className = "status stale";
        $("connection").lastElementChild.textContent = "STALE";
      })
      .then(function () { pollInFlight = false; });
  }
  poll(); window.setInterval(poll, 300);
}());
