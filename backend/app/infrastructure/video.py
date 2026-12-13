"""影片檢查與封面：呼叫 ffprobe／ffmpeg。

上傳的影片是不可信的檔案：強制用 MOV/MP4 解析器、只開檔案協定、限定解碼器、
逾時、限緒、低優先權，而且同一時間只跑一個。影片本身一律不改動。
"""

from __future__ import annotations

import json
import logging
import shutil
import subprocess
import threading
from dataclasses import dataclass
from datetime import date, datetime
from pathlib import Path

from PIL import Image, ImageDraw

from ..core.config import Settings
from ..core.errors import DomainError

logger = logging.getLogger(__name__)

VIDEO_CODECS = {"h264", "hevc", "av1"}
# 解碼器白名單：影像三種，加上手機與相機常見的聲音格式。
# 名單外的格式會讓 ffprobe 整支讀不了，所以聲音格式要列齊。
DECODERS = (
    "h264,hevc,av1,libdav1d,"
    "aac,aac_fixed,alac,apac,mp3,mp3float,opus,libopus,vorbis,flac,ac3,ac3_fixed,eac3,"
    "amrnb,amrwb,pcm_s16le,pcm_s16be,pcm_s24le,pcm_s24be,pcm_s32le,pcm_f32le,pcm_mulaw,pcm_alaw"
)
MAX_DIMENSION = 8192
TIMEOUT_SECONDS = 60
HDR_TRANSFERS = {"smpte2084", "arib-std-b67"}
# HDR 直接截圖會灰白，先做色調映射成一般色彩。
TONEMAP = (
    "zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=hable:desat=0,"
    "zscale=t=bt709:m=bt709:r=tv,format=yuv420p"
)
FIT = "scale='min(1600,iw)':'min(1600,ih)':force_original_aspect_ratio=decrease"

_ffmpeg_lock = threading.Lock()
# Windows：低優先權，不搶網站本身的 CPU；另開看不見的主控台，不沿用服務的
# （服務若失去主控台，沿用的話子程序會一啟動就失敗）。
PROCESS_FLAGS = getattr(subprocess, "BELOW_NORMAL_PRIORITY_CLASS", 0) | getattr(
    subprocess, "CREATE_NO_WINDOW", 0
)


@dataclass(frozen=True)
class VideoInfo:
    codec: str
    width: int
    height: int
    duration_ms: int
    taken_date: date | None
    hdr: bool


def find_tools(settings: Settings) -> tuple[str, str] | None:
    """回傳 (ffmpeg, ffprobe) 的路徑；找不到任一個就回傳 None。

    FLOWFOLIO_FFMPEG_PATH 可指到 ffmpeg 執行檔或它所在的資料夾。
    """
    if settings.ffmpeg_path:
        given = Path(settings.ffmpeg_path)
        folder = given if given.is_dir() else given.parent
        ffmpeg = shutil.which("ffmpeg", path=str(folder))
        ffprobe = shutil.which("ffprobe", path=str(folder))
    else:
        ffmpeg = shutil.which("ffmpeg")
        ffprobe = shutil.which("ffprobe")
    return (ffmpeg, ffprobe) if ffmpeg and ffprobe else None


def _run(command: list[str]) -> subprocess.CompletedProcess[bytes]:
    with _ffmpeg_lock:
        return subprocess.run(  # noqa: S603 - 參數為清單、不經 shell
            command,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            timeout=TIMEOUT_SECONDS,
            check=False,
            creationflags=PROCESS_FLAGS,
        )


def _input_options(path: Path) -> list[str]:
    return [
        "-codec_whitelist", DECODERS,
        "-protocol_whitelist", "file",
        "-f", "mov",
        "-i", str(path),
    ]


def _local_date(value: str | None, *, to_local: bool) -> date | None:
    if not value:
        return None
    try:
        stamp = datetime.fromisoformat(value.strip())
    except ValueError:
        return None
    # 沒設定時間的檔案常寫成 1904 或 1970 年；Windows 也無法轉換那麼早的時間。
    if stamp.year < 2000:
        return None
    if to_local and stamp.tzinfo:
        stamp = stamp.astimezone()
    return stamp.date()


def _rotation(stream: dict) -> int:
    for item in stream.get("side_data_list") or []:
        if "rotation" in item:
            return int(float(item["rotation"]))
    return int(float((stream.get("tags") or {}).get("rotate", 0)))


def probe(settings: Settings, path: Path) -> VideoInfo:
    """讀影片資訊並驗證；不是可接受的 MP4／MOV 就丟 422。"""
    tools = find_tools(settings)
    if not tools:
        raise DomainError("伺服器找不到 ffmpeg，目前不能收影片", 503, "video_unavailable")
    invalid = DomainError("影片內容無法驗證", 422, "invalid_video")
    # 檢查工具本身跑不起來是伺服器的問題，不能讓人以為影片壞了。
    unavailable = DomainError("伺服器目前無法檢查影片，請稍後再試", 503, "video_unavailable")
    try:
        result = _run(
            [tools[1], "-v", "error", "-print_format", "json", "-show_format", "-show_streams"]
            + _input_options(path)
        )
        if result.returncode != 0:
            reason = result.stderr.decode("utf-8", "replace").strip()
            logger.warning("ffprobe 失敗（結束碼 %s）：%s", result.returncode, reason[-500:])
            if b"not on whitelist" in result.stderr:
                raise DomainError("只接受 H.264、HEVC 或 AV1 的影片", 422, "video_codec")
            # ffprobe 讀不了檔案一定會寫出原因；什麼都沒寫代表它沒有跑起來。
            raise invalid if reason else unavailable
        data = json.loads(result.stdout)
        stream = next(
            (
                item
                for item in data.get("streams", [])
                if item.get("codec_type") == "video"
                and not (item.get("disposition") or {}).get("attached_pic")
            ),
            None,
        )
        if stream is None:
            raise DomainError("檔案裡沒有影像", 422, "invalid_video")
        codec = str(stream.get("codec_name", ""))
        if codec not in VIDEO_CODECS:
            raise DomainError("只接受 H.264、HEVC 或 AV1 的影片", 422, "video_codec")
        width, height = int(stream.get("width", 0)), int(stream.get("height", 0))
        if not (0 < width <= MAX_DIMENSION and 0 < height <= MAX_DIMENSION):
            raise DomainError("影片尺寸超出可接受範圍", 422, "video_dimensions")
        if abs(_rotation(stream)) % 180 == 90:
            width, height = height, width
        container = data.get("format") or {}
        duration = float(container.get("duration") or stream.get("duration") or 0)
        tags = container.get("tags") or {}
        # Apple 的拍攝時間帶拍攝當地時區，優先使用；容器時間是 UTC，換成本機時區。
        taken = _local_date(
            tags.get("com.apple.quicktime.creationdate"), to_local=False
        ) or _local_date(tags.get("creation_time"), to_local=True)
        return VideoInfo(
            codec=codec,
            width=width,
            height=height,
            duration_ms=max(0, round(duration * 1000)),
            taken_date=taken,
            hdr=stream.get("color_transfer") in HDR_TRANSFERS,
        )
    except DomainError:
        raise
    except OSError as exc:
        logger.warning("無法執行 ffprobe", exc_info=True)
        raise unavailable from exc
    except (subprocess.TimeoutExpired, ValueError, TypeError) as exc:
        logger.warning("影片資訊讀取失敗", exc_info=True)
        raise invalid from exc


def _placeholder(destination: Path) -> None:
    image = Image.new("RGB", (640, 360), (36, 56, 76))
    ImageDraw.Draw(image).polygon([(285, 135), (285, 225), (365, 180)], fill=(190, 205, 220))
    image.save(destination, "JPEG", quality=85)


def extract_poster(settings: Settings, source: Path, destination: Path, info: VideoInfo) -> None:
    """在第 1 秒取一格當封面；HDR 映射失敗就改直接取，再失敗用預設圖（上傳仍算成功）。"""
    tools = find_tools(settings)
    seek = f"{min(1.0, info.duration_ms / 2000):.3f}"
    filters = [f"{TONEMAP},{FIT}", FIT] if info.hdr else [FIT]
    for chain in filters if tools else []:
        try:
            result = _run(
                [tools[0], "-hide_banner", "-loglevel", "error", "-y", "-nostdin"]
                + ["-threads", "2", "-filter_threads", "2", "-ss", seek]
                + _input_options(source)
                + ["-an", "-sn", "-dn", "-frames:v", "1", "-vf", chain]
                + ["-q:v", "3", "-update", "1", "-f", "image2", str(destination)]
            )
            if result.returncode == 0 and destination.is_file() and destination.stat().st_size:
                return
        except (subprocess.TimeoutExpired, OSError):
            logger.warning("取影片封面失敗：%s", source.name, exc_info=True)
    logger.warning("影片封面改用預設圖：%s", source.name)
    _placeholder(destination)
