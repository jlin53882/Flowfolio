"""Windows 腳本：在暫存專案裡執行，用假的 tailscale，不碰真的 Funnel、排程或正式服務。"""

from __future__ import annotations

import json
import os
import shutil
import socket
import sqlite3
import subprocess
import sys
import threading
from contextlib import closing
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

import pytest

pytestmark = pytest.mark.skipif(sys.platform != "win32", reason="只在 Windows 執行")

SCRIPTS = Path(__file__).resolve().parents[2] / "scripts" / "windows"

# 假的 tailscale：入口存在 funnel.json，每次呼叫記在 calls.txt。
FAKE_TAILSCALE = """
import json, pathlib, sys
here = pathlib.Path(__file__).parent
store = here / "funnel.json"
args = sys.argv[1:]
with (here / "calls.txt").open("a") as calls:
    calls.write(" ".join(args) + "\\n")
if (here / "broken").exists():
    sys.exit("tailscaled is not running")
if (here / "readonly").exists() and args[:1] == ["funnel"] and args[1] != "status":
    sys.exit("cannot change the configuration")
config = json.loads(store.read_text())
print("a harmless warning", file=sys.stderr)
if args[:1] == ["ip"]:
    print("100.64.0.1")
elif args[:2] == ["funnel", "status"]:
    print(json.dumps(config))
elif args[:1] == ["funnel"]:
    port = next(a for a in args if a.startswith("--https=")).split("=")[1]
    name = "localhost:" + port
    if args[-1] == "off":
        for section in ("Web", "AllowFunnel"):
            config.get(section, {}).pop(name, None)
    else:
        web = {"Handlers": {"/": {"Proxy": "http://127.0.0.1:" + args[-1]}}}
        config.setdefault("Web", {})[name] = web
        config.setdefault("AllowFunnel", {})[name] = True
    store.write_text(json.dumps(config))
"""


def entry(port: int, path: str = "/") -> dict:
    return {"Handlers": {path: {"Proxy": f"http://127.0.0.1:{port}"}}}


class Project:
    def __init__(self, root: Path, port: int):
        self.root, self.port = root, port
        self.bin = root / "bin"
        self.reports = root / "reports"
        shutil.copytree(SCRIPTS, root / "scripts" / "windows")
        self.bin.mkdir()
        (self.bin / "fake.py").write_text(FAKE_TAILSCALE)
        (self.bin / "tailscale.cmd").write_text(f'@"{sys.executable}" "%~dp0fake.py" %*\n')
        self.configure(8443)
        self.funnel({})

    def configure(self, funnel_port: int) -> None:
        env = f"FLOWFOLIO_PORT={self.port}\nFLOWFOLIO_FUNNEL_PORT={funnel_port}\n"
        (self.root / ".env").write_text(env)

    def funnel(self, web: dict) -> None:
        config = {"Web": web, "AllowFunnel": {name: True for name in web}} if web else {}
        (self.bin / "funnel.json").write_text(json.dumps(config))

    def public(self) -> dict[str, int]:
        web = json.loads((self.bin / "funnel.json").read_text()).get("Web", {})
        return {
            name: int(row["Handlers"]["/"]["Proxy"].rsplit(":", 1)[1]) for name, row in web.items()
        }

    def state(self, funnel_port: int, local_port: int) -> None:
        self.reports.mkdir(exist_ok=True)
        body = {"FunnelPort": funnel_port, "LocalPort": local_port}
        (self.reports / "flowfolio-funnel-state.json").write_text(json.dumps(body))

    def run(self, script: str, *args: str) -> subprocess.CompletedProcess:
        path = self.root / "scripts" / "windows" / script
        return self.powershell("-File", str(path), *args)

    def powershell(self, *args: str) -> subprocess.CompletedProcess:
        # 正式環境的 FLOWFOLIO_* 不可帶進測試。
        env = {k: v for k, v in os.environ.items() if "FLOWFOLIO" not in k.upper()}
        env["PATH"] = f"{self.bin}{os.pathsep}{env['PATH']}"
        command = ["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", *args]
        return subprocess.run(
            command, env=env, cwd=self.root, capture_output=True, timeout=90, check=False
        )


@pytest.fixture
def project(tmp_path):
    """port 上已經有一個正常的 Flowfolio；腳本不需要真的啟動服務。"""

    class Health(BaseHTTPRequestHandler):
        def do_GET(self):
            body = json.dumps({"status": "ok", "service": self.server.service}).encode()
            self.send_response(self.server.status)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *_):
            pass

    server = HTTPServer(("127.0.0.1", 0), Health)
    server.service, server.status = "flowfolio", 200
    threading.Thread(target=server.serve_forever, daemon=True).start()
    made = Project(tmp_path, server.server_port)
    made.server = server
    yield made
    server.shutdown()
    server.server_close()


def test_start_then_stop_is_respected_by_the_monitor(project):
    assert project.run("start-public-funnel.ps1").returncode == 0
    assert project.public() == {"localhost:8443": project.port}
    assert project.run("stop-public-funnel.ps1").returncode == 0
    assert project.public() == {}
    # 監控看到使用者要求停止，只檢查本機服務，不會重新公開。
    assert project.run("monitor-flowfolio-health.ps1", "-Once").returncode == 0
    assert project.run("start-public-funnel.ps1", "-Recovery").returncode == 1
    assert project.public() == {}
    # 使用者自己再啟動就恢復。
    assert project.run("start-public-funnel.ps1").returncode == 0
    assert project.public() == {"localhost:8443": project.port}


def test_maintenance_mode_starts_nothing(project):
    assert project.run("stop-public-funnel.ps1", "-Maintenance").returncode == 0
    project.server.shutdown()
    project.server.server_close()
    assert project.run("monitor-flowfolio-health.ps1", "-Once").returncode == 0
    with socket.socket() as probe:
        assert probe.connect_ex(("127.0.0.1", project.port)) != 0


def test_changing_the_public_port_closes_the_old_one(project):
    assert project.run("start-public-funnel.ps1").returncode == 0
    project.configure(10000)
    assert project.run("start-public-funnel.ps1").returncode == 0
    assert project.public() == {"localhost:10000": project.port}


def test_stop_covers_old_and_current_port(project):
    project.funnel({"localhost:8443": entry(project.port), "localhost:10000": entry(project.port)})
    project.state(10000, project.port)
    assert project.run("stop-public-funnel.ps1").returncode == 0
    assert project.public() == {}


def test_stop_works_without_state_file(project):
    project.funnel({"localhost:8443": entry(project.port)})
    assert project.run("stop-public-funnel.ps1").returncode == 0
    assert project.public() == {}


def test_other_services_are_left_alone(project):
    # port 開頭相同（例如 812 與 8123）曾被當成 Flowfolio 而關掉。
    other = int(f"{project.port}"[:4]) if project.port > 9999 else project.port * 10
    project.funnel({"localhost:8443": entry(project.port)})
    project.state(8443, other)
    project.configure(8443)
    (project.root / ".env").write_text(f"FLOWFOLIO_PORT={other}\nFLOWFOLIO_FUNNEL_PORT=8443\n")
    assert project.run("stop-public-funnel.ps1").returncode == 1
    assert project.public() == {"localhost:8443": project.port}
    assert project.run("start-public-funnel.ps1").returncode == 1
    assert project.public() == {"localhost:8443": project.port}


def test_unknown_tailscale_status_is_a_failure(project):
    (project.bin / "broken").touch()
    for script in ("start-public-funnel.ps1", "stop-public-funnel.ps1"):
        assert project.run(script).returncode == 1
    # 停止沒有成功，但「不要公開」的要求已經記下。
    assert (project.reports / "flowfolio-public-stopped.txt").is_file()


def test_monitor_retries_an_unconfirmed_stop(project):
    """要求停止時 Tailscale 剛好查不到：之後恢復了，監控要把入口關掉，不能回報健康。"""
    assert project.run("start-public-funnel.ps1").returncode == 0
    (project.bin / "broken").touch()
    assert project.run("stop-public-funnel.ps1").returncode == 1
    assert project.run("monitor-flowfolio-health.ps1", "-Once").returncode == 1
    assert project.public() == {"localhost:8443": project.port}
    log = (project.reports / "health-monitor.log").read_text("utf-8-sig")
    assert "健康檢查通過" not in log
    (project.bin / "broken").unlink()
    assert project.run("monitor-flowfolio-health.ps1", "-Once").returncode == 0
    assert project.public() == {}


def test_stop_without_state_leaves_another_program_alone(project):
    project.funnel({"localhost:8443": entry(project.port)})
    project.server.service = "something-else"
    assert project.run("stop-public-funnel.ps1").returncode == 1
    assert project.public() == {"localhost:8443": project.port}
    # 那個程式暫停時也一樣：無法確認就不關，由使用者確認後加 -Force。
    project.server.service, project.server.status = "", 502
    assert project.run("stop-public-funnel.ps1").returncode == 1
    # Flowfolio 自己只是資料庫壞了（503）時，仍然要能停止公開。
    project.server.service, project.server.status = "flowfolio", 503
    assert project.run("stop-public-funnel.ps1").returncode == 0
    assert project.public() == {}


def test_stop_can_be_forced_when_nothing_answers(project):
    project.funnel({"localhost:8443": entry(project.port)})
    project.server.shutdown()
    project.server.server_close()
    assert project.run("stop-public-funnel.ps1").returncode == 1
    assert project.run("stop-public-funnel.ps1", "-Force").returncode == 0
    assert project.public() == {}


def test_shared_old_entry_is_not_forgotten(project):
    """舊入口還有別的服務的路徑：不能關掉它，也不能就這樣忘記舊網址還開著。"""
    shared = entry(project.port)
    shared["Handlers"].update(entry(9, "/other")["Handlers"])
    project.funnel({"localhost:8443": shared})
    project.state(8443, project.port)
    project.configure(10000)
    for script in ("start-public-funnel.ps1", "stop-public-funnel.ps1"):
        assert project.run(script).returncode == 1
        assert project.public() == {"localhost:8443": project.port}
    state = json.loads((project.reports / "flowfolio-funnel-state.json").read_text("utf-8-sig"))
    assert state["FunnelPort"] == 8443


def test_stop_works_after_a_failed_local_port_change(project):
    old = 9
    project.funnel({"localhost:8443": entry(old)})
    project.state(8443, old)
    (project.bin / "readonly").touch()
    assert project.run("start-public-funnel.ps1").returncode == 1
    (project.bin / "readonly").unlink()
    assert project.public() == {"localhost:8443": old}
    assert project.run("stop-public-funnel.ps1").returncode == 0
    assert project.public() == {}


def test_recovery_starts_nothing_in_maintenance_mode(project):
    """監控檢查完、還沒啟動服務時使用者進入維護模式。"""
    assert project.run("stop-public-funnel.ps1", "-Maintenance").returncode == 0
    project.server.shutdown()
    project.server.server_close()
    result = project.run("start-public-funnel.ps1", "-Recovery", "-LocalOnly")
    assert result.returncode == 1
    log = (project.reports / "public-funnel.log").read_text("utf-8-sig")
    assert "維護模式中" in log and "正在背景啟動" not in log


def test_another_program_on_the_port_is_never_published(project):
    project.server.service = "something-else"
    assert project.run("start-public-funnel.ps1").returncode == 1
    assert project.public() == {}


def test_monitor_reports_failed_recovery(project):
    """公開網址連不上：復原後仍不正常，要讓排程看到失敗。"""
    assert project.run("monitor-flowfolio-health.ps1", "-Once").returncode == 1
    assert project.public() == {"localhost:8443": project.port}


def test_edited_dotenv_is_reloaded_in_the_same_window(project):
    script = project.root / "scripts" / "windows" / "flowfolio-env.ps1"
    root = str(project.root)
    show = f"(Get-FlowfolioSettings -Root '{root}').FunnelPort"
    command = (
        f". '{script}'; {show}; "
        f"Set-Content '{root}\\.env' 'FLOWFOLIO_FUNNEL_PORT=443'; {show}; "
        f"$env:FLOWFOLIO_FUNNEL_PORT = '10000'; {show}; "
        f"Remove-Item Env:FLOWFOLIO_FUNNEL_PORT; Set-Content '{root}\\.env' ''; {show}"
    )
    result = project.powershell("-Command", command)
    assert result.stdout.decode().split() == ["8443", "443", "10000", "10000"]


def test_native_stderr_does_not_stop_scripts_but_exit_code_does(project):
    """uvicorn 的一般訊息都寫 stderr；PowerShell 5.1 曾因此中斷服務。"""
    (project.bin / "uv.cmd").write_text("@echo started 1>&2\n@echo done\n@exit /b %UV_EXIT%\n")
    (project.root / "frontend" / "dist").mkdir(parents=True)
    (project.root / "frontend" / "dist" / "index.html").touch()
    path = project.root / "scripts" / "windows"
    for code, expected in (("0", 0), ("3", 3)):
        command = f"$env:UV_EXIT={code}; & '{path}\\backup.ps1'; exit $LASTEXITCODE"
        result = project.powershell("-Command", command)
        assert result.returncode == expected
        assert b"started" in result.stdout and b"done" in result.stdout
    ok = project.powershell("-Command", f"$env:UV_EXIT=0; & '{path}\\start-prod.ps1'")
    assert ok.returncode == 0 and ok.stdout.count(b"done") == 2
    failed = project.powershell("-Command", f"$env:UV_EXIT=1; & '{path}\\start-prod.ps1'")
    assert failed.returncode == 1


def test_video_backup_is_checked_against_the_database(project):
    # 資料目錄設錯或影片沒跟著搬過來時，不能回報備份成功。
    target = project.root / "copy"

    def backup() -> int:
        return project.run("backup-videos.ps1", "-Destination", str(target)).returncode

    assert backup() != 0 and not target.exists()

    data = project.root / "data"
    data.mkdir()
    with closing(sqlite3.connect(data / "flowfolio.db")) as db:
        db.execute("CREATE TABLE photos (id TEXT, storage_key TEXT, size_bytes INT, kind TEXT)")
        db.commit()
        assert backup() == 0  # 真的沒有影片
        db.execute("INSERT INTO photos VALUES ('v', 'gallery/a1/v.mp4', 5, 'video')")
        db.commit()
    assert backup() != 0  # 有紀錄，原檔不見了

    album = data / "media" / "gallery" / "a1"
    album.mkdir(parents=True)
    (album / "v.mp4").write_bytes(b"video")
    (album / "p.jpg").write_bytes(b"photo")
    assert backup() == 0
    assert [path.name for path in target.rglob("*.*")] == ["v.mp4"]

    (data / "flowfolio.db").write_bytes(b"not a database" * 100)
    assert backup() != 0
