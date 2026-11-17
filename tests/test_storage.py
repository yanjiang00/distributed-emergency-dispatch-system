from pathlib import Path
from deds.storage import MetadataStorage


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
