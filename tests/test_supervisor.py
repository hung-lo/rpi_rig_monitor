import json
import os
import signal
import socket
import subprocess
import sys
import tempfile
import time
import unittest
import uuid
from pathlib import Path

from monitor.state import MonitorState
from monitor.supervisor import (
    ACTIVE_STATES,
    SupervisorClient,
    SupervisorError,
    SupervisorServer,
    _new_record,
    _process_identity,
)
from monitor.web import create_app

ROOT = Path(__file__).resolve().parents[1]


class SupervisorTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.state_dir = Path(self.temporary.name)
        self.socket_path = self.state_dir / "supervisor.sock"
        self.daemon = None
        self._start_supervisor()

    def tearDown(self):
        try:
            try:
                status = self._status()
                if status["state"] in ACTIVE_STATES and status.get("control_connected"):
                    self._control("abort")
            except (SupervisorError, KeyError):
                pass
            if self.daemon is not None and self.daemon.poll() is None:
                try:
                    self.client.request({"command": "shutdown-supervisor"})
                except SupervisorError:
                    self.daemon.terminate()
                try:
                    self.daemon.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    self.daemon.kill()
                    self.daemon.wait(timeout=2)
            self._terminate_recorded_task()
        finally:
            self.temporary.cleanup()

    def _start_supervisor(self, registry_file=None, extra_args=()):
        command = [sys.executable, "-m", "monitor.supervisor", "--state-dir", str(self.state_dir),
                   "--socket-path", str(self.socket_path), "--telemetry-port", "0", *extra_args]
        environment = os.environ.copy()
        environment.pop("RIG_MONITOR_PROTOCOL_REGISTRY", None)
        if registry_file is not None:
            environment["RIG_MONITOR_PROTOCOL_REGISTRY"] = str(registry_file)
        environment["RIG_MONITOR_CONTROL_TOKEN"] = "supervisor-only-test-secret"
        self.daemon = subprocess.Popen(command, cwd=str(ROOT), stdin=subprocess.DEVNULL,
                                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                       close_fds=True, start_new_session=True, shell=False, env=environment)
        self.client = SupervisorClient(self.state_dir, self.socket_path)
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            try:
                self.client.connect()
                return
            except SupervisorError:
                if self.daemon.poll() is not None:
                    self.fail("supervisor exited during startup")
                time.sleep(0.05)
        self.fail("supervisor did not start")

    def _restart_supervisor(self, registry_file=None, extra_args=()):
        self.daemon.terminate()
        self.daemon.wait(timeout=3)
        self._start_supervisor(registry_file=registry_file, extra_args=extra_args)

    def _terminate_recorded_task(self):
        try:
            record = json.loads((self.state_dir / "supervisor-state.json").read_text())
            pid = record.get("pid")
            expected = record.get("process_starttime")
            identity = _process_identity(pid)
            if identity and identity["process_starttime"] == expected and pid != os.getpid():
                os.kill(int(pid), signal.SIGTERM)
        except (OSError, ValueError, TypeError):
            pass

    def _response(self, action, protocol=None, request_id=None, preset_id="standard", fields=None,
                  parameters=None, profile_ref=None):
        request = {"command": "control", "action": action, "request_id": request_id or uuid.uuid4().hex}
        if action == "prepare":
            request.update({"protocol_id": protocol or "fake", "preset_id": preset_id,
                            "fields": fields or {"subject_id": "example_mouse"}})
            if parameters is not None:
                request["parameters"] = parameters
            if profile_ref is not None:
                request["profile_ref"] = profile_ref
        return self.client.request(request)

    def _control(self, action, protocol=None, preset_id="standard", fields=None,
                 parameters=None, profile_ref=None):
        response = self._response(action, protocol, preset_id=preset_id, fields=fields,
                                  parameters=parameters, profile_ref=profile_ref)
        self.assertTrue(response.get("ok"), response.get("error"))
        if action == "prepare" and response["result"]["state"] == "PREPARING":
            return self._wait_for("READY")
        return response.get("result")

    def _status(self):
        return self.client.request({"command": "status"})["status"]

    def _wait_for(self, expected, timeout=5.0):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            status = self._status()
            if status["state"] == expected:
                return status
            time.sleep(0.05)
        self.fail(f"supervisor did not reach {expected}; last state was {status['state']}")

    def test_fake_task_lifecycle_ack_deduplication_and_persistent_logs(self):
        self.assertFalse(self._response("start")["ok"])
        self.assertFalse(self._response("python -c 'import os'")["ok"])
        prepared = self._control("prepare", "fake")
        self.assertEqual(prepared["state"], "READY")
        self.assertEqual(prepared["protocol_id"], "fake")
        self.assertEqual(prepared["preset_id"], "standard")
        self.assertEqual(prepared["subject_id"], "example_mouse")
        self.assertEqual(prepared["adapter_type"], "unix_json_v1")
        self.assertIsNone(prepared["control_state_path"])
        self.assertNotIn("--control-state-file", prepared["command"])
        self.assertEqual(prepared["launch_metadata"]["runtime_fields"], {"subject_id": "example_mouse"})
        self.assertEqual(prepared["supervisor_schema_version"], 1)
        self.assertEqual(prepared["process_starttime"], _process_identity(prepared["pid"])["process_starttime"])
        self.assertEqual(prepared["process_group_id"], prepared["pid"])
        self.assertEqual(prepared["process_session_id"], prepared["pid"])
        self.assertIsInstance(prepared["command"], list)
        self.assertNotIn(b"supervisor-only-test-secret", Path("/proc", str(prepared["pid"]), "environ").read_bytes())
        self.assertTrue(prepared["started_at_utc"])
        self.assertTrue(prepared["started_monotonic"] > 0)
        self.assertTrue(prepared["capabilities"]["start"])
        self.assertTrue(prepared["capabilities"]["bait_left"])
        self.assertFalse(prepared["capabilities"].get("bait_center", False))
        self.assertFalse(self._response("prepare", "fake")["ok"], "duplicate launch must be rejected")
        self.assertEqual(os.getsid(prepared["pid"]), prepared["pid"])

        repeated = {"command": "control", "action": "bait_left", "request_id": "same-bait-request"}
        first = self.client.request(repeated)
        again = self.client.request(repeated)
        self.assertEqual(first["result"]["ack"], again["result"]["ack"])
        self.assertFalse(self.client.request(dict(repeated, action="bait_right"))["ok"])
        self.assertFalse(self._response("bait_center")["ok"])
        self._control("start")
        self.assertFalse(self._response("bait_left")["ok"])
        self.assertEqual(self._status()["state"], "RUNNING")

        self._control("stop")
        complete = self._wait_for("COMPLETE")
        self.assertEqual(complete["exit_status"], 0)
        self.assertFalse(complete["process_running"])
        self.assertTrue(Path(complete["stdout_path"]).is_file())
        self.assertTrue(Path(complete["stderr_path"]).is_file())
        stdout = Path(complete["stdout_path"]).read_text()
        self.assertIn("graceful stop requested", stdout)
        saved = json.loads((self.state_dir / "supervisor-state.json").read_text())
        self.assertEqual(saved["session_id"], complete["session_id"])

        next_session = self._control("prepare", "fake")
        history = next_session["session_history"]
        self.assertEqual(history[0]["session_id"], complete["session_id"])
        self.assertEqual(history[0]["stdout_path"], complete["stdout_path"])
        self.assertTrue(Path(history[0]["stdout_path"]).is_file())

    def _use_slow_task(self, delay_sec, extra_args=()):
        """Register the fake task behind a delay in which it has no control socket yet."""
        script = self.state_dir / "slow_task.py"
        script.write_text(f"""
import sys, time
sys.path.insert(0, {str(ROOT)!r})
print("camera 2 is not connected", file=sys.stderr, flush=True)
time.sleep({delay_sec!r})
from monitor.fake_task import main
raise SystemExit(main())
""")
        registry_file = self.state_dir / "slow.json"
        registry_file.write_text(json.dumps({"schema_version": 1, "protocols": [{
            "protocol_id": "slow", "display_name": "Slow", "description": "Slow to prepare",
            "adapter_type": "unix_json_v1", "engine_protocol_id": "fake",
            "executable": [sys.executable, str(script)], "runtime_fields": [],
            "presets": [{"preset_id": "standard", "display_name": "Standard"}],
        }]}))
        self._restart_supervisor(registry_file=registry_file, extra_args=extra_args)

    def _prepare_slow(self):
        return self.client.request({"command": "control", "action": "prepare", "protocol_id": "slow",
                                    "preset_id": "standard", "fields": {},
                                    "request_id": uuid.uuid4().hex, "operator": "Test User"})

    def _wait_for_exit(self):
        deadline = time.monotonic() + 5
        while self._status()["process_running"] and time.monotonic() < deadline:
            time.sleep(0.05)
        self.assertFalse(self._status()["process_running"])

    def test_slow_launch_is_followed_to_ready_without_losing_the_supervisor(self):
        self._use_slow_task(2.5)
        started = time.monotonic()
        response = self._prepare_slow()
        self.assertLess(time.monotonic() - started, 2.0, "a launch must be answered before clients give up")
        self.assertTrue(response["ok"], response.get("error"))
        preparing = response["result"]
        self.assertEqual(preparing["state"], "PREPARING")
        self.assertEqual(preparing["recovery_state"], "STARTING")
        self.assertIsNone(preparing["recovery_diagnostic"])
        self.assertEqual(preparing["capabilities"], {"abort": True})
        self.assertFalse(self._prepare_slow()["ok"], "a preparing session blocks a second launch")
        ready = self._wait_for("READY", timeout=8)
        self.assertEqual(ready["pid"], preparing["pid"])
        self.assertEqual(ready["recovery_state"], "CONNECTED")
        self.assertEqual(ready["operator"], "Test User")
        self.assertIsNone(self.daemon.poll())
        self._control("abort")
        self._wait_for_exit()

    def test_operator_can_cancel_a_launch_before_the_control_socket_exists(self):
        self._use_slow_task(30)
        self.assertEqual(self._prepare_slow()["result"]["state"], "PREPARING")
        self.assertTrue(self._response("abort")["ok"])
        cancelled = self._wait_for("ABORTED")
        self.assertFalse(cancelled["process_running"])
        self.assertIn("cancelled", cancelled["launch_error"])
        self.assertEqual(self._control("prepare", "fake")["state"], "READY")

    def test_launch_that_never_becomes_ready_is_stopped(self):
        self._use_slow_task(30, extra_args=("--prepare-timeout-sec", "1.5"))
        self.assertEqual(self._prepare_slow()["result"]["state"], "PREPARING")
        failed = self._wait_for("ERROR")
        self.assertFalse(failed["process_running"])
        self.assertIn("longer than 1.5 s", failed["launch_error"])
        self.assertIsNone(self.daemon.poll())

    def test_failed_launch_reports_the_last_line_the_experiment_printed(self):
        self._use_slow_task(30)
        self.assertEqual(self._prepare_slow()["result"]["state"], "PREPARING")
        os.kill(self._status()["pid"], signal.SIGKILL)
        self.assertEqual(self._wait_for("ERROR")["launch_error"],
                         "experiment exited during preparation: camera 2 is not connected")

    def test_silent_and_vanished_clients_do_not_stop_the_supervisor(self):
        silent = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        silent.connect(str(self.socket_path))
        time.sleep(1.3)
        silent.close()
        for payload in (b"", b'{"command":"status"}\n', b"not json\n"):
            vanished = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            vanished.connect(str(self.socket_path))
            vanished.sendall(payload)
            vanished.close()
        self.assertEqual(self._status()["state"], "IDLE")
        self.assertIsNone(self.daemon.poll())

    def test_status_reply_stays_small_after_many_sessions(self):
        state_dir = self.state_dir / "long-use"
        server = SupervisorServer(state_dir, state_dir / "supervisor.sock", telemetry_port=0)
        server.record["control_acks"] = {str(index): {"ack": {"status": "x" * 4000}} for index in range(128)}
        server.record["session_history"] = [
            {"session_id": f"session-{index}", "state": "COMPLETE", "command": ["x" * 4000],
             "launch_metadata": {"config": "x" * 4000}} for index in range(20)]
        status = server.snapshot()
        self.assertLess(len(json.dumps(status)), 16384)
        self.assertEqual(status["session_history"][0]["session_id"], "session-0")
        self.assertEqual(len(server.record["control_acks"]), 128, "retries still need the saved answers")

    def test_supervisor_and_flask_restart_adopt_running_task(self):
        ready = self._control("prepare", "fake")
        self.assertEqual(ready["state"], "READY")
        pid = ready["pid"]
        bait_id = "operator-bait-before-restart"
        bait = self._response("bait_left", request_id=bait_id)
        self.assertTrue(bait["ok"])
        self._control("start")
        old_app = create_app(MonitorState(), supervisor=self.client).test_client()
        old_status = old_app.get("/api/state").get_json()
        self.assertEqual(old_status["supervisor"]["state"], "RUNNING")
        self.assertEqual(old_status["telemetry_freshness"], "NONE")

        record = json.loads((self.state_dir / "supervisor-state.json").read_text())
        self._restart_supervisor()
        identity = _process_identity(pid)
        self.assertIsNotNone(identity, "the experiment must outlive its supervisor")
        self.assertEqual(identity["process_starttime"], record["process_starttime"])
        self.assertEqual(identity["process_session_id"], pid)

        # A new Flask app/client and a new supervisor process reconnect to the saved task.
        stale_telemetry = MonitorState(stale_after_sec=1.0)
        stale_telemetry.update({"type": "state", "session_id": ready["session_id"], "protocol": "fake",
                                "lifecycle": "RUNNING"}, received_at=time.monotonic() - 2)
        new_app = create_app(stale_telemetry, supervisor=self.client).test_client()
        status_response = new_app.get("/api/state").get_json()
        adopted = status_response["supervisor"]
        self.assertEqual(adopted["state"], "RUNNING")
        self.assertEqual(adopted["session_id"], ready["session_id"])
        self.assertEqual(adopted["recovery_state"], "ADOPTED")
        self.assertTrue(adopted["process_running"])
        self.assertTrue(adopted["control_connected"])
        self.assertEqual(status_response["telemetry_freshness"], "STALE")
        self.assertEqual(self._status()["state"], "RUNNING")
        self.assertFalse(self._response("prepare", "fake")["ok"], "adoption must prevent a duplicate launch")
        repeated_bait = self._response("bait_left", request_id=bait_id)
        self.assertTrue(repeated_bait["ok"])
        self.assertEqual(repeated_bait["result"]["ack"], bait["result"]["ack"])
        self.assertFalse(self._response("bait_right", request_id=bait_id)["ok"])

        stop = self._control("stop")
        self.assertTrue(stop["ack"]["ok"])
        complete = self._wait_for("COMPLETE")
        self.assertEqual(complete["session_id"], ready["session_id"])
        self.assertTrue(Path(complete["stdout_path"]).is_file())
        self.assertTrue(Path(complete["stderr_path"]).is_file())
        self.assertIn("fake task started", Path(complete["stdout_path"]).read_text())

    def test_stale_pid_identity_is_never_adopted_or_controlled(self):
        identity = _process_identity(os.getpid())
        state_dir = self.state_dir / "stale-identity"
        server = SupervisorServer(state_dir, state_dir / "supervisor.sock", telemetry_port=0)
        server.record.update({"session_id": "old-session", "protocol": "fake", "state": "RUNNING",
                              "pid": os.getpid(), "process_starttime": identity["process_starttime"] + 1,
                              "process_group_id": identity["process_group_id"],
                              "process_session_id": identity["process_session_id"],
                              "control_endpoint": str(self.state_dir / "must-not-connect.sock"),
                              "capabilities": {"stop": True}})
        server._save()
        status = server.snapshot()
        self.assertEqual(status["state"], "ERROR")
        self.assertEqual(status["recovery_state"], "STALE")
        self.assertFalse(status["process_running"])
        self.assertFalse(status["control_connected"])
        with self.assertRaises(SupervisorError):
            server.control("stop", request_id="stale-stop")
        self.assertIsNotNone(_process_identity(os.getpid()), "the unrelated current process must remain alive")

    def test_task_exit_while_supervisor_is_down_recovers_as_terminal_error(self):
        ready = self._control("prepare", "fake")
        self._control("start")
        pid = ready["pid"]
        self.daemon.terminate()
        self.daemon.wait(timeout=3)
        self.assertIsNotNone(_process_identity(pid))
        os.kill(pid, signal.SIGKILL)
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline:
            identity = _process_identity(pid)
            if identity is None or identity["process_state"] == "Z":
                break
            time.sleep(0.05)
        self._start_supervisor()
        recovered = self._status()
        self.assertEqual(recovered["state"], "ERROR")
        self.assertEqual(recovered["recovery_state"], "EXITED")
        self.assertFalse(recovered["process_running"])
        self.assertTrue(self._response("prepare", "fake")["ok"])

    def _durable_record(self, directory, lifecycle="ABORTED", pid=2147483647):
        state_dir = directory / "state"
        state_path = state_dir / "control-state" / "monitor-session.json"
        state_path.parent.mkdir(mode=0o700, parents=True)
        document = {
            "artifact_type": "rpi_vstim.operator_control_state", "schema_version": 1,
            "session_id": "engine-session", "protocol": "natural-images", "state": lifecycle,
            "lifecycle": lifecycle, "terminal": True, "control_instance_id": "instance-123",
            "process_id": pid, "prepared_at_utc": "2026-10-18T23:59:00Z", "prepared_monotonic_ns": 1,
            "ready_at_utc": "2026-10-18T23:59:01Z", "ready_monotonic_ns": 2,
            "updated_at_utc": "2026-10-19T00:00:00Z", "updated_monotonic_ns": 10,
            "terminal_at_utc": "2026-10-19T00:00:01Z", "terminal_monotonic_ns": 20,
            "reason": {"COMPLETE": "operator_stop", "ABORTED": "operator_abort",
                       "ERROR": "preparation_error"}[lifecycle],
            "terminal_command": {"COMPLETE": "stop", "ABORTED": "abort", "ERROR": None}[lifecycle],
            "terminal_request_id": {"COMPLETE": "stop-123", "ABORTED": "abort-123",
                                    "ERROR": None}[lifecycle],
            "error_summary": "simulated engine error" if lifecycle == "ERROR" else None,
            "session_output_path": None, "start": None,
            "stop": {"request_id": "stop-123"} if lifecycle == "COMPLETE" else None,
            "abort": {"request_id": "abort-123"} if lifecycle == "ABORTED" else None,
        }
        state_path.write_text(json.dumps(document))
        os.chmod(str(state_path), 0o600)
        server = SupervisorServer(state_dir, state_dir / "supervisor.sock", telemetry_port=0)
        server.record.update({
            "session_id": "monitor-session", "engine_session_id": "engine-session",
            "protocol": "natural_images", "protocol_id": "natural_images",
            "engine_protocol_id": "natural-images", "state": "RUNNING", "pid": pid,
            "process_starttime": 1, "process_boot_id": "old-boot", "process_group_id": pid,
            "process_session_id": pid, "control_state_path": str(state_path),
            "control_state_artifact_type": "rpi_vstim.operator_control_state",
            "control_instance_id": "instance-123", "control_endpoint": str(state_dir / "gone.sock"),
        })
        server._save()
        return server, document

    def test_engine_durable_terminal_states_survive_supervisor_restart(self):
        for lifecycle in ("COMPLETE", "ABORTED", "ERROR"):
            with self.subTest(lifecycle=lifecycle):
                case = self.state_dir / ("durable-" + lifecycle.lower())
                case.mkdir()
                server, document = self._durable_record(case, lifecycle)
                restarted = SupervisorServer(server.state_dir, server.socket_path, telemetry_port=0)
                recovered = restarted.snapshot()
                self.assertEqual(recovered["state"], lifecycle)
                self.assertEqual(recovered["lifecycle_source"], "engine_control_state_file")
                self.assertEqual(recovered["recovery_state"], "TERMINAL_RECOVERED")
                self.assertEqual(recovered["control_instance_id"], document["control_instance_id"])
                self.assertEqual(recovered["control_state_path"], str(case / "state" / "control-state" / "monitor-session.json"))
                expected_request = {"COMPLETE": "stop-123", "ABORTED": "abort-123", "ERROR": None}[lifecycle]
                self.assertEqual(recovered["terminal_request_id"], expected_request)
                if lifecycle == "COMPLETE":
                    self.assertEqual(recovered["engine_lifecycle_metadata"]["stop"]["request_id"], "stop-123")
                elif lifecycle == "ABORTED":
                    self.assertEqual(recovered["engine_lifecycle_metadata"]["abort"]["request_id"], "abort-123")
                if lifecycle == "ERROR":
                    self.assertEqual(recovered["engine_error_summary"], "simulated engine error")
                self.assertFalse(recovered["process_running"])
                self.assertFalse(recovered["control_connected"])

    def test_invalid_or_nonterminal_durable_state_never_invents_terminal_outcome(self):
        cases = (
            "missing", "empty", "malformed", "schema", "artifact", "required_field", "session", "protocol", "instance",
            "unlearned_instance", "pid", "permissions", "timestamps", "terminal_request",
            "nonterminal", "unknown_terminal",
        )
        for case_name in cases:
            with self.subTest(case=case_name):
                case = self.state_dir / ("invalid-durable-" + case_name)
                case.mkdir()
                server, document = self._durable_record(case)
                path = Path(server.record["control_state_path"])
                if case_name == "missing":
                    path.unlink()
                elif case_name == "empty":
                    path.write_text("")
                elif case_name == "malformed":
                    path.write_text("{")
                else:
                    if case_name == "schema":
                        document["schema_version"] = 2
                    elif case_name == "artifact":
                        document["artifact_type"] = "other.task.state"
                    elif case_name == "required_field":
                        del document["prepared_at_utc"]
                    elif case_name == "session":
                        document["session_id"] = "other-session"
                    elif case_name == "protocol":
                        document["protocol"] = "other-protocol"
                    elif case_name == "instance":
                        document["control_instance_id"] = "other-instance"
                    elif case_name == "unlearned_instance":
                        server.record["control_instance_id"] = None
                        server._save()
                    elif case_name == "pid":
                        document["process_id"] += 1
                    elif case_name == "timestamps":
                        del document["prepared_at_utc"]
                    elif case_name == "terminal_request":
                        document["abort"]["request_id"] = "other-request"
                    elif case_name == "nonterminal":
                        document["state"] = document["lifecycle"] = "RUNNING"
                        document["terminal"] = False
                    elif case_name == "unknown_terminal":
                        document["state"] = document["lifecycle"] = "FINISHED"
                    path.write_text(json.dumps(document))
                if path.exists():
                    os.chmod(str(path), 0o644 if case_name == "permissions" else 0o600)
                recovered = server.snapshot()
                self.assertEqual(recovered["state"], "ERROR")
                self.assertEqual(recovered["recovery_state"], "EXITED")
                self.assertEqual(recovered["lifecycle_source"], "supervisor_process_exit")
                self.assertIn("durable control state rejected", recovered["recovery_diagnostic"])

    def test_terminal_file_can_recover_after_pid_identity_expires_without_adoption(self):
        case = self.state_dir / "durable-pid-reuse"
        case.mkdir()
        server, _document = self._durable_record(case, "ABORTED", pid=os.getpid())
        identity = _process_identity(os.getpid())
        server.record.update({"process_starttime": identity["process_starttime"] + 1,
                              "process_boot_id": identity["process_boot_id"],
                              "process_group_id": identity["process_group_id"],
                              "process_session_id": identity["process_session_id"]})
        server._save()
        recovered = server.snapshot()
        self.assertEqual(recovered["state"], "ABORTED")
        self.assertFalse(recovered["process_running"])
        self.assertFalse(recovered["control_connected"])
        self.assertIn("PID identity expired", recovered["recovery_diagnostic"])
        self.assertIsNotNone(_process_identity(os.getpid()))

    def test_missing_control_socket_keeps_verified_process_running(self):
        state_dir = self.state_dir / "missing-control"
        server = SupervisorServer(state_dir, state_dir / "supervisor.sock", telemetry_port=0)
        prepared = server.prepare("fake")
        server.control("start", request_id="missing-endpoint-start")
        Path(prepared["control_endpoint"]).unlink()
        try:
            status = server.snapshot()
            self.assertEqual(status["state"], "RUNNING")
            self.assertEqual(status["recovery_state"], "CONTROL_UNAVAILABLE")
            self.assertTrue(status["process_running"])
            self.assertFalse(status["control_connected"])
            with self.assertRaisesRegex(SupervisorError, "left running"):
                server.control("stop", request_id="missing-endpoint-stop")
            self.assertIsNotNone(_process_identity(prepared["pid"]))
        finally:
            server.process.terminate()
            server.process.wait(timeout=3)

    def test_exited_or_stale_record_does_not_block_future_launch(self):
        state_dir = self.state_dir / "exited-record"
        state_dir.mkdir()
        state_file = state_dir / "supervisor-state.json"
        stale = _new_record()
        stale.update({"session_id": "dead-session", "protocol": "fake", "state": "RUNNING",
                      "pid": 2147483647, "process_starttime": 1, "process_group_id": 1,
                      "process_session_id": 1, "control_endpoint": str(self.state_dir / "dead.sock")})
        state_file.write_text(json.dumps(stale))
        server = SupervisorServer(state_dir, state_dir / "supervisor.sock", telemetry_port=0)
        recovered = server.snapshot()
        self.assertEqual(recovered["state"], "ERROR")
        self.assertEqual(recovered["recovery_state"], "EXITED")
        self.assertFalse(recovered["process_running"])
        launched = server.prepare("fake", request_id="recovered-launch")
        self.assertEqual(launched["state"], "READY")
        server.control("abort", request_id="cleanup-abort")
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline and server.snapshot()["process_running"]:
            time.sleep(0.05)
        self.assertFalse(server.snapshot()["process_running"])

    def test_external_task_process_is_adopted_after_registry_changes(self):
        task_source = '''
import argparse, json, socket, time
parser = argparse.ArgumentParser()
parser.add_argument("--profile", required=True)
parser.add_argument("--subject-id", required=True)
parser.add_argument("--control-socket", required=True)
parser.add_argument("--session-id", required=True)
parser.add_argument("--telemetry-port", type=int, required=True)
parser.add_argument("--image-count", type=int, required=True)
parser.add_argument("--session-metadata", required=True)
args = parser.parse_args()
state = "READY"
started = None
finish_at = None
terminal_at = None
cache = {}
def status():
    elapsed = max(0.0, time.monotonic() - started) if started is not None else 0.0
    return {"session_id": args.session_id, "protocol": "external-native", "state": state,
            "elapsed_s": elapsed, "eta_s": None,
            "exit_status": 0 if state in ("COMPLETE", "ABORTED") else None,
            "capabilities": {"start": state == "READY", "stop": state == "RUNNING",
                             "abort": state in ("PREPARING", "READY", "RUNNING")}}
def response(request_id, ok, **fields):
    return {"schema_version": 1, "request_id": request_id, "ok": ok, **fields}
server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
server.bind(args.control_socket)
server.listen(4)
server.settimeout(0.05)
print("external fixture ready subject=" + args.subject_id, flush=True)
try:
    done = False
    while not done:
        if state == "FINISHING" and time.monotonic() >= finish_at:
            state, terminal_at = "COMPLETE", time.monotonic()
        if state == "ABORTED" and terminal_at is None:
            terminal_at = time.monotonic()
        if state in ("COMPLETE", "ERROR", "ABORTED") and terminal_at is not None:
            if time.monotonic() - terminal_at >= 0.5:
                done = True
        try:
            client, _ = server.accept()
        except socket.timeout:
            continue
        with client:
            request = json.loads(client.makefile("rb").readline())
            command, request_id = request.get("command"), request.get("request_id")
            signature = json.dumps(request, sort_keys=True)
            if type(request.get("schema_version")) is not int or request["schema_version"] != 1:
                result = response(request_id, False, error={"code": "unsupported_schema", "message": "schema_version must be 1"})
            elif not isinstance(request_id, str) or not request_id:
                result = response(None, False, error={"code": "invalid_request", "message": "request_id required"})
            elif command == "status":
                result = response(request_id, True, status=status())
            elif request_id in cache:
                cached_signature, cached_response = cache[request_id]
                result = cached_response if cached_signature == signature else response(request_id, False, error="request ID conflict")
            else:
                error = None
                if command == "start" and state == "READY":
                    state, started = "RUNNING", time.monotonic()
                elif command == "stop" and state == "RUNNING":
                    state, finish_at = "FINISHING", time.monotonic() + 0.1
                elif command == "abort" and state in ("PREPARING", "READY", "RUNNING"):
                    state, terminal_at = "ABORTED", time.monotonic()
                else:
                    error = "command unavailable"
                if error:
                    result = response(request_id, False, error=error)
                else:
                    result = response(request_id, True, state=state, status=status())
                cache[request_id] = (signature, result)
            client.sendall(json.dumps(result).encode() + b"\\n")
finally:
    server.close()
'''
        script = self.state_dir / "external_task.py"
        config = self.state_dir / "preset.toml"
        registry_file = self.state_dir / "protocols.json"
        script.write_text(task_source)
        config.write_text("profile = 'short'\n")
        definition = {
            "protocol_id": "external_fixture", "display_name": "External fixture",
            "description": "Separate process, not imported by monitor",
            "adapter_type": "unix_json_v1", "engine_protocol_id": "external-native",
            "executable": [sys.executable, str(script)],
            "working_directory": str(self.state_dir),
            "runtime_fields": [{"name": "subject_id", "display_name": "Subject / Mouse ID",
                                "required": True, "type": "subject_id", "cli_flag": "--subject-id"}],
            "parameters": [{"name": "image_count", "display_name": "Image count",
                            "type": "integer", "default": 5, "minimum": 1, "maximum": 2800,
                            "units": "images", "description": "Images in the session.",
                            "cli_flag": "--image-count"}],
            "session_metadata_flag": "--session-metadata",
            "presets": [{"preset_id": "short_validation", "display_name": "Short validation",
                         "description": "Test fixture preset", "arguments": ["--profile", "short"],
                         "required_files": [str(config)], "parameter_defaults": {"image_count": 5}}],
        }
        registry_file.write_text(json.dumps({"schema_version": 1, "protocols": [definition]}))
        self._restart_supervisor(registry_file=registry_file)

        stored_profile = self.client.request({"command": "profiles", "action": "save",
                                               "protocol_id": "external_fixture",
                                               "preset_id": "short_validation", "name": "Ten images",
                                               "parameters": {"image_count": 10}})
        self.assertTrue(stored_profile["ok"], stored_profile.get("error"))
        saved_profile = stored_profile["result"]
        for invalid_parameters, message in (
                ({"image_count": 0}, "outside the supported range"),
                ({"unsupported": 1}, "unsupported session parameter")):
            invalid = self._response(
                "prepare", "external_fixture", preset_id="short_validation",
                parameters=invalid_parameters,
                profile_ref={"profile_id": saved_profile["profile_id"], "version": 1},
            )
            self.assertFalse(invalid["ok"])
            self.assertIn(message, invalid["error"])
        ready = self._control("prepare", "external_fixture", preset_id="short_validation",
                              fields={"subject_id": "Fucci-Tri_7"},
                              parameters={"image_count": 12},
                              profile_ref={"profile_id": saved_profile["profile_id"], "version": 1})
        self.assertEqual(ready["state"], "READY")
        self.assertEqual(ready["protocol_id"], "external_fixture")
        self.assertEqual(ready["engine_protocol_id"], "external-native")
        self.assertEqual(ready["preset_id"], "short_validation")
        self.assertEqual(ready["subject_id"], "Fucci-Tri_7")
        self.assertEqual(ready["adapter_type"], "unix_json_v1")
        self.assertEqual(ready["command"][0], str(Path(sys.executable).resolve()))
        self.assertIn("--profile", ready["command"])
        self.assertIn("short", ready["command"])
        self.assertIn("--subject-id", ready["command"])
        self.assertIn("Fucci-Tri_7", ready["command"])
        self.assertEqual(ready["launch_metadata"]["runtime_fields"], {"subject_id": "Fucci-Tri_7"})
        self.assertEqual(ready["parameters"], {"image_count": 12})
        self.assertEqual(ready["profile_identity"]["version"], 1)
        self.assertEqual(ready["parameter_overrides"], {"image_count": 12})
        self.assertIn("--image-count", ready["command"])
        self.assertIn("12", ready["command"])
        self.assertEqual(Path(ready["session_metadata_path"]).stat().st_mode & 0o777, 0o600)
        metadata = json.loads(Path(ready["session_metadata_path"]).read_text())
        self.assertEqual(metadata["parameters"], {"image_count": 12})
        self.assertEqual(metadata["profile"]["profile_id"], saved_profile["profile_id"])
        script_pid = ready["pid"]
        self._control("start")
        self.assertEqual(self._wait_for("RUNNING")["pid"], script_pid)

        profile_update = self.client.request({"command": "profiles", "action": "update",
                                              "protocol_id": "external_fixture",
                                              "preset_id": "short_validation",
                                              "profile_id": saved_profile["profile_id"],
                                              "version": 1, "name": "Changed future sessions",
                                              "parameters": {"image_count": 20}})
        self.assertTrue(profile_update["ok"], profile_update.get("error"))
        active_before_restart = self._status()
        self.assertEqual(active_before_restart["parameters"], {"image_count": 12})
        self.assertEqual(active_before_restart["profile_identity"]["version"], 1)
        self.assertEqual(json.loads(Path(active_before_restart["session_metadata_path"]).read_text())[
            "parameters"], {"image_count": 12})

        # Remove the running protocol from the new registry; adoption uses saved launch identity.
        registry_file.write_text(json.dumps({"schema_version": 1, "protocols": []}))
        self._restart_supervisor(registry_file=registry_file)
        adopted = self._status()
        self.assertEqual(adopted["state"], "RUNNING")
        self.assertEqual(adopted["recovery_state"], "ADOPTED")
        self.assertEqual(adopted["pid"], script_pid)
        self.assertEqual(adopted["protocol_id"], "external_fixture")
        self.assertEqual(adopted["preset_id"], "short_validation")
        self.assertEqual(adopted["command"], ready["command"])
        self.assertEqual(adopted["parameters"], {"image_count": 12})
        self.assertEqual(adopted["profile_identity"], ready["profile_identity"])
        self.assertEqual(adopted["session_metadata_path"], ready["session_metadata_path"])
        app = create_app(MonitorState(), supervisor=self.client)
        client = app.test_client()
        app_status = client.get("/api/state").get_json()
        self.assertEqual(app_status["supervisor"]["protocol_id"], "external_fixture")
        self.assertEqual(app_status["supervisor"]["preset_id"], "short_validation")
        self.assertEqual([item["protocol_id"] for item in client.get("/api/protocols").get_json()], ["fake"])
        self.assertFalse(self._response("prepare", "fake")["ok"], "active task blocks a second protocol launch")
        self._control("stop")
        complete = self._wait_for("COMPLETE")
        self.assertEqual(complete["exit_status"], 0)
        self.assertTrue(Path(complete["stdout_path"]).is_file())
        self.assertIn("external fixture ready subject=Fucci-Tri_7", Path(complete["stdout_path"]).read_text())
        deadline = time.monotonic() + 3
        while self._status().get("process_running") and time.monotonic() < deadline:
            time.sleep(0.05)
        self.assertFalse(self._status()["process_running"])

        registry_file.write_text(json.dumps({"schema_version": 1, "protocols": [definition]}))
        self._restart_supervisor(registry_file=registry_file)
        profile_only = self._control(
            "prepare", "external_fixture", preset_id="short_validation",
            fields={"subject_id": "Fucci-Tri_7"},
            profile_ref={"profile_id": saved_profile["profile_id"], "version": 2},
        )
        self.assertEqual(profile_only["parameters"], {"image_count": 20})
        self.assertEqual(profile_only["parameter_overrides"], {})
        self.assertEqual(profile_only["profile_identity"]["version"], 2)
        image_count_index = profile_only["command"].index("--image-count")
        self.assertEqual(profile_only["command"][image_count_index + 1], "20")
        metadata = json.loads(Path(profile_only["session_metadata_path"]).read_text())
        self.assertEqual(metadata["parameters"], {"image_count": 20})
        self.assertEqual(metadata["parameter_overrides"], {})

        updated_profile = self.client.request({"command": "profiles", "action": "update",
                                               "protocol_id": "external_fixture",
                                               "preset_id": "short_validation",
                                               "profile_id": saved_profile["profile_id"],
                                               "version": 2, "name": "Next sessions",
                                               "parameters": {"image_count": 30}})
        self.assertTrue(updated_profile["ok"], updated_profile.get("error"))
        unchanged = self._status()
        self.assertEqual(unchanged["parameters"], {"image_count": 20})
        self.assertEqual(unchanged["profile_identity"]["version"], 2)
        self.assertEqual(json.loads(Path(unchanged["session_metadata_path"]).read_text())[
            "parameters"], {"image_count": 20})
        self._control("abort")
        self._wait_for("ABORTED")
        deadline = time.monotonic() + 3
        while self._status().get("process_running") and time.monotonic() < deadline:
            time.sleep(0.05)
        self.assertFalse(self._status()["process_running"])

        explicit = self._control("prepare", "external_fixture", preset_id="short_validation",
                                 fields={"subject_id": "Fucci-Tri_7"},
                                 parameters={"image_count": 15})
        self.assertEqual(explicit["parameters"], {"image_count": 15})
        self.assertEqual(explicit["parameter_overrides"], {"image_count": 15})
        self.assertIsNone(explicit["profile_identity"])
        self._control("abort")

    def test_unavailable_external_protocol_is_listed_but_cannot_launch(self):
        missing_executable = str(self.state_dir / "not-installed-task")
        missing_config = str(self.state_dir / "missing.toml")
        registry_file = self.state_dir / "optional-protocols.json"
        registry_file.write_text(json.dumps({"schema_version": 1, "protocols": [{
            "protocol_id": "optional_external", "display_name": "Optional external task",
            "description": "Configured separately", "adapter_type": "unix_json_v1",
            "executable": [missing_executable],
            "runtime_fields": [{"name": "subject_id", "display_name": "Subject / Mouse ID",
                                "required": False, "type": "subject_id"}],
            "presets": [{"preset_id": "standard", "display_name": "Standard",
                         "required_files": [missing_config]}],
        }]}))
        self._restart_supervisor(registry_file=registry_file)
        app = create_app(MonitorState(), supervisor=self.client, control_token="test-token")
        client = app.test_client()
        protocols = client.get("/api/protocols").get_json()
        optional = next(item for item in protocols if item["protocol_id"] == "optional_external")
        self.assertFalse(optional["available"])
        self.assertFalse(optional["presets"][0]["available"])
        self.assertIn("not installed", optional["unavailable_reason"].lower())
        public_json = json.dumps(optional)
        self.assertNotIn(missing_executable, public_json)
        self.assertNotIn(missing_config, public_json)

        headers = {"Authorization": "Bearer test-token"}
        body = {"command": "prepare", "protocol_id": "optional_external", "preset_id": "standard",
                "fields": {}, "request_id": "unavailable-launch"}
        self.assertEqual(client.post("/api/control", json=body, headers=headers).status_code, 409)
        unknown = dict(body, protocol_id="not_registered", request_id="unknown-launch")
        self.assertEqual(client.post("/api/control", json=unknown, headers=headers).status_code, 409)
        self.assertEqual(client.post("/api/control", json=dict(body, protocol_id="../../bin/bash"),
                                     headers=headers).status_code, 400)
        unsupported_fields = dict(body, request_id="unsupported-fields",
                                  fields={"subject_id": "example_mouse", "config": "/etc/passwd"})
        self.assertEqual(client.post("/api/control", json=unsupported_fields, headers=headers).status_code, 409)
        invalid_subject = dict(body, request_id="invalid-subject",
                               fields={"subject_id": "../example_mouse"})
        self.assertEqual(client.post("/api/control", json=invalid_subject, headers=headers).status_code, 409)
        self.assertEqual(self._status()["state"], "IDLE")
        self.assertFalse(self._status()["process_running"])


if __name__ == "__main__":
    unittest.main()
