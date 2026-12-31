"""Run one local repair or upscaling job. Only UTF-8 JSON lines go to stdout."""
from __future__ import annotations

import errno
import gc
import hashlib
import json
import math
import os
import shutil
import subprocess as sp
import sys
import tempfile
import time
import traceback
from contextlib import contextmanager, ExitStack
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
    import super_resolution as sr
finally:
    sys.path.pop(0)

VERSION = "ltx-v1.2"
HIDDEN = getattr(sp, "CREATE_NO_WINDOW", 0)
LOCAL_VIDEO = ["-protocol_whitelist", "file", "-format_whitelist", "mov,matroska,avi,mpeg,mpegts,asf,flv,webm,ogg,mxf"]
Box = tuple[int, int, int, int]  # left, top, right, bottom (exclusive)
Rect = tuple[float, float, float, float]  # normalized x, y, width, height
MAX_REGIONS = 8


class JobError(Exception):
    """An actionable message safe to show in the desktop UI."""


class ResourceShortage(JobError):
    """A temporary shortage that can be retried by the queue."""


@contextmanager
def cache_guard(weights, category):
    """Only one initializer per installed cache. Process exit closes the Windows handle."""
    if os.name != "nt":
        yield
        return
    import ctypes
    from ctypes import wintypes

    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    create = kernel.CreateMutexW
    create.argtypes = (ctypes.c_void_p, wintypes.BOOL, wintypes.LPCWSTR)
    create.restype = wintypes.HANDLE
    kernel.CloseHandle.argtypes = (wintypes.HANDLE,)
    key = hashlib.sha256(os.fsencode(os.path.normcase(weights.resolve()))).hexdigest()
    # The name itself is the reservation. Never hold GPU resources waiting for another worker.
    ctypes.set_last_error(0)
    handle = create(None, False, f"Local\\LumaRestore-{key}-{category}")
    code = ctypes.get_last_error()
    if not handle:
        raise JobError("无法保护引擎缓存，请检查当前 Windows 会话。") from ctypes.WinError(code)
    try:
        if code == 183:  # ERROR_ALREADY_EXISTS
            raise ResourceShortage("其他任务正在进行引擎初始化，请等待缓存准备完成。")
        yield
    finally:
        kernel.CloseHandle(handle)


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
    rects: tuple[Rect, ...]
    strength: float
    start: float
    duration: float
    sensitivity: str
    gpu_memory: float
    mode: str = "repair"

    @property
    def rect(self):
        return self.rects[0] if self.rects else None

    @property
    def weights(self):
        return self.engine / "models" / VERSION

    @property
    def upscale_weights(self):
        return self.engine / "models" / "super-resolution" / sr.WEIGHT_NAME

    @property
    def ffmpeg(self):
        return self.engine / "ffmpeg" / "ffmpeg.exe"

    @classmethod
    def parse(cls, obj):
        if not isinstance(obj, dict) or obj.get("kind") not in ("image", "video"):
            raise JobError("任务类型应为图片或视频。")
        kind = obj["kind"]
        mode = obj.get("mode", "repair")
        if mode not in ("repair", "upscale"):
            raise JobError("任务模式应为修复或超分。")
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
        if not (engine / "python.exe").is_file():
            raise JobError("未找到本地 Python 运行环境。")
        if mode == "repair" and not (engine / "models" / VERSION).is_dir():
            raise JobError("未找到 Kukkiri 运行环境或 Kiyo-LTX v1.2 模型。")
        values = obj.get("rects", [obj["rect"]] if obj.get("rect") is not None else [])
        if mode == "upscale":
            values = []  # Always process the entire frame, even if the UI retained repair boxes.
        if not isinstance(values, list) or len(values) > MAX_REGIONS:
            raise JobError(f"选区列表无效，最多支持 {MAX_REGIONS} 个选区。")
        rects = []
        for rect in values:
            if not isinstance(rect, dict):
                raise JobError("无法读取选区。")
            rect = tuple(number(rect.get(k), "选区", 0, 1) for k in "xywh")
            x, y, w, h = rect
            if not w or not h or x+w > 1.000001 or y+h > 1.000001:
                raise JobError("请选择画面内的有效区域。")
            rects.append(rect)
        sensitivity = obj.get("sensitivity", "normal")
        if sensitivity not in ("low", "normal", "high"):
            raise JobError("请重新选择检测灵敏度。")
        return cls(kind, source, output, workspace, engine, tuple(rects),
                   number(obj.get("strength", 0.9), "修复强度", 0, 2),
                   number(obj.get("start", 0), "开始时间"),
                   number(obj.get("duration", 0), "片段时长"), sensitivity,
                   number(obj.get("gpuMemory", 16), "显存预算", 0, 128), mode)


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
        TEMP=str(folder), TMP=str(folder), TMPDIR=str(folder),
    )
    if job.mode == "repair":
        os.environ.update(
            KUKKIRI_WEIGHTS_ROOT=str(job.engine / "models"), KUKKIRI_LTX_MAP="1",
            KUKKIRI_LOW_RAM="1", KUKKIRI_PIN_GB="0", KUKKIRI_LTX_COMPILE="0",
            KUKKIRI_TEMP=str(folder), KUKKIRI_WORKER_PYTHON=str(job.engine / "python.exe"),
        )
    tempfile.tempdir = str(folder)


def startup_budget(job, status):
    limits = status["limits"]
    if job.mode == "upscale":
        minimum = limits["upscale"]
    else:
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
        raise JobError(f"启动资源不足，显存预算过低，请将预算调至至少 {minimum - reserve:g} GiB。")
    if missing:
        raise JobError("无法读取" + "、".join(missing) + "，请检查系统和 NVIDIA 驱动后重试。")
    if short:
        raise ResourceShortage("启动资源不足，" + "，".join(short) + "。请释放相应资源后重试。")
    free = status["gpu"]["free"]
    return min(job.gpu_memory or free, free - reserve)


def prepare_gpu(job):
    # Check idle VRAM before importing torch so an already busy GPU is left alone.
    budget = startup_budget(job, luma_resources.snapshot())
    if job.mode == "upscale":
        import torch

        if not torch.cuda.is_available():
            raise JobError("Real-ESRGAN 无法使用 CUDA，请检查 NVIDIA 驱动。")
        torch.set_num_threads(2)
        # Tiling keeps memory bounded. Leave room for non-PyTorch CUDA allocations.
        total = torch.cuda.get_device_properties(0).total_memory / 2**30
        torch.cuda.set_per_process_memory_fraction(min(1.0, 0.85 * budget / total), device=0)
        return budget
    auto_video = job.kind == "video" and job.rect is None
    os.environ["KUKKIRI_GPU_MEMORY_GB"] = f"{budget:.2f}"
    if budget < 10:
        os.environ["KUKKIRI_LTX_PREFETCH"] = "0"
    if auto_video:
        # Separate detection, LTX and compositing so the models do not compete for VRAM.
        os.environ["KUKKIRI_LTX_STAGED"] = "1"
    import torch
    from kukkiri import limits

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


def release_unused_gpu():
    # Encoding high-resolution results can take a while. Let another worker use cached VRAM.
    torch = sys.modules.get("torch")
    if torch is not None and torch.cuda.is_initialized():
        gc.collect()
        torch.cuda.empty_cache()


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
    with cache_guard(job.weights, "detector"):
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


def upscale_size(size):
    if min(size) < 1 or max(size) * 2 > sr.MAX_OUTPUT_EDGE:
        raise JobError("2× 超分后宽和高都不能超过 8192 像素，请使用每边不超过 4096 像素的素材。")
    return tuple(side * 2 for side in size)


def hdr_image(image, path):
    xmp = image.info.get("xmp", b"")
    if any(tag in str(xmp).lower() for tag in ("hdrgm", "hdr-gain-map", "hdrgainmap", "hdr_gain_map")):
        return True
    cicp = image.info.get("cICP") or image.info.get("cicp")
    if isinstance(cicp, (bytes, tuple, list)) and len(cicp) >= 2 and cicp[1] in (16, 18):
        return True
    if image.format == "PNG":
        # Pillow may silently skip the PNG cICP chunk. Its transfer code precedes IDAT.
        with path.open("rb") as stream:
            stream.seek(8)
            while len(chunk := stream.read(8)) == 8:
                size, name = int.from_bytes(chunk[:4], "big"), chunk[4:]
                if name in (b"IDAT", b"IEND"):
                    break
                if name == b"cICP" and size == 4:
                    return stream.read(4)[1:2] in (b"\x10", b"\x12")
                stream.seek(size + 4, os.SEEK_CUR)
    return image.mode == "F" or image.format in ("HDR", "EXR")


def load_upscaler(job, progress):
    progress(6, "检查超分可用资源")
    budget = prepare_gpu(job)
    progress(9, "加载 Real-ESRGAN 2×")
    try:
        return sr.RealESRGAN(job.upscale_weights, tile=384 if budget < 4 else 512)
    except Exception as exc:
        raise JobError("无法加载 Real-ESRGAN 2×，请检查超分模型文件和 NVIDIA 驱动。") from exc


def upscale_image(job, destination, image, alpha, profile, progress):
    size = upscale_size(image.size)
    model = load_upscaler(job, progress)
    started = time.monotonic()

    def advance(done, count):
        eta = (time.monotonic() - started) * (count-done) / done
        progress(12 + 80*done/count, f"整图超分 · 分块 {done} / {count}", eta=eta)

    progress(12, "整图超分 2×")
    result = Image.fromarray(model(np.asarray(image), advance))
    del model
    release_unused_gpu()
    progress(94, "保存超分图片")
    if alpha is not None:
        result.putalpha(alpha.resize(size, Image.Resampling.LANCZOS))
    result.save(destination, format="PNG", icc_profile=profile)
    progress(99, "校验超分图片")
    with Image.open(destination) as saved:
        if saved.format != "PNG" or saved.size != size or saved.mode != ("RGBA" if alpha is not None else "RGB"):
            raise JobError("超分图片尺寸或通道校验失败，已停止保存。")
        saved.verify()


def restore_image(job, destination, progress):
    from PIL import ImageChops

    progress(3, "读取图片")
    try:
        with Image.open(job.source) as original:
            if job.mode == "upscale":
                upscale_size(original.size)
                if hdr_image(original, job.source):
                    raise JobError("请先将 HDR 图片转换为 SDR，避免超分后出现色差。")
            if getattr(original, "is_animated", False):
                raise JobError("请将动图导出为视频，或选择一张静态图片。")
            upright = ImageOps.exif_transpose(original)
            alpha = upright.convert("RGBA").getchannel("A") if upright.has_transparency_data else None
            profile = upright.info.get("icc_profile") if upright.mode in ("RGB", "RGBA") else None
            image = upright.convert("RGB")
    except (UnidentifiedImageError, Image.DecompressionBombError, OSError) as exc:
        raise JobError("无法读取这张图片，请使用有效的 PNG、JPEG 或 WebP 静态图片。") from exc
    if job.mode == "upscale":
        return upscale_image(job, destination, image, alpha, profile, progress)
    regions = [(selected_box(rect, image.size), None) for rect in job.rects]
    progress(8, "检查显存和模型")
    budget = prepare_gpu(job)
    if not regions:
        progress(14, "检测图片中的马赛克")
        regions = detect_image(job, image)
        if not regions:
            raise JobError("未检测到可修复的马赛克，请手动框选需要修复的区域。")
        release_unused_gpu()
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
    del model
    release_unused_gpu()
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
        hdr = ("dovi", "mastering display metadata", "hdr10+")
        if v.get("color_transfer") in ("smpte2084", "arib-std-b67") or any(
            tag in s.get("side_data_type", "").lower() for s in v.get("side_data_list", []) for tag in hdr
        ):
            raise JobError("请先将 HDR 视频转换为 SDR，避免处理后出现色差。")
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


def restore_clip(model, source, destination, count, on_frame):
    """Bounded clip streaming, including overlap handling in the installed runtime."""
    import av
    import torch
    from kukkiri import full_frame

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

        def write(i, tensor):
            f = av.VideoFrame.from_ndarray(tensor.numpy(), format="bgr24")
            f.pts = i
            dst.mux(enc.encode(f))
            done = i+1
            if done % 12 == 0 or done == count:
                on_frame(done)

        completed = full_frame.restore(Frames(), model, write)
        dst.mux(enc.encode())
    if completed != count:
        raise JobError("模型输出帧数与选区不一致，已停止合成。")


def restore_auto(job, source, destination, progress):
    from kukkiri.cli import RESTORE_SENSITIVITY
    from kukkiri.remaster import RemasterConfig, STAGED_SPANS, remaster
    from kukkiri.weights import detector_size

    cfg = RemasterConfig(ltx=True, version=VERSION, detector_size=detector_size(VERSION),
                         ltx_strength=job.strength, sensitivity=job.sensitivity, max_fps=0.0,
                         threshold_scale=RESTORE_SENSITIVITY[job.sensitivity])
    stages = {"detect": "检测并跟踪马赛克", "ltx": "修复较大区域",
              "remaster": "修复细节并合成视频", "remux": "封装视频"}
    first = {}

    def update(event):
        # In Kukkiri 0.19.9 staged mode these callbacks bracket detector and TensorRT
        # initialization. No shared-cache lock is held during the long LTX pass.
        guard.close()
        stage = stages.get(event.stage, "加载修复模型")
        if event.stage == "preparing" and event.pct == 0:
            guard.enter_context(cache_guard(job.weights, "detector"))
            stage = "初始化检测引擎"
        elif event.stage == "preparing" and event.pct >= STAGED_SPANS["remaster"][0]:
            guard.enter_context(cache_guard(job.weights, "primary"))
            stage = "初始化合成引擎"
        fps = None
        if event.stage in ("detect", "remaster"):
            now = time.monotonic()
            t0, n0 = first.setdefault(event.stage, (now, event.frames_done))
            if now > t0:
                fps = (event.frames_done-n0)/(now-t0)
        progress(12 + 0.83 * event.pct, stage, fps=fps, eta=event.eta_s)

    with ExitStack() as guard:
        result = remaster(source, destination, job.weights, config=cfg, ffmpeg=str(job.ffmpeg),
                          progress=update, scratch=destination.parent)
    if not result.frames_touched:
        raise JobError("未检测到可修复的马赛克，请提高灵敏度或手动框选。")


def restore_regions(job, folder, boxes, size, original, base, budget, length, progress):
    """Decode the source once for all crops. Only the masked patches enter the final encode."""
    n = len(boxes)
    branches = "".join(f"[src{i}]" for i in range(n))
    extract = [f"[0:V:0]{base},split={n}{branches}"]
    combine = [f"[0:V:0]{base}[bg0]"]
    outputs, inputs, clips = [], [], []
    for i, (l, t, r, b) in enumerate(boxes):
        x, y, right, bottom = context_box((l, t, r, b), size, video=True)
        cw, ch, w, h = right-x, bottom-y, r-l, b-t
        sw, sh = model_size(cw, ch, budget)
        crop, restored, matte = folder/f"crop{i}.mp4", folder/f"restored{i}.mp4", folder/f"mask{i}.png"
        clips.append((crop, restored))
        extract.append(f"[src{i}]crop={cw}:{ch}:{x}:{y},scale={sw}:{sh}:flags=lanczos,setsar=1[out{i}]")
        outputs.extend(["-map", f"[out{i}]", "-an", "-c:v", "libx264", "-threads", "2",
                        "-pix_fmt", "yuv420p", "-crf", "12", "-preset", "veryfast", crop])
        feather(w, h).save(matte)
        inputs.extend(["-threads", "1", "-i", restored, "-threads", "1", "-i", matte])
        combine.extend([f"[{2*i+1}:v]scale={cw}:{ch}:flags=lanczos,crop={w}:{h}:{l-x}:{t-y},setsar=1[p{i}]",
                        f"[p{i}][{2*i+2}:v]alphamerge[fg{i}]",
                        f"[bg{i}][fg{i}]overlay={l}:{t}:eof_action=pass[bg{i+1}]"])
    transcode(job, [*original, "-filter_complex", ";".join(extract), *outputs],
              progress, "提取选区和周围画面", 5, 12, length)
    expected = probe(job, clips[0][0]).frames
    if expected < 2:
        raise JobError("片段不足两帧，请增加时长。")
    progress(14, "加载 Kiyo-LTX v1.2")
    model = load_ltx(job, prepare_gpu(job))
    started = time.monotonic()
    for i, (crop, restored) in enumerate(clips):
        label = f"修复视频选区 {i+1} / {n}"
        progress(18 + 67 * i/n, label)

        def advance(done):
            total = i*expected + done
            fps = total / max(time.monotonic() - started, 0.001)
            progress(18 + 67 * total/(n*expected), f"{label} · {done} / {expected} 帧",
                     fps=fps, eta=(n*expected-total)/fps)

        restore_clip(model, crop, restored, expected, advance)
        if probe(job, restored).frames != expected:
            raise JobError(f"第 {i+1} 个选区帧数不一致，已停止合成以避免错位。")
        crop.unlink()
    del model
    release_unused_gpu()
    return expected, [*inputs, "-filter_complex", ";".join(combine), "-map", f"[bg{n}]"]


@contextmanager
def video_pipe(job, args, folder, *, reading):
    """Stop our FFmpeg child on any upstream failure, including model OOM."""
    stage = "解码" if reading else "编码"
    cmd = [job.ffmpeg, "-v", "error", "-xerror", "-nostdin", "-n", "-filter_threads", "1", *args]
    with tempfile.TemporaryFile(dir=folder) as errors:
        process = sp.Popen(cmd, creationflags=HIDDEN, stderr=errors,
                           stdin=sp.DEVNULL if reading else sp.PIPE,
                           stdout=sp.PIPE if reading else sp.DEVNULL)
        pipe = process.stdout if reading else process.stdin
        try:
            try:
                yield pipe
                pipe.close()
                if process.wait() == 0:
                    return
            except BrokenPipeError:
                if reading:
                    # A write to the outer encoder pipe failed. Do not wait on a decoder
                    # which may be blocked trying to supply more frames to the caller.
                    raise
                process.wait(timeout=15)
            errors.seek(0)
            detail = errors.read(4096).decode("utf-8", "replace").strip()
            if memory_failure(RuntimeError(detail)) or process.returncode in (0xC0000017, 0xC000012D):
                raise ResourceShortage(f"视频{stage}时系统内存不足，请等待可用资源恢复后重试。")
            raise JobError(f"视频{stage}失败，请检查媒体文件及剩余磁盘空间。") from RuntimeError(detail)
        finally:
            if process.poll() is None:
                process.kill()
                process.wait()
            try:
                pipe.close()
            except BrokenPipeError:
                pass


def upscale_video(job, destination, info, length, original, audio, progress):
    width, height = info.size
    w, h = upscale_size(info.size)
    # Both FFmpeg processes stream one RGB frame at a time. The original audio goes
    # straight to the muxer, using the same trim as the decoder, without raw frame files.
    decode = [*original, "-map", "0:V:0", "-an", "-vf", f"fps={info.rate}:start_time=0",
              "-c:v", "rawvideo", "-threads", "1", "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1"]
    encode = ["-f", "rawvideo", "-pixel_format", "rgb24", "-video_size", f"{w}x{h}",
              "-framerate", str(info.rate), "-i", "pipe:0"]
    if info.audio:
        encode += [*original, "-map", "0:v:0", "-map", "1:a?", *audio]
    encode += ["-c:v", "libx264", "-pix_fmt", "yuv420p", "-threads", "3", "-preset", "veryfast",
               "-tune", "zerolatency", "-crf", "16", "-movflags", "+faststart",
               "-metadata", "comment=Real-ESRGAN x2plus", destination]
    model = load_upscaler(job, progress)
    count = max(1, round(length * info.rate))
    progress(12, "逐帧超分 2×")
    started = time.monotonic()
    last_report = done = 0
    frame_size = width * height * 3
    with video_pipe(job, encode, destination.parent, reading=False) as sink, \
            video_pipe(job, decode, destination.parent, reading=True) as source:
        while data := source.read(frame_size):
            if len(data) != frame_size:
                raise JobError("视频帧数据不完整，已停止超分。")
            frame = np.frombuffer(data, dtype=np.uint8).reshape(height, width, 3)
            pixels = model(frame)
            if pixels.shape != (h, w, 3) or pixels.dtype != np.uint8:
                raise JobError("超分视频帧尺寸或通道不正确，已停止保存。")
            sink.write(memoryview(pixels).cast("B"))
            del frame, data, pixels
            done += 1
            now = time.monotonic()
            if done == 1 or done == count or now-last_report >= 0.35:
                fps = done / max(now-started, 0.001)
                progress(12 + 84*min(done/count, 1), f"逐帧超分 · {done} 帧",
                         fps=fps, eta=max(0, count-done)/fps)
                last_report = now
        progress(97, "封装超分视频和音轨")
    del model
    release_unused_gpu()
    if done == 0:
        raise JobError("片段没有可供超分的画面，请检查视频或增加时长。")
    return done


def restore_video(job, destination, progress, initial_budget=None):
    progress(2, "读取视频信息")
    info = probe(job, job.source)
    if job.start >= info.duration:
        raise JobError("开始时间已超出视频时长。")
    length = min(job.duration or info.duration, info.duration - job.start)
    if length * info.rate < 1.5:
        raise JobError("视频片段太短，请增加时长。")
    boxes = [selected_box(rect, info.size, video=True) for rect in job.rects]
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
    if job.mode == "upscale":
        expected = upscale_video(job, destination, info, length, original, audio, progress)
    elif boxes:
        expected, layers = restore_regions(job, d, boxes, info.size, original, base,
                                           initial_budget or job.gpu_memory, length, progress)
        transcode(job, [*original, *layers, "-map", "0:a?", *h264, "-preset", "fast", "-crf", "16",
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
        prepare_gpu(job)
        restore_auto(job, source, repaired, progress)
        release_unused_gpu()
        transcode(job, ["-i", repaired, *original, "-map", "0:V:0", "-map", "1:a?", "-c:v", "copy",
                        *audio, *metadata, destination], progress, "保留原声音轨", 95, 98, length)
    progress(99, "校验输出视频")
    result = probe(job, destination)
    if job.mode == "upscale" and (result.size != upscale_size(info.size) or result.rate != info.rate
                                  or abs(result.frames - length*info.rate) > 1.5):
        raise JobError("超分视频的尺寸、帧率或时长不匹配，已停止保存。")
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
    progress(1, "检查启动资源")
    if job.mode == "upscale":
        if not job.upscale_weights.is_file():
            raise JobError(f"缺少本地超分模型 {sr.WEIGHT_NAME}，请检查 models/super-resolution 文件夹。")
    else:
        from kukkiri import weights
        if weights.missing(job.weights, VERSION):
            raise JobError("本地模型文件不完整，请检查 Kukkiri 的 models 文件夹。")
    if job.kind == "video" and not (job.ffmpeg.is_file() and job.ffmpeg.with_name("ffprobe.exe").is_file()):
        raise JobError("找不到 FFmpeg 或 FFprobe，请检查本地安装。")
    # No crop extraction, image expansion or model initialization until this check passes.
    # Check again just before torch loads, since other jobs may have started meanwhile.
    budget = startup_budget(job, luma_resources.snapshot())
    with tempfile.TemporaryDirectory(dir=job.workspace, prefix="media-", ignore_cleanup_errors=True) as tmp:
        folder = Path(tmp)
        configure(job, folder)
        result = folder / ("result" + job.output.suffix)
        if job.kind == "image":
            restore_image(job, result, progress)
        else:
            restore_video(job, result, progress, budget)
        if not result.is_file() or not result.stat().st_size:
            raise JobError("未能生成有效文件。")
        publish(result, job.output)
    progress(100, "超分完成" if job.mode == "upscale" else "修复完成", eta=0)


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
    if "no space" in detail or "not enough disk" in detail:
        return "临时目录或输出目录磁盘空间不足。"
    return f"处理失败，请检查媒体文件及本地运行环境。{type(exc).__name__} {str(exc)[:180]}"


def memory_failure(exc):
    # Avoid importing torch during preflight. Recognize its OOM type and wrappers used by
    # CUDA, PyTorch and Kukkiri. Never infer memory pressure from arbitrary path digits.
    seen = set()
    while exc is not None and id(exc) not in seen:
        seen.add(id(exc))
        if isinstance(exc, MemoryError) or type(exc).__name__ == "OutOfMemoryError":
            return True
        if isinstance(exc, OSError) and (exc.errno == errno.ENOMEM or getattr(exc, "winerror", 0) in (8, 14, 1450, 1455)):
            return True
        if type(exc) is OSError and "[winerror 1455]" in str(exc).lower():
            return True
        if isinstance(exc, (RuntimeError, ImportError)) or type(exc).__name__ == "Explained":
            detail = str(exc).lower()
            if any(marker in detail for marker in (
                "out of memory", "outofmemoryerror", "cuda_error_out_of_memory",
                "cudaerrormemoryallocation", "not enough gpu memory", "ran out of system memory",
                "gb of gpu memory to restore", "gb of free system memory for its frames",
                "cannot allocate memory", "can't allocate memory", "std::bad_alloc", "[winerror 1455]",
                "cublas_status_alloc_failed", "cudnn_status_alloc_failed",
            )):
                return True
        exc = exc.__cause__
    return False


def error_payload(exc):
    if isinstance(exc, ResourceShortage):
        return {"error": str(exc), "code": "resource_shortage"}
    if memory_failure(exc):
        return {"error": "运行时显存或系统内存不足，请等待可用资源恢复后重试。", "code": "resource_shortage"}
    return {"error": error_message(exc)}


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
        emit(error_payload(exc))
        return 1
    finally:
        protocol.close()


if __name__ == "__main__":
    sys.exit(main())
