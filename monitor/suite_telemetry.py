"""Read the water-session telemetry of rpi_vstim into the dashboard's flat field names.

The suite reports spout training and reward conditioning with one packet per finished drop
or trial, and nests the values under `protocol_state`. It sends no totals of results. They
are derived here only while every drop or trial since the first has been received; after a
lost packet or a monitor restart they are None, so the dashboard never shows a wrong count.

Sessions launched by the monitor also send a status packet twice a second, with the bait count
and the water totals. In sessions started in a terminal, those stay unknown.
"""

SPOUT_TRAINING = "spout-training"
REWARD_CONDITIONING = "reward-conditioning"
# Drops are 8-12 s apart by default, so silence for a few seconds is normal here.
STALE_AFTER_SEC = 30.0

# Dashboard field: the suite's name for it in a status packet.
_STATUS_FIELDS = {
    "completed_bait_reward_count": "bait_drop_count", "bait_contacted_count_session": "bait_drops_licked",
    "bait_water_ul_session": "bait_water_ul", "total_water_ul_session": "session_water_ul",
    "manual_bait_max_water_ul": "bait_water_limit_ul",
}
_FINAL_STATES = {"COMPLETE": "COMPLETE", "INTERRUPTED": "ABORTED", "FAILED": "ERROR"}


def _number(value):
    return value if type(value) in (int, float) else None


def _flag(value):
    """The suite sends some yes/no values as 0 and 1."""
    return bool(value) if type(value) in (bool, int) else None


class WaterSession:
    """Flattens one session's packets and remembers its results for the totals."""

    def __init__(self):
        self._session_id = None
        self._results = {}
        self._status = {}

    @property
    def sends_status(self):
        """Whether this session reports all the time, so that a few silent seconds mean trouble."""
        return bool(self._status)

    def flatten(self, packet):
        """Return the packet with flat fields added, or None if it is not a water session."""
        protocol, nested = packet.get("protocol"), packet.get("protocol_state")
        if protocol not in (SPOUT_TRAINING, REWARD_CONDITIONING) or not isinstance(nested, dict):
            return None
        if packet.get("session_id") != self._session_id:
            self._session_id = packet.get("session_id")
            self._results = {}
            self._status = {}
        # The suite's lifecycle is the session phase (BAIT, TRAINING, TASK...); only the last
        # packet carries a status.
        final = _FINAL_STATES.get(nested.get("status"))
        flat = dict(packet, lifecycle=final or "RUNNING")
        if final:
            flat["phase"] = final
        if packet["type"] == "trial_complete":
            flat.update(self._spout(nested) if protocol == SPOUT_TRAINING else self._reward(nested))
        elif "bait_drop_count" in nested:
            self._status = {name: _number(nested.get(key)) for name, key in _STATUS_FIELDS.items()}
            if "task_water_ul" in nested:
                flat["task_water_delivered_ul_session"] = _number(nested["task_water_ul"])
        # A drop or trial packet does not repeat these, and must not reset them to unknown.
        flat.update(self._status)
        return flat

    def _remember(self, number, result):
        """Store one result; return all of them if none since the first is missing."""
        if type(number) is not int or number < 1:
            return None
        self._results[number] = result
        return list(self._results.values()) if len(self._results) == max(self._results) else None

    def _spout(self, nested):
        index = nested.get("training_reward_index")
        retrieved = _flag(nested.get("retrieval_success"))
        results = self._remember(index, retrieved)
        water = _number(nested.get("training_water_ul"))
        successes = None if results is None else sum(value is True for value in results)
        flat = {key: nested.get(key) for key in (
            "training_reward_index", "maximum_training_rewards", "recent_20_success_count",
            "recent_20_success_fraction", "criterion_evaluable", "training_passed")}
        flat.update({
            "trial": index, "total_trials": nested.get("maximum_training_rewards"),
            "reward_contacted": retrieved,
            # Drops are numbered from 1 and only reported once finished, so the index is the count.
            "attempted_training_reward_count": index, "completed_training_reward_count": index,
            "retrieval_success_count_session": successes,
            "retrieval_failure_count_session": None if results is None else len(results) - successes,
            "training_pass_reward_index": index if nested.get("training_passed") is True else None,
            "task_water_delivered_ul_session": water,
            "reward_volume_ul": water / index if water is not None and type(index) is int and index else None,
            # Not reported by the suite: unknown, not zero.
            "completed_bait_reward_count": None, "bait_contacted_count_session": None,
        })
        return flat

    def _reward(self, nested):
        number = nested.get("trial_number")
        eligible = _flag(nested.get("reward_eligible"))
        licked = _flag(nested.get("anticipatory_lick_0_to_1p0"))
        scheduled = _flag(nested.get("reward_scheduled"))
        omitted = _flag(nested.get("reward_omission_scheduled"))
        level = str(nested.get("exposure_level")).lower()
        flat = {
            "trial": number, "total_trials": nested.get("total_trials"),
            "block": nested.get("block_number"), "image": nested.get("image_filename"),
            "stimulus_role": nested.get("image_role"),
            "contingency_phase": nested.get("contingency_phase"),
            "exposure_level": nested.get("exposure_level"),
            "reward_eligible": eligible, "reward_scheduled": scheduled, "reward_omission": omitted,
            # The suite only reports a trial after checking that a scheduled reward was delivered.
            "reward_delivered": scheduled, "anticipatory_lick": licked,
            "task_water_delivered_ul_session": _number(nested.get("task_reward_water_ul")),
            # The picture belongs to the trial that just ended, not to what is on screen now.
            "stimulus_is_last_trial": True,
            "session": {"subject_id": nested.get("mouse_id")},
            # Not reported by the suite: unknown, not zero.
            "task_reward_trains_verified_session": None, "task_reward_trains_contacted_session": None,
        }
        results = self._remember(number, (eligible, omitted, level, licked))
        for name, matches in (
            ("r_plus_cue", lambda plus, _omitted, _level: plus is True),
            ("r_minus_cue", lambda plus, _omitted, _level: plus is False),
            ("r_plus_omission", lambda plus, omit, _level: plus is True and omit is True),
            ("high_r_plus_cue", lambda plus, _omitted, at: plus is True and at == "high"),
            ("high_r_minus_cue", lambda plus, _omitted, at: plus is False and at == "high"),
            ("medium_r_plus_cue", lambda plus, _omitted, at: plus is True and at == "medium"),
            ("medium_r_minus_cue", lambda plus, _omitted, at: plus is False and at == "medium"),
            ("low_r_minus_cue", lambda plus, _omitted, at: plus is False and at == "low"),
        ):
            group = None if results is None else [row for row in results if matches(*row[:3])]
            flat[f"task_{name}_trials_completed_session"] = None if group is None else len(group)
            flat[f"task_{name}_anticipatory_lick_trials_session"] = (
                None if group is None else sum(row[3] is True for row in group))
        return flat
