"""Dispatch state machine (M5): fleet of ambulances and incident records.

Every node applies the same committed commands in the same order, so apply()
must be deterministic: no clocks, randomness or local I/O.

Commands (the "command" field of a log entry):
  {"type": "ASSIGN", "request_id", "unit_id", "incident_id", "incident_type", "location"}
      Creates the incident and assigns the unit to it in one step.
  {"type": "RELEASE", "request_id", "unit_id"}
      Resolves the unit's incident and makes the unit available again.
  {"type": "NOOP"}
      Written by a new leader; no effect.

Results are {"ok": True} or {"ok": False, "error": "..."}. Each request_id is
recorded with its command and result, so a retried request returns the
original result instead of running twice.
"""
from __future__ import annotations

from typing import Dict, Optional

AVAILABLE, BUSY = "AVAILABLE", "BUSY"
ASSIGNED, RESOLVED = "ASSIGNED", "RESOLVED"

# Same fleet as the console prototype: 3 ambulances per region, #3 is advanced life support
FLEET = {
    f"{region}-AMB-{k}": "ALS" if k == 3 else "BLS"
    for region in ("HEL", "TAM", "TUR")
    for k in (1, 2, 3)
}


class StateMachine:
    def __init__(self) -> None:
        self.units: Dict[str, dict] = {uid: {"type": t, "status": AVAILABLE, "incident": None} for uid, t in FLEET.items()}
        self.incidents: Dict[str, dict] = {}
        # shortcut: request records grow forever; prune or snapshot them once logs get long
        self.requests: Dict[str, dict] = {}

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
        result = self._execute(command)
        self.requests[request_id] = {"command": command, "result": result}
        return result

    def _execute(self, cmd: dict) -> dict:
        unit = self.units.get(cmd.get("unit_id"))
        if unit is None:
            return {"ok": False, "error": f"unknown unit {cmd.get('unit_id')}"}

        if cmd["type"] == "ASSIGN":
            incident_id = cmd.get("incident_id")
            if not incident_id:
                return {"ok": False, "error": "missing incident_id"}
            if incident_id in self.incidents:
                return {"ok": False, "error": f"incident {incident_id} already exists"}
            if unit["status"] != AVAILABLE:
                return {"ok": False, "error": f"{cmd['unit_id']} already assigned to {unit['incident']}"}
            # Validation passed: both sides of the assignment change together
            self.incidents[incident_id] = {
                "type": cmd.get("incident_type"),
                "location": cmd.get("location"),
                "unit": cmd["unit_id"],
                "status": ASSIGNED,
            }
            unit["status"], unit["incident"] = BUSY, incident_id
            return {"ok": True}

        if cmd["type"] == "RELEASE":
            if unit["status"] != BUSY:
                return {"ok": False, "error": f"{cmd['unit_id']} is not assigned"}
            self.incidents[unit["incident"]]["status"] = RESOLVED
            unit["status"], unit["incident"] = AVAILABLE, None
            return {"ok": True}

        return {"ok": False, "error": f"unknown command type {cmd.get('type')}"}

    def snapshot(self) -> dict:
        return {"units": self.units, "incidents": self.incidents}
