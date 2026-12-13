from __future__ import annotations

import pytest
from fastapi.testclient import TestClient


@pytest.fixture(autouse=True)
def isolate_settings(monkeypatch):
    """這台電腦的 .env 可能設了正式的備份另存位置；測試不可以寫進去或清理它。"""
    monkeypatch.setenv("FLOWFOLIO_BACKUP_COPY_DIR", "")
    monkeypatch.setenv("FLOWFOLIO_BACKUP_KEEP_DAYS", "14")


@pytest.fixture
def client(tmp_path, monkeypatch):
    data_dir = tmp_path / "data"
    monkeypatch.setenv("FLOWFOLIO_DATA_DIR", str(data_dir))
    from app.core.config import get_settings
    from app.db.session import get_engine

    get_settings.cache_clear()
    get_engine.cache_clear()
    from app.main import create_app

    with TestClient(create_app()) as test_client:
        yield test_client
    get_engine.cache_clear()
    get_settings.cache_clear()
