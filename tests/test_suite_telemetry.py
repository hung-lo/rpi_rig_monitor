"""Packets as rpi_vstim 59de90c sends them for spout training and reward conditioning."""

import unittest

from monitor.state import MonitorState


def packet(protocol, version, kind, phase, state, session_id="water-1"):
    return {"schema_version": 1, "type": kind, "telemetry_schema_version": 3, "session_id": session_id,
            "protocol": protocol, "protocol_version": version, "lifecycle": phase, "phase": phase,
            "sequence_number": 1, "protocol_state": state}


def drop(index, retrieved=True, **changes):
    state = {"training_reward_index": index, "maximum_training_rewards": 60, "retrieval_success": retrieved,
             "recent_20_success_count": 1, "recent_20_success_fraction": 0.5, "criterion_evaluable": False,
             "training_passed": False, "training_water_ul": index * 5.0}
    state.update(changes)
    return packet("spout-training", "spout_training_v1", "trial_complete", "TRAINING", state)


def trial(number, eligible=True, omitted=False, level="high", licked=1, **changes):
    state = {"trial_number": number, "block_number": 1, "contingency_phase": "acquisition",
             "image_role": "high_plus_to_plus", "image_filename": "natimg_center_0007.png",
             "exposure_level": level, "current_reward_state": "R+" if eligible else "R-",
             "reward_eligible": eligible, "reward_scheduled": eligible and not omitted,
             "reward_omission_scheduled": omitted, "suction_scheduled": eligible,
             "anticipatory_lick_0_to_1p0": licked, "lick_count_0_to_1p0_sec": licked * 3,
             "mouse_id": "m7", "total_trials": 200, "task_reward_water_ul": 10.0}
    state.update(changes)
    return packet("reward-conditioning", "exposure_reward_partial_reversal_v1", "trial_complete", "TASK", state)


class SuiteTelemetryTests(unittest.TestCase):
    def setUp(self):
        self.state = MonitorState()

    def send(self, *packets):
        for value in packets:
            self.assertTrue(self.state.update(value, received_at=100.0))
        return self.state.snapshot(now=101.0)

    def test_spout_training_fills_the_spout_panel(self):
        result = self.send(drop(1, False), drop(2), drop(3))
        for key, value in {
            "protocol": "spout-training", "phase": "TRAINING", "training_reward_index": 3,
            "maximum_training_rewards": 60, "completed_training_reward_count": 3,
            "retrieval_success_count_session": 2, "task_water_delivered_ul_session": 15.0,
            "reward_volume_ul": 5.0, "training_pass_reward_index": None,
        }.items():
            self.assertEqual(result[key], value, key)
        self.assertEqual(result["rig"]["session"]["state"], "RUNNING")
        self.assertEqual([row["reward_contacted"] for row in result["recent_trials"]], [True, True, False])
        # Bait is not reported, so it must read as unknown rather than as zero.
        for key in ("completed_bait_reward_count", "bait_contacted_count_session", "bait_water_ul_session",
                    "total_water_ul_session"):
            self.assertIsNone(result[key], key)

    def test_passing_the_spout_criterion_records_the_drop(self):
        result = self.send(drop(1), drop(2, training_passed=True, criterion_evaluable=True))
        self.assertTrue(result["training_passed"])
        self.assertEqual(result["training_pass_reward_index"], 2)

    def test_reward_conditioning_fills_the_partial_reversal_panel(self):
        result = self.send(trial(1), trial(2, licked=0, omitted=True),
                           trial(3, eligible=False, level="medium"), trial(4, eligible=False, level="low", licked=0))
        for key, value in {
            "trial": 4, "total_trials": 200, "block": 1, "contingency_phase": "acquisition",
            "image": "natimg_center_0007.png", "stimulus_role": "high_plus_to_plus",
            "stimulus_is_last_trial": True, "new_reward_protocol_behavior_available": True,
            "task_water_delivered_ul_session": 10.0,
            "task_r_plus_cue_trials_completed_session": 2,
            "task_r_plus_cue_anticipatory_lick_trials_session": 1,
            "task_r_minus_cue_trials_completed_session": 2,
            "task_r_minus_cue_anticipatory_lick_trials_session": 1,
            "task_r_plus_omission_trials_completed_session": 1,
            "task_r_plus_omission_anticipatory_lick_trials_session": 0,
            "task_high_r_plus_cue_trials_completed_session": 2,
            "task_medium_r_minus_cue_trials_completed_session": 1,
            "task_low_r_minus_cue_trials_completed_session": 1,
            "task_reward_trains_contacted_session": None,
        }.items():
            self.assertEqual(result[key], value, key)
        self.assertEqual(result["rig"]["session"]["subject_id"], "m7")
        omission = result["recent_trials"][2]
        self.assertEqual((omission["reward_omission"], omission["reward_delivered"],
                          omission["anticipatory_lick"]), (True, False, False))

    def test_totals_are_unknown_after_a_lost_packet_and_repeats_count_once(self):
        result = self.send(trial(1), trial(2), trial(2))
        self.assertEqual(result["task_r_plus_cue_trials_completed_session"], 2)
        result = self.send(trial(4))
        self.assertEqual(result["trial"], 4)
        self.assertIsNone(result["task_r_plus_cue_trials_completed_session"])
        self.assertIsNone(self.send(drop(5))["retrieval_success_count_session"])

    def test_final_status_ends_the_session(self):
        for status, expected in (("COMPLETE", "COMPLETE"), ("INTERRUPTED", "ABORTED"), ("FAILED", "ERROR")):
            result = self.send(drop(1), packet("spout-training", "spout_training_v1", "state", "TRAINING",
                                               {"status": status}))
            self.assertEqual(result["rig"]["session"]["state"], expected)
            self.assertEqual(result["phase"], expected)
            self.assertEqual(result["training_reward_index"], 1)

    def test_seconds_between_drops_do_not_look_like_lost_telemetry(self):
        self.state.update(drop(1), received_at=100.0)
        self.assertEqual(self.state.snapshot(now=112.0)["telemetry_freshness"], "FRESH")
        self.assertEqual(self.state.snapshot(now=131.0)["telemetry_freshness"], "STALE")
        self.state.update({"type": "state", "protocol": "natural-images", "session_id": "n-1",
                           "lifecycle": "RUNNING"}, received_at=200.0)
        snapshot = self.state.snapshot(now=206.0)
        self.assertEqual(snapshot["telemetry_freshness"], "STALE")
        self.assertFalse(snapshot["stimulus_is_last_trial"])

    def test_status_packets_add_bait_and_total_water_but_no_drops(self):
        def status(phase, **values):
            return packet("spout-training", "spout_training_v1", "state", phase, {
                "phase": phase, "bait_drop_count": 2, "bait_drops_licked": 1, "bait_water_limit_ul": 100.0,
                "task_water_ul": 0.0, "bait_water_ul": 10.0, "session_water_ul": 10.0, **values})
        result = self.send(status("BAIT"))
        self.assertEqual((result["phase"], result["trial"]), ("BAIT", None))
        self.assertEqual((result["bait_water_ul_session"], result["total_water_ul_session"]), (10.0, 10.0))
        # A finished drop does not repeat the bait values, so they must stay on the page.
        result = self.send(drop(1), status("TRAINING", task_water_ul=5.0, session_water_ul=15.0), drop(2))
        for key, value in {
            "completed_training_reward_count": 2, "retrieval_success_count_session": 2,
            "completed_bait_reward_count": 2, "bait_contacted_count_session": 1,
            "bait_water_ul_session": 10.0, "total_water_ul_session": 15.0,
        }.items():
            self.assertEqual(result[key], value, key)
        # This session reports all the time, so silence shows after the normal 5 seconds.
        self.assertEqual(self.state.snapshot(now=106.0)["telemetry_freshness"], "STALE")
        other = dict(drop(1), session_id="water-2")
        self.assertIsNone(self.send(other)["bait_water_ul_session"])

    def test_conditioning_shows_test_drops_before_the_first_trial(self):
        result = self.send(packet("reward-conditioning", "v", "state", "PRE", {
            "bait_drop_count": 1, "task_water_ul": 0.0, "bait_water_ul": 5.0, "session_water_ul": 5.0}))
        self.assertTrue(result["new_reward_protocol_behavior_available"])
        self.assertEqual((result["total_water_ul_session"], result["task_water_delivered_ul_session"]), (5.0, 0.0))
        self.assertIsNone(self.send(trial(1))["bait_contacted_count_session"])

    def test_damaged_values_do_not_stop_the_receiver(self):
        for state in ({}, {"training_reward_index": "3"}, {"training_reward_index": 0, "training_water_ul": 5},
                      {"training_reward_index": None, "retrieval_success": "yes"}):
            self.assertTrue(self.state.update(
                packet("spout-training", "spout_training_v1", "trial_complete", "TRAINING", state)))
        self.assertTrue(self.state.update(
            packet("reward-conditioning", "v", "trial_complete", "TASK", {"exposure_level": None})))


if __name__ == "__main__":
    unittest.main()
