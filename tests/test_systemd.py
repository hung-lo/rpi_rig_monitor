import getpass
import grp
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
UNIT = ROOT / "deploy" / "rpi-rig-supervisor.service"
WEB_UNIT = ROOT / "deploy" / "rpi-rig-web.service"


class SystemdUnitTests(unittest.TestCase):
    def test_supervisor_unit_keeps_experiments_out_of_service_kill_scope(self):
        content = UNIT.read_text()
        self.assertIn("Restart=on-failure", content)
        self.assertIn("KillMode=process", content)
        self.assertIn("StateDirectory=rpi-rig-monitor", content)
        self.assertIn("RuntimeDirectory=rpi-rig-monitor", content)

    def test_experiments_see_the_same_files_as_sessions_started_by_hand(self):
        lines = UNIT.read_text().splitlines()
        # The suite's reward-valve lock is in /tmp, and its cache and mouse files are in $HOME.
        self.assertIn("PrivateTmp=no", lines)
        self.assertIn("ProtectHome=no", lines)
        self.assertIn("UMask=0022", lines)
        self.assertIn("Environment=RIG_MONITOR_PROTOCOL_REGISTRY=/etc/rpi-rig-monitor/protocols.json", lines)
        self.assertTrue(any(line.startswith("Environment=PATH=/home/pi/rpi_vstim_suite/.venv/bin:")
                            for line in lines))

    def test_web_unit_reaches_the_supervisor_and_keeps_the_password_out_of_the_unit(self):
        supervisor, web = UNIT.read_text(), WEB_UNIT.read_text()
        self.assertIn("--socket-path /run/rpi-rig-monitor/supervisor.sock", supervisor)
        self.assertIn("Environment=RIG_MONITOR_SUPERVISOR_SOCKET=/run/rpi-rig-monitor/supervisor.sock", web)
        self.assertIn("EnvironmentFile=/etc/rpi-rig-monitor/web.env", web)
        self.assertNotIn("CONTROL_TOKEN=", web)
        self.assertIn("WantedBy=multi-user.target", web)
        for line in ("User=pi", "WorkingDirectory=/home/pi/rpi_rig_monitor"):
            self.assertIn(line, supervisor)
            self.assertIn(line, web)

    @unittest.skipUnless(shutil.which("systemd-analyze"), "systemd-analyze is unavailable")
    def test_systemd_analyze_verify(self):
        for unit in (UNIT, WEB_UNIT):
            with self.subTest(unit=unit.name):
                self._verify(unit)

    def _verify(self, source):
        content = source.read_text()
        content = content.replace("User=pi", "User=" + getpass.getuser())
        content = content.replace("Group=pi", "Group=" + grp.getgrgid(os.getgid()).gr_name)
        content = content.replace("WorkingDirectory=/home/pi/rpi_rig_monitor", "WorkingDirectory=" + str(ROOT))
        content = content.replace("/home/pi/rpi_rig_monitor/.venv/bin/python", sys.executable)
        with tempfile.TemporaryDirectory() as directory:
            unit = Path(directory) / source.name
            unit.write_text(content)
            result = subprocess.run(["systemd-analyze", "verify", str(unit)], capture_output=True, text=True,
                                    check=False)
        diagnostic = result.stdout + result.stderr
        if "Failed to create directory '/run/systemd/'" in diagnostic:
            self.skipTest("systemd-analyze cannot access /run in this sandbox")
        self.assertEqual(result.returncode, 0, diagnostic)


if __name__ == "__main__":
    unittest.main()
