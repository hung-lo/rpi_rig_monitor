"""Flask dashboard application."""

import datetime
import hmac
import hashlib
import json
import logging
import os
import re
import stat
from pathlib import Path

from flask import Flask, jsonify, render_template, request, send_file, session as sign_in

from .registry import PROTOCOL_ID_RE
from .state import MonitorState
from .supervisor import SupervisorError

_SESSION_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$")
_IMAGE_NAME_RE = re.compile(r"^natimg_center_\d{4}\.png$")
_MAX_SESSION_INDEX_BYTES = 4_000_000
_MAX_NATURAL_IMAGE_BYTES = 1_000_000
_OPERATOR_NAME_RE = re.compile(r"^[^\x00-\x1f\x7f]{1,64}$")
SIGN_IN_HOURS = 12
# A session started outside the monitor blocks launches while it was heard from this recently.
# After that it may have crashed without saying so, and the operator has to decide.
UNMANAGED_BLOCK_SEC = 60.0
_ACTIVE_STATES = ("PREPARING", "READY", "RUNNING", "FINISHING")
LOGGER = logging.getLogger(__name__)


def create_app(state: MonitorState, receiver=None, image_dir=None, supervisor=None,
               control_token=None, session_root=None, natural_image_dir=None,
               simulation_session_root=None) -> Flask:
    app = Flask(__name__, template_folder="../templates", static_folder="../static")
    control_token = control_token or os.environ.get("RIG_MONITOR_CONTROL_TOKEN")
    if control_token:
        # Derived from the token, so that a restart keeps people signed in and a new token does not.
        app.secret_key = hmac.new(control_token.encode("utf-8"), b"rig-monitor sign-in",
                                  hashlib.sha256).digest()
    app.config.update(
        SESSION_COOKIE_NAME="rig_monitor", SESSION_COOKIE_HTTPONLY=True,
        SESSION_COOKIE_SAMESITE="Strict", SESSION_REFRESH_EACH_REQUEST=False,
        PERMANENT_SESSION_LIFETIME=datetime.timedelta(hours=SIGN_IN_HOURS),
    )

    def token_matches(supplied):
        return hmac.compare_digest(supplied.encode("utf-8"), control_token.encode("utf-8"))

    def authorize(disabled_message):
        """Return (operator, None) for a permitted change, else (None, error response).

        The operator is the signed-in name, or None for a script that sends the token itself.
        """
        if not control_token:
            return None, (jsonify({"error": disabled_message}), 503)
        supplied = request.headers.get("Authorization")
        if supplied is not None:
            if supplied.startswith("Bearer ") and token_matches(supplied[7:]):
                return None, None
        elif sign_in.get("operator"):
            # A cookie is sent by the browser on its own, so accept it only from this page.
            origin = request.headers.get("Origin")
            if origin is None or origin == request.host_url.rstrip("/"):
                return sign_in["operator"], None
        return None, (jsonify({"error": "sign in to control the rig"}), 401)

    @app.after_request
    def protect_page(response):
        response.headers["X-Frame-Options"] = "DENY"
        response.headers["X-Content-Type-Options"] = "nosniff"
        return response

    @app.route("/api/sign-in", methods=["POST", "DELETE"])
    def api_sign_in():
        if request.method == "DELETE":
            if control_token:
                sign_in.clear()
            return jsonify({"operator": None})
        if not control_token:
            return jsonify({"error": "control is disabled; configure RIG_MONITOR_CONTROL_TOKEN"}), 503
        body = request.get_json(silent=True)
        name = body.get("operator") if isinstance(body, dict) else None
        token = body.get("token") if isinstance(body, dict) else None
        if not isinstance(name, str) or not _OPERATOR_NAME_RE.fullmatch(name.strip()):
            return jsonify({"error": "enter your name"}), 400
        if not isinstance(token, str) or not token_matches(token.strip()):
            LOGGER.warning("sign-in refused for %s", name.strip())
            return jsonify({"error": "wrong rig password"}), 401
        sign_in.clear()
        sign_in["operator"] = name.strip()
        sign_in.permanent = True
        LOGGER.info("%s signed in", name.strip())
        return jsonify({"operator": name.strip()})

    @app.route("/")
    def dashboard():
        return render_template("dashboard.html")

    @app.route("/api/state")
    def api_state():
        result = state.snapshot()
        result["control_enabled"] = bool(control_token)
        result["operator"] = sign_in.get("operator") if control_token else None
        supervised = {}
        if supervisor is not None:
            try:
                supervised = supervisor.request({"command": "status"}).get("status", {})
                result["supervisor"] = _public_status(supervised)
            except SupervisorError as exc:
                result["supervisor"] = {"available": False, "state": "UNKNOWN", "error": str(exc),
                                         "capabilities": {}, "control_connected": False,
                                         "recovery_state": "SUPERVISOR_UNAVAILABLE"}
        else:
            result["supervisor"] = {"available": False, "state": "UNKNOWN", "capabilities": {},
                                     "control_connected": False, "recovery_state": "SUPERVISOR_UNAVAILABLE"}
        result["unmanaged_session"] = _unmanaged_session(result, supervised)
        return jsonify(result)

    @app.route("/api/protocols")
    def api_protocols():
        try:
            if supervisor is None:
                return jsonify({"error": "supervisor unavailable"}), 503
            response = supervisor.request({"command": "protocols"})
            return jsonify(response.get("protocols", []))
        except SupervisorError as exc:
            return jsonify({"error": str(exc)}), 503

    @app.route("/api/profiles", methods=["GET", "POST"])
    def api_profiles():
        if supervisor is None:
            return jsonify({"error": "supervisor unavailable"}), 503
        if request.method == "GET":
            protocol_id = request.args.get("protocol_id", "")
            preset_id = request.args.get("preset_id", "")
            if not PROTOCOL_ID_RE.fullmatch(protocol_id) or not PROTOCOL_ID_RE.fullmatch(preset_id):
                return jsonify({"error": "valid protocol_id and preset_id are required"}), 400
            try:
                response = supervisor.request({"command": "profiles", "action": "list",
                                               "protocol_id": protocol_id, "preset_id": preset_id})
            except SupervisorError as exc:
                return jsonify({"error": str(exc)}), 503
            if response.get("ok") is not True:
                return jsonify({"error": response.get("error", "profile request failed")}), 400
            return jsonify(response.get("profiles", []))

        _operator, refusal = authorize("profile changes are disabled; configure RIG_MONITOR_CONTROL_TOKEN")
        if refusal is not None:
            return refusal
        body = request.get_json(silent=True)
        if not isinstance(body, dict):
            return jsonify({"error": "invalid profile request"}), 400
        action = body.get("action")
        common = {"action", "protocol_id", "preset_id"}
        expected = common | ({"name", "parameters"} if action == "save" else
                             {"profile_id", "version", "name", "parameters"} if action == "update" else
                             {"profile_id", "version"} if action == "delete" else set())
        if (action not in {"save", "update", "delete"} or set(body) != expected
                or not isinstance(body.get("protocol_id"), str)
                or not PROTOCOL_ID_RE.fullmatch(body["protocol_id"])
                or not isinstance(body.get("preset_id"), str)
                or not PROTOCOL_ID_RE.fullmatch(body["preset_id"])):
            return jsonify({"error": "invalid profile request"}), 400
        if action in {"save", "update"} and not isinstance(body.get("parameters"), dict):
            return jsonify({"error": "parameters must be an object"}), 400
        if action == "update" and type(body.get("version")) is not int:
            return jsonify({"error": "profile version is required"}), 400
        if action == "delete" and body.get("version") is not None and type(body.get("version")) is not int:
            return jsonify({"error": "profile version is invalid"}), 400
        payload = dict(body)
        payload["command"] = "profiles"
        try:
            response = supervisor.request(payload)
        except SupervisorError as exc:
            return jsonify({"error": str(exc)}), 503
        if response.get("ok") is not True:
            return jsonify({"error": response.get("error", "profile operation failed")}), 409
        return jsonify(response.get("result", {}))

    @app.route("/api/control", methods=["POST"])
    def api_control():
        operator, refusal = authorize("control is disabled; configure RIG_MONITOR_CONTROL_TOKEN")
        if refusal is not None:
            return refusal
        body = request.get_json(silent=True)
        if not isinstance(body, dict) or body.get("command") not in (
                "prepare", "start", "stop", "abort", "bait_left", "bait_right"):
            return jsonify({"error": "invalid control request"}), 400
        command = body["command"]
        request_id = body.get("request_id")
        if not isinstance(request_id, str) or not request_id or len(request_id) > 64:
            return jsonify({"error": "invalid control request"}), 400
        if command == "prepare":
            protocol_id, preset_id, fields = (body.get("protocol_id"), body.get("preset_id"),
                                                body.get("fields"))
            allowed = {"command", "request_id", "protocol_id", "preset_id", "fields",
                       "parameters", "profile_ref", "ignore_silent_session"}
            if (set(body) - allowed or
                    not isinstance(protocol_id, str) or not PROTOCOL_ID_RE.fullmatch(protocol_id) or
                    not isinstance(preset_id, str) or not PROTOCOL_ID_RE.fullmatch(preset_id) or
                    not isinstance(fields, dict) or
                    ("parameters" in body and not isinstance(body["parameters"], dict)) or
                    ("profile_ref" in body and (not isinstance(body["profile_ref"], dict)
                     or set(body["profile_ref"]) != {"profile_id", "version"}
                     or not isinstance(body["profile_ref"].get("profile_id"), str)
                     or type(body["profile_ref"].get("version")) is not int))):
                return jsonify({"error": "invalid control request"}), 400
        elif set(body) != {"command", "request_id"}:
            return jsonify({"error": "invalid control request"}), 400
        if supervisor is None:
            return jsonify({"error": "supervisor unavailable"}), 503
        if command == "prepare":
            observed = state.snapshot()
            if _unmanaged_session(observed, {}) is not None:
                try:
                    supervised = supervisor.request({"command": "status"}).get("status", {})
                except SupervisorError as exc:
                    return jsonify({"error": str(exc)}), 503
                unmanaged = _unmanaged_session(observed, supervised)
                if unmanaged and unmanaged["blocks_launch"]:
                    return jsonify({"error": "a session started outside the monitor is running"}), 409
                if unmanaged and body.get("ignore_silent_session") != unmanaged["session_id"]:
                    return jsonify({"error": f"session {unmanaged['session_id']} was started outside the "
                                             "monitor and never reported ending; confirm that it has "
                                             "stopped before preparing a new one"}), 409
        payload = {"command": "control", "action": command, "request_id": request_id}
        if command == "prepare":
            payload.update({"protocol_id": protocol_id, "preset_id": preset_id, "fields": fields})
            if "parameters" in body:
                payload["parameters"] = body["parameters"]
            if "profile_ref" in body:
                payload["profile_ref"] = body["profile_ref"]
            if operator is not None:
                payload["operator"] = operator
        try:
            response = supervisor.request(payload)
        except SupervisorError as exc:
            return jsonify({"error": str(exc)}), 503
        accepted = response.get("ok") is True
        LOGGER.info("%s requested by %s: %s", command, operator or "a script",
                    "accepted" if accepted else response.get("error", "command rejected"))
        if not accepted:
            return jsonify({"error": response.get("error", "command rejected")}), 409
        return jsonify(response.get("result", {}))

    @app.route("/health")
    def health():
        udp_status = "ok" if receiver is None else receiver.health_status()
        supervisor_status = "ok"
        if supervisor is not None:
            try:
                supervisor.request({"command": "status"})
            except SupervisorError:
                supervisor_status = "unavailable"
        status = "ok" if udp_status == "ok" and supervisor_status == "ok" else "unhealthy"
        response = jsonify({"status": status, "udp_receiver": udp_status,
                            "supervisor": supervisor_status})
        return response, (200 if status == "ok" else 503)

    @app.route("/stimulus-image/<filename>")
    def stimulus_image(filename):
        # The suite's water sessions use its own picture folder.
        for directory in (image_dir, natural_image_dir):
            if not directory or not os.path.isdir(directory):
                continue
            try:
                root = Path(directory).resolve(strict=True)
                path = (root / filename).resolve(strict=True)
                path.relative_to(root)
                if path.is_file():
                    return send_file(path)
            except (OSError, ValueError):
                continue
        return "", 404

    @app.route("/api/stimulus-image/<session_id>/<filename>")
    def selected_stimulus_image(session_id, filename):
        if (not _SESSION_ID_RE.fullmatch(session_id) or session_id in {".", ".."}
                or not _IMAGE_NAME_RE.fullmatch(filename)
                or int(filename[14:18]) >= 2800 or not natural_image_dir
                or not (session_root or simulation_session_root)):
            return "", 404
        try:
            assets = Path(natural_image_dir).resolve(strict=True)
            roots = []
            for configured_root in (session_root, simulation_session_root):
                if configured_root:
                    try:
                        root = Path(configured_root).resolve(strict=True)
                        if stat.S_ISDIR(root.stat().st_mode) and root not in roots:
                            roots.append(root)
                    except FileNotFoundError:
                        continue
                    except OSError:
                        return "", 404
            matches = []
            for root in roots:
                candidate = root / session_id
                try:
                    candidate.lstat()
                except FileNotFoundError:
                    continue
                except OSError:
                    return "", 404
                matches.append((root, candidate))
            if len(matches) != 1:
                return "", 404
            sessions, session = matches[0]
            session = session.resolve(strict=True)
            session.relative_to(sessions)
            table_path = (session / "selected_image_table.json").resolve(strict=True)
            table_path.relative_to(session)
            plan_path = (session / "plan.json").resolve(strict=True)
            plan_path.relative_to(session)
            manifest_path = (session / "asset_manifest.json").resolve(strict=True)
            manifest_path.relative_to(session)
            if any(not path.is_file() or path.stat().st_size > _MAX_SESSION_INDEX_BYTES
                   for path in (table_path, plan_path, manifest_path)):
                return "", 404
            table = json.loads(table_path.read_text(encoding="utf-8"))
            plan = json.loads(plan_path.read_text(encoding="utf-8"))
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
            if not all(isinstance(value, dict) for value in (table, plan, manifest)):
                return "", 404
            rows = table.get("images") if isinstance(table, dict) else None
            row = next((item for item in rows if isinstance(item, dict)
                        and item.get("image") == filename), None) if isinstance(rows, list) else None
            expected_hash = row.get("sha256") if row else None
            if not isinstance(expected_hash, str) or not re.fullmatch(r"[0-9a-f]{64}", expected_hash):
                return "", 404
            metadata = plan.get("metadata")
            selected = metadata.get("selected_images") if isinstance(metadata, dict) else None
            entries = manifest.get("entries") if isinstance(manifest, dict) else None
            if (not isinstance(selected, list) or filename not in selected or
                    not isinstance(entries, list) or not any(
                        isinstance(item, dict) and item.get("relative_path") == filename
                        and item.get("sha256") == expected_hash for item in entries
                    )):
                return "", 404
            image_path = (assets / filename).resolve(strict=True)
            image_path.relative_to(assets)
            if not image_path.is_file() or image_path.stat().st_size > _MAX_NATURAL_IMAGE_BYTES:
                return "", 404
            image_bytes = image_path.read_bytes()
            if (len(image_bytes) > _MAX_NATURAL_IMAGE_BYTES
                    or hashlib.sha256(image_bytes).hexdigest() != expected_hash):
                return "", 404
        except (OSError, ValueError, TypeError, json.JSONDecodeError):
            return "", 404
        response = send_file(
            image_path, mimetype="image/png", conditional=True, max_age=86400,
            download_name=filename,
        )
        response.headers["Cache-Control"] = "public, max-age=86400"
        return response

    return app


def _unmanaged_session(snapshot, supervised):
    """The session telemetry reports as active although the supervisor never launched it."""
    observed = snapshot["rig"]["session"]
    known = {supervised.get("session_id")}
    known.update(item.get("session_id") for item in supervised.get("session_history") or [])
    if observed.get("state") not in _ACTIVE_STATES or not observed.get("id") or observed["id"] in known:
        return None
    age = snapshot["last_packet_age_sec"]
    return {"session_id": observed["id"], "last_packet_age_sec": age,
            "blocks_launch": age is not None and age <= UNMANAGED_BLOCK_SEC}


def _public_status(status):
    return {"available": True, "session_id": status.get("session_id"),
            "protocol": status.get("protocol"), "protocol_id": status.get("protocol_id", status.get("protocol")),
            "preset_id": status.get("preset_id"),
            "protocol_display_name": status.get("protocol_display_name"),
            "preset_display_name": status.get("preset_display_name"),
            "subject_id": status.get("subject_id"), "state": status.get("state", "IDLE"),
            "parameters": status.get("parameters", {}),
            "profile_identity": status.get("profile_identity"),
            "parameter_overrides": status.get("parameter_overrides", {}),
            "elapsed_s": status.get("elapsed_s"), "eta_s": status.get("eta_s"),
            "capabilities": status.get("capabilities", {}),
            "recent_events": status.get("recent_events", []),
            "process_running": status.get("process_running", False),
            "control_connected": status.get("control_connected", False),
            "recovery_state": status.get("recovery_state", "UNKNOWN"),
            "lifecycle_source": status.get("lifecycle_source"),
            "recovery_diagnostic": status.get("recovery_diagnostic"),
            "terminal_reason": status.get("terminal_reason"),
            "engine_error_summary": status.get("engine_error_summary"),
            "launch_error": status.get("launch_error"), "operator": status.get("operator"),
            "stdout_path": status.get("stdout_path"), "stderr_path": status.get("stderr_path"),
            "session_history": status.get("session_history", [])}
