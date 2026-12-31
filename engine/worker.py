"""Run one local Kiyo-LTX job. Only UTF-8 JSON lines go to stdout."""
from __future__ import annotations

import errno
import gc
import json
import math
import os
import shutil
import subprocess as sp
import sys
import tempfile
import time
import traceback
from dataclasses import dataclass
from fractions import Fraction
from pathlib import Path
from uuid import uuid4

import numpy as np
from PIL import Image, ImageOps, UnidentifiedImageError

# Kukkiri's python312._pth excludes the directory of a script launched by filename.
sys.path.insert(0, str(Path(__file__).resolve().parent))
try:
    import luma_resources
finally:
    sys.path.pop(0)

VERSION = "ltx-v1.2"
HIDDEN = getattr(sp, "CREATE_NO_WINDOW", 0)
LOCAL_VIDEO = ["-protocol_whitelist", "file", "-format_whitelist", "mov,matroska,avi,mpeg,mpegts,asf,flv,webm,ogg,mxf"]
Box = tuple[int, int, int, int]  # left, top, right, bottom (exclusive)


class JobError(Exception):
    """An actionable message safe to show in the desktop UI."""


def number(value, label, minimum=0, maximum=math.inf):
    if type(value) not in (float, int) or not math.isfinite(value) or not minimum <= value <= maximum:
        raise JobError(f"{label}超出有效范围。")
    return float(value)


@dataclass(frozen=True)
class Job:
    kind: str
    source: Path
    output: Path
    workspace: Path
    engine: Path
    rect: tuple[float, float, float, float] | None
    strength: float
    start: float
    duration: float
    sensitivity: str
    gpu_memory: float

    @property
    def weights(self):
        return self.engine / "models" / VERSION

    @property
    def ffmpeg(self):
        return self.engine / "ffmpeg" / "ffmpeg.exe"

    @classmethod
    def parse(cls, obj):
        if not isinstance(obj, dict) or obj.get("kind") not in ("image", "video"):
            raise JobError("任务类型应为图片或视频。")
        kind = obj["kind"]
        paths = []
        for key in ("source", "output", "workspace", "engineDir"):
            value = obj.get(key)
            if not isinstance(value, str) or not Path(value).is_absolute():
                raise JobError("任务中的文件路径无效。")
            paths.append(Path(value))
        source, output, workspace, engine = paths
        if not source.is_file():
            raise JobError("找不到原始文件，请重新选择。")
        if os.path.lexists(output) or source.resolve() == output.resolve():
            raise JobError("输出文件已存在，请另选文件名，原文件不会被覆盖。")
        if output.suffix.lower() != (".png" if kind == "image" else ".mp4"):
            raise JobError("图片请保存为 PNG，视频请保存为 MP4。")
        if not output.parent.is_dir() or not workspace.is_dir():
            raise JobError("输出目录或临时目录不存在。")
        if not (engine / "python.exe").is_file() or not (engine / "models" / VERSION).is_dir():
            raise JobError("未找到 Kukkiri 运行环境或 Kiyo-LTX v1.2 模型。")
        rect = obj.get("rect")
        if rect is not None:
            if not isinstance(rect, dict):
                raise JobError("无法读取选区。")
            rect = tuple(number(rect.get(k), "选区", 0, 1) for k in "xywh")
            x, y, w, h = rect
            if not w or not h or x+w > 1.000001 or y+h > 1.000001:
                raise JobError("请选择画面内的有效区域。")
        sensitivity = obj.get("sensitivity", "normal")
        if sensitivity not in ("low", "normal", "high"):
            raise JobError("请重新选择检测灵敏度。")
        return cls(kind, source, output, workspace, engine, rect,
                   number(obj.get("strength", 0.9), "修复强度", 0, 2),
                   number(obj.get("start", 0), "开始时间"),
                   number(obj.get("duration", 0), "片段时长"), sensitivity,
                   number(obj.get("gpuMemory", 16), "显存预算", 0, 128))


class Progress:
    def __init__(self, emit):
        self.emit = emit
        self.previous = 0

    def __call__(self, percent, stage, *, fps=None, eta=None):
        self.previous = max(self.previous, min(100, round(percent, 2)))
        event = {"progress": self.previous, "stage": stage}
        if fps is not None and math.isfinite(fps) and fps > 0:
            event["fps"] = round(fps, 2)
        if eta is not None and math.isfinite(eta) and eta >= 0:
            event["eta"] = round(eta)
        self.emit(event)


def configure(job, folder):
    """Only configure this worker. The external Python installation stays independent."""
    os.environ.update(
        PATH=str(job.ffmpeg.parent) + os.pathsep + os.environ.get("PATH", ""),
        HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1", OMP_NUM_THREADS="2",
        KUKKIRI_WEIGHTS_ROOT=str(job.engine / "models"), KUKKIRI_LTX_MAP="1",
        KUKKIRI_LOW_RAM="1", KUKKIRI_PIN_GB="0", KUKKIRI_LTX_COMPILE="0",
        KUKKIRI_TEMP=str(folder), KUKKIRI_WORKER_PYTHON=str(job.engine / "python.exe"),
        TEMP=str(folder), TMP=str(folder), TMPDIR=str(folder),
    )
    tempfile.tempdir = str(folder)


def startup_budget(job, status):
    limits = status["limits"]
    minimum = limits["autoVideo" if job.kind == "video" and job.rect is None else "other"]
    needed = (("ram", "可用物理内存", limits["ram"]),
              ("commit", "可提交内存", limits["commit"]),
              ("gpu", "可用显存", minimum))
    short, missing = [], []
    for key, label, required in needed:
        reading = status[key]
        if reading is None:
            missing.append(label)
        elif reading["free"] < required:
            # Never round a failing value up to the displayed threshold.
            available = math.floor(reading["free"] * 100) / 100
            short.append(f"{label} {available:.2f} GiB（至少需要 {required:g} GiB）")
    reserve = 0.6
    if job.gpu_memory and job.gpu_memory < round(minimum - reserve, 1):
        short.append(f"显存预算过低，请将预算调至至少 {minimum - reserve:g} GiB")
    if short:
        if missing:
            short.append("无法读取" + "、".join(missing))
        raise JobError("启动资源不足，" + "，".join(short) + "。请释放相应资源后重试。")
    if missing:
        raise JobError("无法读取" + "、".join(missing) + "，请检查系统和 NVIDIA 驱动后重试。")
    free = status["gpu"]["free"]
    return min(job.gpu_memory or free, free - reserve)


def prepare_gpu(job):
    # Check idle VRAM before importing torch so an already busy GPU is left alone.
    budget = startup_budget(job, luma_resources.snapshot())
    auto_video = job.kind == "video" and job.rect is None
    os.environ["KUKKIRI_GPU_MEMORY_GB"] = f"{budget:.2f}"
    if budget < 10:
        os.environ["KUKKIRI_LTX_PREFETCH"] = "0"
    if auto_video:
        # Separate detection, LTX and compositing so the models do not compete for VRAM.
        os.environ["KUKKIRI_LTX_STAGED"] = "1"
    import torch
    from kukkiri import limits, weights

    if weights.missing(job.weights, VERSION):
        raise JobError("本地模型文件不完整，请检查 Kukkiri 的 models 文件夹。")
    if not torch.cuda.is_available():
        raise JobError("Kiyo-LTX 无法使用 CUDA，请检查 NVIDIA 驱动。")
    limits.apply()
    torch.set_num_threads(2)
    return budget


def load_ltx(job, budget):
    from kukkiri.ltx import LtxRestorer

    blocks = max(0, min(42, int((budget - 8.5) / 0.30)))
    return LtxRestorer(job.weights, compile=False, resident_blocks=blocks, map_blocks=True,
                       strength=job.strength, version=VERSION, low_memory=budget < 12)


def selected_box(rect, size, *, video=False) -> Box:
    x, y, w, h = rect
    width, height = size
    unit = 2 if video else 1
    # 4:2:0 video needs even crop origins. Alpha falls to zero at the added edge.
    def axis(start, extent, length):
        lo = math.floor(start * length / unit + 1e-8) * unit
        hi = math.ceil(min(1, start + extent) * length / unit - 1e-8) * unit
        if hi - lo < 12:
            raise JobError("选区过小，请在马赛克四周多留一些余量。")
        return lo, hi

    l, r = axis(x, w, width)
    t, b = axis(y, h, height)
    return l, t, r, b


def context_box(box: Box, size, *, video=False) -> Box:
    l, t, r, b = box
    unit = 2 if video else 1
    edge = max(256, math.ceil(max(r-l, b-t) * 1.32 / unit) * unit)

    def around(start, end, total):
        total += -total % unit
        length = min(total, edge)
        origin = min(total-length, max(0, (start+end-length)//2)) // unit * unit
        return origin, origin+length

    left, right = around(l, r, size[0])
    top, bottom = around(t, b, size[1])
    return left, top, right, bottom


def model_size(width, height, budget):
    scale = (384 if budget < 9 else 512) / max(width, height)
    return tuple(max(32, round(n * scale / 2) * 2) for n in (width, height))


def feather(width, height):
    edge = min(14, max(2, min(width, height) // 15))
    x, y = np.arange(width), np.arange(height)
    dx = np.minimum(np.minimum(x, width-1-x), edge).astype(np.uint8)
    dy = np.minimum(np.minimum(y, height-1-y), edge).astype(np.uint8)
    lut = np.rint(np.linspace(0, 255, edge+1)).astype(np.uint8)
    return Image.fromarray(lut[np.minimum(dy[:, None], dx)])


def detect_image(job, image):
    from kukkiri.cli import RESTORE_SENSITIVITY
    from kukkiri.detector import CensorDetector
    from kukkiri.weights import detector_checkpoint, detector_size, restore_detector_dir

    scaled = ImageOps.contain(image, (2048, 2048)) if max(image.size) > 2048 else image
    confidence = (0.2 if image.height < 720 else 0.35) * RESTORE_SENSITIVITY[job.sensitivity]
    directory = restore_detector_dir(job.weights, VERSION)
    detector = CensorDetector(detector_checkpoint(directory), size=detector_size(VERSION),
                              threshold=confidence, device="cuda")
    frame = np.ascontiguousarray(np.asarray(scaled)[:, :, ::-1])
    detections = detector.detect_frames_fast([frame], batch_size=1)[0]
    return detected_boxes(detections, scaled.size, image.size)


def detected_boxes(detections, input_size, output_size):
    # Class 0 is a mosaic. Ignore the other detector classes and any overlapping face.
    def overlap(a, b):
        return max(0, min(a[2], b[2]) - max(a[0], b[0])) * max(0, min(a[3], b[3]) - max(a[1], b[1]))

    faces = [d.box for d in detections if d.label == 2]
    regions = []
    for d in sorted(detections, key=lambda item: item.score, reverse=True):
        if d.label != 0 or any(overlap(d.box, face) for face in faces):
            continue
        box = tuple(max(0, min(n, round(v*n/m))) for v, m, n in zip(d.box, input_size*2, output_size*2))
        l, t, r, b = box
        area = (r-l)*(b-t)
        if min(r-l, b-t) < 12 or any(overlap(box, other) > area * 0.75 for other, _ in regions):
            continue
        mask = None
        if d.mask is not None:
            grid = Image.fromarray(np.asarray(d.mask, dtype=np.uint8) * 255)
            crop = tuple(v*m/n for v, m, n in zip(box, grid.size*2, output_size*2))
            mask = grid.resize((r-l, b-t), Image.Resampling.BILINEAR, box=crop)
            if not mask.getbbox():
                continue
        regions.append((box, mask))
    return regions


def restore_photo_patch(image, box, model, budget):
    l, t, r, b = box
    left, top, right, bottom = context_box(box, image.size)
    width, height = right-left, bottom-top
    sw, sh = model_size(width, height, budget)
    crop = image.crop((left, top, right, bottom)).resize((sw, sh), Image.Resampling.LANCZOS)
    # The video transformer expects BGR, spatial multiples of 32 and 8k+1 frames.
    bgr = np.asarray(crop)[:, :, ::-1]
    padded = np.pad(bgr, ((0, -sh % 32), (0, -sw % 32), (0, 0)), mode="edge")
    clip = np.repeat(padded[None], 9, axis=0)
    middle = model.restore_canvas(clip)[4, :sh, :sw, ::-1]
    patch = Image.fromarray(middle).resize((width, height), Image.Resampling.LANCZOS)
    return patch.crop((l-left, t-top, r-left, b-top))


def restore_image(job, destination, progress):
    from PIL import ImageChops

    progress(3, "读取图片")
    try:
        with Image.open(job.source) as original:
            if getattr(original, "is_animated", False):
                raise JobError("请将动图导出为视频，或选择一张静态图片。")
            upright = ImageOps.exif_transpose(original)
            alpha = upright.convert("RGBA").getchannel("A") if upright.has_transparency_data else None
            image = upright.convert("RGB")
    except (UnidentifiedImageError, Image.DecompressionBombError, OSError) as exc:
        raise JobError("无法读取这张图片，请使用有效的 PNG、JPEG 或 WebP 静态图片。") from exc
    regions = [(selected_box(job.rect, image.size), None)] if job.rect else None
    progress(8, "检查显存和模型")
    budget = prepare_gpu(job)
    if regions is None:
        progress(14, "检测图片中的马赛克")
        regions = detect_image(job, image)
        if not regions:
            raise JobError("未检测到可修复的马赛克，请手动框选需要修复的区域。")
        import torch

        gc.collect()
        torch.cuda.empty_cache()
    progress(25, "加载 Kiyo-LTX v1.2")
    model = load_ltx(job, budget)
    result = image.copy()
    for i, (box, mask) in enumerate(regions):
        progress(38 + 53 * i / len(regions), f"修复图片选区 {i+1} / {len(regions)}")
        patch = restore_photo_patch(image, box, model, budget)
        weight = feather(*patch.size)
        if mask is not None:
            weight = ImageChops.multiply(weight, mask)
        result.paste(patch, box, weight)
    progress(94, "融合选区并保存图片")
    if alpha is not None:
        result.putalpha(alpha)
    result.save(destination, format="PNG")


@dataclass(frozen=True)
class Media:
    size: tuple[int, int]
    rate: Fraction
    duration: float
    frames: int
    audio: tuple[str, ...]
    rotation: int


def probe(job, path):
    args = [job.ffmpeg.with_name("ffprobe.exe"), "-v", "error", "-show_streams", "-show_format",
            "-of", "json", *LOCAL_VIDEO, "-i", path]
    try:
        data = json.loads(sp.check_output(args, timeout=30, creationflags=HIDDEN))
        v = next(s for s in data["streams"] if s["codec_type"] == "video"
                 and not s.get("disposition", {}).get("attached_pic"))
        if v.get("color_transfer") in ("smpte2084", "arib-std-b67"):
            raise JobError("请先将 HDR 视频转换为 SDR，避免修复后出现色差。")
        width, height = int(v["width"]), int(v["height"])
        angle = next((s["rotation"] for s in v.get("side_data_list", []) if "rotation" in s),
                     int(v.get("tags", {}).get("rotate", 0)))
        if abs(angle) % 180 == 90:
            width, height = height, width
        rate = next(Fraction(v[k]) for k in ("avg_frame_rate", "r_frame_rate")
                    if v.get(k) not in (None, "0/0", "0/1", "N/A"))
        length = float(v.get("duration") or data["format"]["duration"])
        if not math.isfinite(length) or length <= 0 or rate <= 0:
            raise ValueError()
        audio = tuple(s["codec_name"] for s in data["streams"] if s["codec_type"] == "audio")
        return Media((width, height), rate.limit_denominator(100000), length,
                     int(v.get("nb_frames") or 0), audio, angle)
    except (sp.SubprocessError, StopIteration, KeyError, ValueError, ZeroDivisionError) as exc:
        raise JobError("无法读取视频画面、时长或帧率，请检查文件是否完整。") from exc


def transcode(job, args, progress, stage, start, end, length):
    progress(start, stage)
    cmd = [job.ffmpeg, "-v", "error", "-nostdin", "-n", "-nostats", "-progress", "pipe:1",
           "-filter_threads", "2", "-filter_complex_threads", "2", *args]
    with sp.Popen(cmd, stdin=sp.DEVNULL, stdout=sp.PIPE, creationflags=HIDDEN) as proc:
        for line in proc.stdout:
            if line.startswith(b"out_time_us="):
                raw = line.strip().partition(b"=")[2]
                if raw.isdigit():
                    progress(start + (end-start) * min(1, int(raw)/1e6/length), stage)
    if proc.returncode:
        raise JobError(f"{stage}失败，请检查视频格式、输出目录和可用磁盘空间。")
    progress(end, stage)


def restore_clip(job, source, destination, count, budget, progress):
    """Bounded clip streaming, including overlap handling in the installed runtime."""
    import av
    import torch
    from kukkiri import full_frame

    progress(14, "加载 Kiyo-LTX v1.2")
    model = load_ltx(job, budget)
    with av.open(str(source)) as src, av.open(str(destination), mode="w") as dst:
        stream = src.streams.video[0]
        stream.thread_count = 2
        enc = dst.add_stream("libx264", rate=stream.average_rate)
        enc.width, enc.height, enc.pix_fmt = stream.width, stream.height, "yuv420p"
        enc.thread_count = 2
        enc.options = {"crf": "12", "preset": "veryfast"}

        class Frames:
            def iter_batches(self):
                for frame in src.decode(stream):
                    yield [torch.from_numpy(frame.to_ndarray(format="bgr24"))]

            def release(self, _):
                pass

        progress(18, "修复首批画面")
        started = time.monotonic()

        def write(i, tensor):
            f = av.VideoFrame.from_ndarray(tensor.numpy(), format="bgr24")
            f.pts = i
            dst.mux(enc.encode(f))
            done = i+1
            if done % 12 == 0 or done == count:
                fps = done / max(time.monotonic() - started, 0.001)
                progress(18 + 67 * done/count, f"修复视频选区 {done} / {count} 帧",
                         fps=fps, eta=(count-done)/fps)

        completed = full_frame.restore(Frames(), model, write)
        dst.mux(enc.encode())
    if completed != count:
        raise JobError("模型输出帧数与选区不一致，已停止合成。")


def restore_auto(job, source, destination, progress):
    from kukkiri.cli import RESTORE_SENSITIVITY
    from kukkiri.remaster import RemasterConfig, remaster
    from kukkiri.weights import detector_size

    cfg = RemasterConfig(ltx=True, version=VERSION, detector_size=detector_size(VERSION),
                         ltx_strength=job.strength, sensitivity=job.sensitivity, max_fps=0.0,
                         threshold_scale=RESTORE_SENSITIVITY[job.sensitivity])
    stages = {"prepare": "初始化自动修复", "detect": "检测并跟踪马赛克", "ltx": "修复较大区域",
              "remaster": "修复细节并合成视频", "remux": "封装视频"}
    first = {}

    def update(event):
        stage = stages.get(event.stage, "加载修复模型" if event.pct else stages["prepare"])
        fps = None
        if event.stage in ("detect", "remaster"):
            now = time.monotonic()
            t0, n0 = first.setdefault(event.stage, (now, event.frames_done))
            if now > t0:
                fps = (event.frames_done-n0)/(now-t0)
        progress(12 + 0.83 * event.pct, stage, fps=fps, eta=event.eta_s)

    result = remaster(source, destination, job.weights, config=cfg, ffmpeg=str(job.ffmpeg),
                      progress=update, scratch=destination.parent)
    if not result.frames_touched:
        raise JobError("未检测到可修复的马赛克，请提高灵敏度或手动框选。")


def restore_video(job, destination, progress):
    progress(2, "读取视频信息")
    info = probe(job, job.source)
    if job.start >= info.duration:
        raise JobError("开始时间已超出视频时长。")
    length = min(job.duration or info.duration, info.duration - job.start)
    if length * info.rate < 1.5:
        raise JobError("视频片段太短，请增加时长。")
    selection = selected_box(job.rect, info.size, video=True) if job.rect else None
    progress(4, "检查显存和模型")
    budget = prepare_gpu(job)
    d = destination.parent
    full = job.start == 0 and length == info.duration
    # Seeking to 0 can discard the AAC encoder priming packet even when copying the full track.
    trim = [] if full else ["-ss", f"{job.start:.8f}", "-t", f"{length:.8f}"]
    original = [*trim, "-threads", "3", *LOCAL_VIDEO, "-i", job.source]
    base = f"fps={info.rate}:start_time=0,pad=ceil(iw/2)*2:ceil(ih/2)*2"
    h264 = ["-c:v", "libx264", "-threads", "3", "-pix_fmt", "yuv420p"]
    keep = full and all(codec in ("aac", "mp3", "ac3", "eac3") for codec in info.audio)
    audio = ["-c:a", "copy"] if keep else ["-c:a", "aac", "-b:a", "192k"]
    metadata = ["-movflags", "+faststart", "-metadata", "comment=AI-generated regions | Kiyo-LTX v1.2"]
    expected = None
    if selection:
        l, t, r, b = selection
        x, y, right, bottom = context_box(selection, info.size, video=True)
        cw, ch, w, h = right-x, bottom-y, r-l, b-t
        sw, sh = model_size(cw, ch, budget)
        crop, restored, matte = d / "crop.mp4", d / "restored.mp4", d / "mask.png"
        transcode(job, [*original, "-map", "0:V:0", "-an", "-vf",
                        f"{base},crop={cw}:{ch}:{x}:{y},scale={sw}:{sh}:flags=lanczos,setsar=1",
                        *h264, "-crf", "12", "-preset", "veryfast", crop],
                  progress, "提取选区和周围画面", 5, 12, length)
        expected = probe(job, crop).frames
        if expected < 2:
            raise JobError("片段不足两帧，请增加时长。")
        restore_clip(job, crop, restored, expected, budget, progress)
        if probe(job, restored).frames != expected:
            raise JobError("选区帧数不一致，已停止合成以避免错位。")
        feather(w, h).save(matte)
        graph = (f"[0:V:0]{base}[bg];[1:v]scale={cw}:{ch}:flags=lanczos,"
                 f"crop={w}:{h}:{l-x}:{t-y},setsar=1[patch];"
                 f"[patch][2:v]alphamerge[fg];[bg][fg]overlay={l}:{t}:eof_action=pass[out]")
        transcode(job, [*original, "-i", restored, "-i", matte, "-filter_complex", graph,
                        "-map", "[out]", "-map", "0:a?", *h264, "-preset", "fast", "-crf", "16",
                        *audio, *metadata, destination], progress, "合成选区与原声音轨", 86, 98, length)
    else:
        # Trim accurately, not at a preceding keyframe. Bake display rotation into the detector input.
        source = job.source
        if not full or info.rotation or any(n % 2 for n in info.size):
            source = d / "clip.mp4"
            transcode(job, [*original, "-map", "0:V:0", "-an", "-vf", base, *h264,
                            "-crf", "14", "-preset", "veryfast", source],
                      progress, "准备所选片段", 5, 11, length)
        progress(12, "初始化自动修复")
        repaired = d / "auto.mp4"
        restore_auto(job, source, repaired, progress)
        transcode(job, ["-i", repaired, *original, "-map", "0:V:0", "-map", "1:a?", "-c:v", "copy",
                        *audio, *metadata, destination], progress, "保留原声音轨", 95, 98, length)
    progress(99, "校验输出视频")
    result = probe(job, destination)
    if (expected and result.frames != expected) or abs(result.duration-length) > max(0.2, 2/float(info.rate)):
        raise JobError("合成后视频帧数或时长与原片不符，已停止保存。")
    if len(result.audio) != len(info.audio):
        raise JobError("输出音轨数量与原片不符，已停止保存。")


def _windows_staging(path):
    # Queue cancellation uses taskkill. Let Windows remove an incomplete copy on process death.
    import _winapi
    import ctypes
    import msvcrt

    delete_access, create_new, file_disposition_info = 0x10000, 1, 4
    handle = _winapi.CreateFile(str(path), _winapi.GENERIC_WRITE | delete_access, 0, 0, create_new, 0, 0)
    try:
        descriptor = msvcrt.open_osfhandle(handle, os.O_WRONLY | os.O_BINARY)
    except BaseException:
        _winapi.CloseHandle(handle)
        raise
    stream = os.fdopen(descriptor, "wb")
    set_info = ctypes.WinDLL("kernel32", use_last_error=True).SetFileInformationByHandle
    set_info.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_void_p, ctypes.c_uint32]

    def delete_on_close(enabled):
        flag = ctypes.c_int(int(enabled))
        if not set_info(handle, file_disposition_info, ctypes.byref(flag), ctypes.sizeof(flag)):
            raise ctypes.WinError(ctypes.get_last_error())

    return stream, delete_on_close


def _commit(source, output):
    # On Windows rename fails atomically if output exists. POSIX rename would overwrite it.
    if os.name == "nt":
        source.rename(output)
    else:
        os.link(source, output)


def copy_across_volumes(source, output):
    pending = output.parent / f".luma-{uuid4().hex}.partial"
    if os.name == "nt":
        stream, delete_on_close = _windows_staging(pending)
    else:
        stream, delete_on_close = pending.open("xb"), lambda _: None
    try:
        with stream:
            delete_on_close(True)
            with source.open("rb") as src:
                shutil.copyfileobj(src, stream, length=2**20)
            stream.flush()
            os.fsync(stream.fileno())
            delete_on_close(False)
        _commit(pending, output)
    finally:
        pending.unlink(missing_ok=True)


def publish(source, output):
    try:
        _commit(source, output)
    except OSError as exc:
        if exc.errno != errno.EXDEV and getattr(exc, "winerror", None) != 17:
            raise
        copy_across_volumes(source, output)


def run(job, progress):
    with tempfile.TemporaryDirectory(dir=job.workspace, prefix="media-", ignore_cleanup_errors=True) as tmp:
        folder = Path(tmp)
        configure(job, folder)
        result = folder / ("result" + job.output.suffix)
        if job.kind == "image":
            restore_image(job, result, progress)
        else:
            restore_video(job, result, progress)
        if not result.is_file() or not result.stat().st_size:
            raise JobError("未能生成有效文件。")
        publish(result, job.output)
    progress(100, "修复完成", eta=0)


def error_message(exc):
    if isinstance(exc, JobError):
        return str(exc)
    if isinstance(exc, FileExistsError):
        return "输出文件已存在，请更换文件名。"
    if isinstance(exc, PermissionError):
        return "文件正在使用或无权写入，请检查输出位置。"
    if isinstance(exc, FileNotFoundError):
        return "找不到任务文件、模型或转码工具，请检查本地安装。"
    if isinstance(exc, json.JSONDecodeError):
        return "任务配置无法解析，请重新创建任务。"
    detail = str(exc).lower()
    if isinstance(exc, MemoryError) or any(s in detail for s in ("out of memory", "memoryerror", "1455")):
        return "显存或系统内存不足，请等其他渲染结束后重试，或缩小选区。"
    if "no space" in detail or "not enough disk" in detail:
        return "临时目录或输出目录磁盘空间不足。"
    return f"修复失败，请检查媒体文件及 Kukkiri 环境。{type(exc).__name__} {str(exc)[:180]}"


def main():
    # Native libraries and model code can write directly to fd 1. Reserve a private protocol handle.
    protocol = os.fdopen(os.dup(sys.stdout.fileno()), "w", encoding="utf-8", newline="\n")
    os.dup2(sys.stderr.fileno(), sys.stdout.fileno())
    sys.stdout = sys.stderr
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")

    def emit(payload):
        print(json.dumps(payload, ensure_ascii=False, allow_nan=False), file=protocol, flush=True)

    try:
        if len(sys.argv) != 2:
            raise JobError("请指定一个任务配置文件。")
        job = Job.parse(json.loads(Path(sys.argv[1]).read_text(encoding="utf-8-sig")))
        run(job, Progress(emit))
        return 0
    except Exception as exc:
        traceback.print_exc(file=sys.stderr)
        emit({"error": error_message(exc)})
        return 1
    finally:
        protocol.close()


if __name__ == "__main__":
    sys.exit(main())
