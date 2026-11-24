from deds.state import FLEET, StateMachine


def assign(rid, unit, inc):
    return {"type": "ASSIGN", "request_id": rid, "unit_id": unit, "incident_id": inc,
            "incident_type": "Cardiac arrest", "location": "Kallio, Helsinki"}


def release(rid, unit):
    return {"type": "RELEASE", "request_id": rid, "unit_id": unit}


def test_fleet_has_nine_available_units():
    sm = StateMachine()
    assert len(FLEET) == 9
    assert all(u["status"] == "AVAILABLE" for u in sm.units.values())


def test_assign_then_conflicting_assign_rejected():
    sm = StateMachine()
    assert sm.apply(assign("r1", "HEL-AMB-1", "INC-1")) == {"ok": True}
    second = sm.apply(assign("r2", "HEL-AMB-1", "INC-2"))
    assert second["ok"] is False and "INC-1" in second["error"]
    assert sm.units["HEL-AMB-1"] == {"type": "BLS", "status": "BUSY", "incident": "INC-1"}
    assert sm.incidents["INC-1"]["unit"] == "HEL-AMB-1"
    assert "INC-2" not in sm.incidents


def test_release_resolves_incident_and_frees_unit():
    sm = StateMachine()
    sm.apply(assign("r1", "TAM-AMB-3", "INC-1"))
    assert sm.apply(release("r2", "TAM-AMB-3")) == {"ok": True}
    assert sm.units["TAM-AMB-3"]["status"] == "AVAILABLE"
    assert sm.incidents["INC-1"]["status"] == "RESOLVED"
    assert sm.apply(release("r3", "TAM-AMB-3"))["ok"] is False  # already available
    assert sm.apply(assign("r4", "TAM-AMB-3", "INC-1"))["ok"] is False  # incident IDs are never reused


def test_retry_returns_original_result_without_second_effect():
    sm = StateMachine()
    sm.apply(assign("r1", "TUR-AMB-1", "INC-1"))
    sm.apply(release("r2", "TUR-AMB-1"))
    # A late retry of r1 must not re-assign the unit
    assert sm.apply(assign("r1", "TUR-AMB-1", "INC-1")) == {"ok": True}
    assert sm.units["TUR-AMB-1"]["status"] == "AVAILABLE"
    # Same ID, different contents
    assert sm.apply(assign("r1", "TUR-AMB-2", "INC-9"))["ok"] is False
    assert sm.units["TUR-AMB-2"]["status"] == "AVAILABLE"


def test_rejections_are_recorded_and_replayed():
    sm = StateMachine()
    sm.apply(assign("r1", "HEL-AMB-2", "INC-1"))
    first = sm.apply(assign("r2", "HEL-AMB-2", "INC-2"))
    sm.apply(release("r3", "HEL-AMB-2"))
    # Unit is free now, but r2 was rejected once and stays rejected
    assert sm.apply(assign("r2", "HEL-AMB-2", "INC-2")) == first


def test_invalid_commands_rejected():
    sm = StateMachine()
    assert sm.apply({"type": "NOOP"}) is None
    assert sm.apply(assign("r1", "NOPE", "INC-1"))["ok"] is False
    assert sm.apply({"type": "ASSIGN", "unit_id": "HEL-AMB-1", "incident_id": "INC-1"})["ok"] is False
    assert sm.apply({"type": "FLY", "request_id": "r2", "unit_id": "HEL-AMB-1"})["ok"] is False
    assert all(u["status"] == "AVAILABLE" for u in sm.units.values())


def test_replay_is_deterministic():
    log = [assign("r1", "HEL-AMB-1", "INC-1"), assign("r2", "HEL-AMB-1", "INC-2"), {"type": "NOOP"},
           release("r3", "HEL-AMB-1"), assign("r2", "HEL-AMB-1", "INC-2"), assign("r4", "TUR-AMB-3", "INC-3")]
    a, b = StateMachine(), StateMachine()
    assert [a.apply(c) for c in log] == [b.apply(c) for c in log]
    assert a.snapshot() == b.snapshot() and a.requests == b.requests
