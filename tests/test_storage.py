from pathlib import Path
from deds.storage import LogEntry, MetadataStorage, WALStorage


def test_metadata_storage_default(tmp_path: Path):
    storage = MetadataStorage(tmp_path, "helsinki")
    term, voted_for = storage.load()
    assert term == 0
    assert voted_for is None


def test_metadata_storage_save_and_reload(tmp_path: Path):
    storage = MetadataStorage(tmp_path, "helsinki")
    storage.save(current_term=3, voted_for="tampere")

    # Reload using a new instance pointing to same file
    new_storage = MetadataStorage(tmp_path, "helsinki")
    term, voted_for = new_storage.load()
    assert term == 3
    assert voted_for == "tampere"


def test_metadata_storage_overwrite(tmp_path: Path):
    storage = MetadataStorage(tmp_path, "turku")
    storage.save(1, "turku")
    storage.save(2, None)

    term, voted_for = storage.load()
    assert term == 2
    assert voted_for is None


def test_wal_storage_empty_default(tmp_path: Path):
    wal = WALStorage(tmp_path, "helsinki")
    entries = wal.load()
    assert entries == []


def test_wal_storage_append_and_load(tmp_path: Path):
    wal = WALStorage(tmp_path, "helsinki")
    e1 = LogEntry(index=1, term=1, command={"type": "NOOP"})
    e2 = LogEntry(index=2, term=1, command={"type": "ASSIGN", "unit": "HEL-AMB-1"})
    wal.append([e1, e2])

    reloaded = WALStorage(tmp_path, "helsinki").load()
    assert len(reloaded) == 2
    assert reloaded[0] == e1
    assert reloaded[1] == e2


def test_wal_storage_rewrite_truncation(tmp_path: Path):
    wal = WALStorage(tmp_path, "tampere")
    e1 = LogEntry(index=1, term=1, command={"type": "NOOP"})
    e2_conflict = LogEntry(index=2, term=1, command={"type": "ASSIGN", "unit": "TAM-AMB-1"})
    wal.append([e1, e2_conflict])

    # Rewrite with new entry replacing conflict
    e2_new = LogEntry(index=2, term=2, command={"type": "ASSIGN", "unit": "HEL-AMB-2"})
    wal.rewrite([e1, e2_new])

    reloaded = wal.load()
    assert len(reloaded) == 2
    assert reloaded[1].term == 2
    assert reloaded[1].command["unit"] == "HEL-AMB-2"


def test_wal_storage_handles_corrupted_trailing_line(tmp_path: Path):
    wal = WALStorage(tmp_path, "turku")
    e1 = LogEntry(index=1, term=1, command={"type": "NOOP"})
    wal.append([e1])

    # Simulate incomplete line written before sudden power cut / crash
    with open(wal.filepath, "a") as f:
        f.write('{"index": 2, "term": 1, "comma\n')

    # Replay should safely parse valid entries and skip partial line
    reloaded = wal.load()
    assert len(reloaded) == 1
    assert reloaded[0] == e1
