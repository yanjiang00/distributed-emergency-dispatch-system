from deds.state import FLEET, StateMachine, compute_eta_minutes


def assign(rid, inc, location="HEL", priority="low", required_capability=None, incident_type=None):
    return {
        "type": "ASSIGN",
        "request_id": rid,
        "incident_id": inc,
        "location": location,
        "priority": priority,
        "required_capability": required_capability,
        "incident_type": incident_type,
    }


def release(rid, unit):
    return {"type": "RELEASE", "request_id": rid, "unit_id": unit}


def test_fleet_has_nine_available_units_with_zones():
    sm = StateMachine()
    assert len(FLEET) == 9
    assert all(u["status"] == "AVAILABLE" for u in sm.units.values())
    assert all(u["zone"] == u["base_zone"] for u in sm.units.values())
    assert all(u["idle_since"] == 0 for u in sm.units.values())
    assert sm.units["HEL-AMB-3"]["type"] == "ALS"
    assert sm.units["HEL-AMB-1"]["type"] == "BLS"


def test_selects_nearest_zone_and_falls_back_to_next_closest():
    sm = StateMachine()
    # All 3 HEL units are in HEL (eta 5 min); tie-break by unit_id -> HEL-AMB-1, 2, 3
    r1 = sm.apply(assign("r1", "INC-1", location="HEL", priority="low"))
    r2 = sm.apply(assign("r2", "INC-2", location="HEL", priority="low"))
    r3 = sm.apply(assign("r3", "INC-3", location="HEL", priority="low"))
    assert [r1["unit_id"], r2["unit_id"], r3["unit_id"]] == ["HEL-AMB-1", "HEL-AMB-2", "HEL-AMB-3"]
    assert r1["eta_minutes"] == compute_eta_minutes("HEL", "HEL")
    assert "HEL-AMB-1" in r1["reason"]

    # Next HEL incident must pull from TUR (165 km) before TAM (180 km)
    r4 = sm.apply(assign("r4", "INC-4", location="HEL", priority="low"))
    assert r4["ok"] is True
    assert r4["unit_id"] == "TUR-AMB-1"
    assert r4["eta_minutes"] == compute_eta_minutes("TUR", "HEL")
    assert sm.units["TUR-AMB-1"]["zone"] == "HEL"


def test_capability_matching_for_high_priority_and_explicit_als():
    sm = StateMachine()
    # High priority in TAM must select TAM-AMB-3 (ALS), skipping TAM-AMB-1/2 (BLS)
    r1 = sm.apply(assign("r1", "INC-1", location="TAM", priority="high", incident_type="Cardiac arrest"))
    assert r1["ok"] is True and r1["unit_id"] == "TAM-AMB-3"

    # Next high priority in TAM picks closest remaining ALS: TUR-AMB-3 (160 km < HEL 180 km)
    r2 = sm.apply(assign("r2", "INC-2", location="TAM", priority="high"))
    assert r2["ok"] is True and r2["unit_id"] == "TUR-AMB-3"

    # Explicit required_capability="ALS" on low priority selects last ALS (HEL-AMB-3)
    r3 = sm.apply(assign("r3", "INC-3", location="HEL", priority="low", required_capability="ALS"))
    assert r3["ok"] is True and r3["unit_id"] == "HEL-AMB-3"

    # No ALS left -> high priority rejected even though 6 BLS units are still free
    r4 = sm.apply(assign("r4", "INC-4", location="HEL", priority="high"))
    assert r4["ok"] is False and "no available unit" in r4["error"]
    assert "INC-4" not in sm.incidents


def test_idle_time_tie_breaking_and_return_to_base_on_release():
    sm = StateMachine()
    # Dispatch HEL-AMB-1 and release it so its idle_since becomes > 0
    r1 = sm.apply(assign("r1", "INC-1", location="HEL", priority="low"))
    assert r1["unit_id"] == "HEL-AMB-1"
    rel = sm.apply(release("r2", "HEL-AMB-1"))
    assert rel == {"ok": True, "unit_id": "HEL-AMB-1", "returned_to": "HEL"}
    assert sm.units["HEL-AMB-1"]["status"] == "AVAILABLE"
    assert sm.units["HEL-AMB-1"]["zone"] == "HEL"
    assert sm.units["HEL-AMB-1"]["idle_since"] > 0
    assert sm.incidents["INC-1"]["status"] == "RESOLVED"

    # Next HEL low-priority incident should prefer HEL-AMB-2 (idle_since=0) over HEL-AMB-1 (recently released)
    r3 = sm.apply(assign("r3", "INC-2", location="HEL", priority="low"))
    assert r3["unit_id"] == "HEL-AMB-2"

    # Next one picks the remaining BLS HEL-AMB-1; the ALS HEL-AMB-3 is kept back
    r4 = sm.apply(assign("r4", "INC-3", location="HEL", priority="low"))
    assert r4["unit_id"] == "HEL-AMB-1"
    # Only the local ALS is left: it goes, rather than a BLS from another zone
    r5 = sm.apply(assign("r5", "INC-4", location="HEL", priority="low"))
    assert r5["unit_id"] == "HEL-AMB-3"


def test_low_priority_call_does_not_take_als_from_a_later_critical_call():
    sm = StateMachine()
    # The ALS serves a critical call and returns to base early
    assert sm.apply(assign("r1", "INC-1", location="HEL", priority="high"))["unit_id"] == "HEL-AMB-3"
    sm.apply(release("r2", "HEL-AMB-3"))
    sm.apply(assign("r3", "INC-2", location="HEL", priority="low"))  # HEL-AMB-1
    sm.apply(assign("r4", "INC-3", location="HEL", priority="low"))  # HEL-AMB-2
    sm.apply(release("r5", "HEL-AMB-1"))
    # HEL-AMB-3 (ALS) has been idle longer than HEL-AMB-1 (BLS), but the BLS takes the low call
    assert sm.apply(assign("r6", "INC-4", location="HEL", priority="low"))["unit_id"] == "HEL-AMB-1"
    # so the critical call still gets the local ALS instead of one from another zone
    high = sm.apply(assign("r7", "INC-5", location="HEL", priority="high"))
    assert high["unit_id"] == "HEL-AMB-3"
    assert high["eta_minutes"] == compute_eta_minutes("HEL", "HEL")


def test_release_returns_cross_zone_unit_to_base_and_rejects_invalid_transitions():
    sm = StateMachine()
    # Occupy all HEL units so TUR-AMB-1 is dispatched to HEL
    for i in range(1, 4):
        sm.apply(assign(f"h{i}", f"INC-H{i}", location="HEL", priority="low"))
    cross = sm.apply(assign("c1", "INC-CROSS", location="HEL", priority="low"))
    assert cross["unit_id"] == "TUR-AMB-1"
    assert sm.units["TUR-AMB-1"]["zone"] == "HEL"

    rel = sm.apply(release("rel1", "TUR-AMB-1"))
    assert rel == {"ok": True, "unit_id": "TUR-AMB-1", "returned_to": "TUR"}
    assert sm.units["TUR-AMB-1"]["zone"] == "TUR"
    assert sm.apply(release("rel2", "TUR-AMB-1"))["ok"] is False  # already available
    assert sm.apply(assign("dup", "INC-CROSS", location="TUR", priority="low"))["ok"] is False  # incident ID reused


def test_retry_returns_original_result_without_second_effect():
    sm = StateMachine()
    first = sm.apply(assign("r1", "INC-1", location="TUR", priority="low"))
    assert first["ok"] is True and first["unit_id"] == "TUR-AMB-1"
    sm.apply(release("r2", "TUR-AMB-1"))
    # A late retry of r1 must return the original result without re-assigning the unit
    assert sm.apply(assign("r1", "INC-1", location="TUR", priority="low")) == first
    assert sm.units["TUR-AMB-1"]["status"] == "AVAILABLE"
    # Same ID, different contents
    assert sm.apply(assign("r1", "INC-9", location="HEL", priority="low"))["ok"] is False
    assert sm.units["HEL-AMB-1"]["status"] == "AVAILABLE"


def test_rejections_are_recorded_and_replayed():
    sm = StateMachine()
    sm.apply(assign("r1", "INC-1", location="HEL", priority="high"))
    sm.apply(assign("r2", "INC-2", location="TAM", priority="high"))
    sm.apply(assign("r3", "INC-3", location="TUR", priority="high"))
    first = sm.apply(assign("r4", "INC-4", location="HEL", priority="high"))
    assert first["ok"] is False
    sm.apply(release("r5", "HEL-AMB-3"))
    # An ALS unit is free now, but r4 was rejected once and stays rejected
    assert sm.apply(assign("r4", "INC-4", location="HEL", priority="high")) == first


def test_invalid_commands_rejected_without_raising():
    sm = StateMachine()
    assert sm.apply({"type": "NOOP"}) is None
    assert sm.apply({"request_id": "missing-type"})["ok"] is False
    assert sm.apply({"type": "ASSIGN", "incident_id": "INC-1", "location": "HEL", "priority": "low"})["ok"] is False
    assert sm.apply(assign("r1", "INC-1", location="OULU", priority="low"))["ok"] is False
    assert sm.apply(assign("r2", "INC-2", location="HEL", priority="urgent"))["ok"] is False
    assert sm.apply(assign("r3", "INC-3", location="HEL", priority="low", required_capability="HELI"))["ok"] is False
    assert sm.apply(release("r4", "NOPE"))["ok"] is False
    assert sm.apply({"type": "FLY", "request_id": "r5", "unit_id": "HEL-AMB-1"})["ok"] is False
    assert all(u["status"] == "AVAILABLE" for u in sm.units.values())


def test_replay_is_deterministic():
    log = [
        assign("r1", "INC-1", location="HEL", priority="low"),
        assign("r2", "INC-2", location="HEL", priority="high"),
        {"type": "NOOP"},
        release("r3", "HEL-AMB-1"),
        assign("r1", "INC-1", location="HEL", priority="low"),
        assign("r4", "INC-3", location="HEL", priority="low"),
        assign("r5", "INC-4", location="TUR", priority="medium"),
    ]
    a, b = StateMachine(), StateMachine()
    assert [a.apply(c) for c in log] == [b.apply(c) for c in log]
    assert a.snapshot() == b.snapshot() and a.requests == b.requests


def test_reset_clears_incidents_units_and_request_ids_and_allows_reuse():
    sm = StateMachine()
    r1 = sm.apply(assign("r1", "INC-1", location="HEL", priority="low"))
    r2 = sm.apply(assign("r2", "INC-2", location="TAM", priority="high"))
    assert r1["ok"] is True and r2["ok"] is True
    sm.apply(release("r3", r1["unit_id"]))

    res = sm.apply({"type": "RESET", "request_id": "rst-1"})
    assert res == {
        "ok": True,
        "reset": True,
        "cleared_incidents": 2,
        "released_units": [r2["unit_id"]],
    }
    assert sm.incidents == {}
    assert sm._step == 0
    assert list(sm.requests.keys()) == ["rst-1"]
    for uid, unit in sm.units.items():
        assert unit["status"] == "AVAILABLE"
        assert unit["zone"] == unit["base_zone"]
        assert unit["incident"] is None
        assert unit["idle_since"] == 0

    # Old incident_id and old request_id can both be reused after RESET
    reused = sm.apply(assign("r1", "INC-1", location="HEL", priority="low"))
    assert reused["ok"] is True
    assert reused["unit_id"] == "HEL-AMB-1"


def test_reset_idempotency_and_request_id_conflict():
    sm = StateMachine()
    sm.apply(assign("r1", "INC-1", location="TUR", priority="low"))
    first_reset = sm.apply({"type": "RESET", "request_id": "rst-1"})
    assert first_reset == {
        "ok": True,
        "reset": True,
        "cleared_incidents": 1,
        "released_units": ["TUR-AMB-1"],
    }

    # New dispatch after reset
    after = sm.apply(assign("r2", "INC-2", location="HEL", priority="low"))
    assert after["ok"] is True

    # Replaying the exact same RESET request_id returns stored result without re-resetting
    replay = sm.apply({"type": "RESET", "request_id": "rst-1"})
    assert replay == first_reset
    assert "INC-2" in sm.incidents
    assert sm.units[after["unit_id"]]["status"] == "BUSY"

    # Reusing the RESET request_id with a different command returns a conflict error
    conflict = sm.apply(assign("rst-1", "INC-3", location="HEL", priority="low"))
    assert conflict["ok"] is False
    assert "already used" in conflict["error"]
    assert "INC-3" not in sm.incidents

    # RESET without request_id is rejected
    assert sm.apply({"type": "RESET"})["ok"] is False
