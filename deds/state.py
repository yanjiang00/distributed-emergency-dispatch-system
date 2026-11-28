"""Dispatch state machine (M5): fleet of ambulances, dispatch rules, and incident records.

Every node applies the same committed commands in the same order, so apply()
must be deterministic: no clocks, randomness or local I/O. Idle time is tracked
with a deterministic logical clock incremented on every executed command.

Commands (the "command" field of a log entry):
  {"type": "ASSIGN", "request_id", "incident_id", "location", "priority",
   "required_capability"?, "incident_type"?}
      Selects the best available unit deterministically, creates the incident,
      and assigns the unit in one atomic step.
  {"type": "RELEASE", "request_id", "unit_id"}
      Resolves the unit's incident, returns the unit to its base zone, and
      marks it available with the current logical clock as idle_since.
  {"type": "RESET", "request_id"}
      Resets all units to the fresh initial fleet, clears incidents and
      prior request history, and resets the logical clock.
  {"type": "NOOP"}
      Written by a new leader; no effect.

Dispatch rules:
  - Zones: HEL, TAM, TUR (3 units per base zone; #3 is ALS, #1/#2 are BLS).
  - Capability: high priority or required_capability="ALS" requires an ALS unit;
    low/medium priority without ALS requirement can use either ALS or BLS.
  - Ranking: lowest ETA (pure zone distance / fixed speed), then BLS before ALS
    when the call does not need ALS (keeps scarce ALS units free for critical
    calls without making any patient wait longer), then longest idle time
    (smallest idle_since), then unit_id ascending.
  - If no eligible unit is available, the request is rejected.

Results are {"ok": True, ...} or {"ok": False, "error": "..."}. Each request_id
is recorded with its command and result, so a retried request returns the
original result instead of running twice.
"""
from __future__ import annotations

from typing import Dict, Optional

AVAILABLE, BUSY = "AVAILABLE", "BUSY"
ASSIGNED, RESOLVED = "ASSIGNED", "RESOLVED"

ZONES = ("HEL", "TAM", "TUR")
PRIORITIES = ("low", "medium", "high")
CAPABILITIES = ("BLS", "ALS")

# Symmetric zone-to-zone travel distances in km (same-zone dispatch is 5 km).
ZONE_DISTANCES_KM: Dict[str, Dict[str, float]] = {
    "HEL": {"HEL": 5.0, "TAM": 180.0, "TUR": 165.0},
    "TAM": {"HEL": 180.0, "TAM": 5.0, "TUR": 160.0},
    "TUR": {"HEL": 165.0, "TAM": 160.0, "TUR": 5.0},
}
AMBULANCE_SPEED_KMH = 60.0

# Same fleet as the console prototype: 3 ambulances per region, #3 is advanced life support
FLEET = {
    f"{region}-AMB-{k}": {"type": "ALS" if k == 3 else "BLS", "base_zone": region}
    for region in ZONES
    for k in (1, 2, 3)
}


def compute_eta_minutes(from_zone: str, to_zone: str) -> float:
    """Pure-math ETA in minutes between two known zones."""
    distance_km = ZONE_DISTANCES_KM[from_zone][to_zone]
    return round((distance_km / AMBULANCE_SPEED_KMH) * 60.0, 1)


def _required_capability(priority: str, explicit: Optional[str]) -> str:
    if priority == "high" or explicit == "ALS":
        return "ALS"
    return explicit or "BLS"


def _unit_matches_capability(unit_capability: str, required: str) -> bool:
    if required == "ALS":
        return unit_capability == "ALS"
    return True


def _initial_units() -> Dict[str, dict]:
    return {
        uid: {
            "type": info["type"],
            "base_zone": info["base_zone"],
            "zone": info["base_zone"],
            "status": AVAILABLE,
            "incident": None,
            "idle_since": 0,
        }
        for uid, info in FLEET.items()
    }


class StateMachine:
    def __init__(self) -> None:
        self.units: Dict[str, dict] = _initial_units()
        self.incidents: Dict[str, dict] = {}
        # shortcut: request records grow forever; prune or snapshot them once logs get long
        self.requests: Dict[str, dict] = {}
        self._step: int = 0

    def apply(self, command: dict) -> Optional[dict]:
        if command.get("type") == "NOOP":
            return None
        request_id = command.get("request_id")
        if not request_id:
            return {"ok": False, "error": "missing request_id"}
        previous = self.requests.get(request_id)
        if previous is not None:
            if previous["command"] == command:
                return previous["result"]
            return {"ok": False, "error": f"request_id {request_id} was already used for a different command"}
        self._step += 1
        result = self._execute(command)
        self.requests[request_id] = {"command": command, "result": result}
        return result

    def _execute(self, cmd: dict) -> dict:
        cmd_type = cmd.get("type")

        if cmd_type == "ASSIGN":
            return self._assign(cmd)

        if cmd_type == "RELEASE":
            return self._release(cmd)

        if cmd_type == "RESET":
            return self._reset()

        return {"ok": False, "error": f"unknown command type {cmd_type}"}

    def _assign(self, cmd: dict) -> dict:
        incident_id = cmd.get("incident_id")
        if not incident_id:
            return {"ok": False, "error": "missing incident_id"}
        if incident_id in self.incidents:
            return {"ok": False, "error": f"incident {incident_id} already exists"}

        zone = cmd.get("location")
        if zone not in ZONES:
            return {"ok": False, "error": f"unknown location zone {zone}; expected one of {list(ZONES)}"}

        priority = cmd.get("priority")
        if priority not in PRIORITIES:
            return {"ok": False, "error": f"invalid priority {priority}; expected one of {list(PRIORITIES)}"}

        explicit_cap = cmd.get("required_capability")
        if explicit_cap is not None and explicit_cap not in CAPABILITIES:
            return {
                "ok": False,
                "error": f"invalid required_capability {explicit_cap}; expected one of {list(CAPABILITIES)}",
            }

        needed_cap = _required_capability(priority, explicit_cap)

        candidates = []
        for uid, unit in self.units.items():
            if unit["status"] != AVAILABLE:
                continue
            if not _unit_matches_capability(unit["type"], needed_cap):
                continue
            eta = compute_eta_minutes(unit["zone"], zone)
            # Sending ALS to a call that does not need it ties up a scarce unit;
            # placed after ETA so no patient waits longer just to save an ALS unit
            wastes_als = unit["type"] == "ALS" and needed_cap != "ALS"
            candidates.append((eta, wastes_als, unit["idle_since"], uid))

        if not candidates:
            return {
                "ok": False,
                "error": f"no available unit matching priority={priority} capability={needed_cap} for zone {zone}",
            }

        eta, _, idle_since, chosen_id = min(candidates)
        unit = self.units[chosen_id]
        reason = (
            f"selected {chosen_id} ({unit['type']}, from {unit['zone']}, "
            f"eta={eta}min, idle_since={idle_since}) for zone={zone} priority={priority}"
        )

        # Validation passed: both sides of the assignment change together
        self.incidents[incident_id] = {
            "location": zone,
            "priority": priority,
            "required_capability": needed_cap,
            "incident_type": cmd.get("incident_type"),
            "unit": chosen_id,
            "eta_minutes": eta,
            "reason": reason,
            "status": ASSIGNED,
        }
        unit["status"] = BUSY
        unit["incident"] = incident_id
        unit["zone"] = zone
        return {"ok": True, "unit_id": chosen_id, "eta_minutes": eta, "reason": reason}

    def _release(self, cmd: dict) -> dict:
        unit_id = cmd.get("unit_id")
        unit = self.units.get(unit_id)
        if unit is None:
            return {"ok": False, "error": f"unknown unit {unit_id}"}
        if unit["status"] != BUSY:
            return {"ok": False, "error": f"{unit_id} is not assigned"}
        self.incidents[unit["incident"]]["status"] = RESOLVED
        unit["status"] = AVAILABLE
        unit["incident"] = None
        unit["zone"] = unit["base_zone"]
        unit["idle_since"] = self._step
        return {"ok": True, "unit_id": unit_id, "returned_to": unit["base_zone"]}

    def _reset(self) -> dict:
        cleared_incidents = len(self.incidents)
        released_units = [uid for uid, u in self.units.items() if u["status"] == BUSY]
        self.units = _initial_units()
        self.incidents = {}
        self._step = 0
        self.requests = {}
        return {
            "ok": True,
            "reset": True,
            "cleared_incidents": cleared_incidents,
            "released_units": released_units,
        }

    def snapshot(self) -> dict:
        return {"units": self.units, "incidents": self.incidents}
