"""CPU-only x2 integration tests using the installed runtime and synthetic media."""
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import numpy as np
from PIL import Image, ImageOps, PngImagePlugin

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "engine"))
import worker
import super_resolution as sr

ENGINE = Path(os.environ.get("LUMA_ENGINE_DIR", ROOT.parent / "LTX-Repair" / "kukkiri"))
WEIGHTS = ENGINE / "models" / "super-resolution" / sr.WEIGHT_NAME
FFMPEG = ENGINE / "ffmpeg" / "ffmpeg.exe"


def double(rgb):
    return rgb.repeat(2, axis=0).repeat(2, axis=1)


class Nearest:
    def __call__(self, frame, on_tile=None):
        return sr.tiled_x2(frame, double, 32, on_tile)


class UpscaleTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="luma-x2-test-")
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.source = self.root / "透明 测试.png"
        self.output = self.root / "完成.png"
        rgb = np.random.default_rng(1).integers(0, 256, (43, 65, 4), dtype=np.uint8)
        exif = Image.Exif()
        exif[274] = 6
        Image.fromarray(rgb).save(self.source, exif=exif)
        self.events = []
        self.progress = worker.Progress(self.events.append)
        self.config = dict(kind="image", mode="upscale", source=str(self.source),
                           workspace=str(self.root), output=str(self.output), engineDir=str(ENGINE),
                           gpuMemory=2.4, rects=[dict(x=.1, y=.1, w=.5, h=.5)])
        self.status = {"ram": {"free": 6}, "commit": {"free": 6}, "gpu": {"free": 3},
                       "limits": worker.luma_resources.LIMITS}
        # The worker is normally single-use. Isolate its temporary directory and environment here.
        self.enterContext(patch.dict(os.environ, {"CUDA_VISIBLE_DEVICES": "-1", "OMP_NUM_THREADS": "2"}))
        self.enterContext(patch.object(tempfile, "tempdir", tempfile.tempdir))
        self.enterContext(patch.object(worker.luma_resources, "snapshot", return_value=self.status))

    def job(self, **extra):
        return worker.Job.parse({**self.config, **extra})

    def run_cpu(self, job, model=None):
        with patch.object(worker, "prepare_gpu", return_value=2.4), \
                patch.object(sr, "RealESRGAN", return_value=model or Nearest()) as load, \
                patch.dict(sys.modules, {"kukkiri": None}):
            worker.run(job, self.progress)
        load.assert_called_once_with(job.upscale_weights, tile=384)
        self.assertEqual(self.events[-1], {"progress": 100, "stage": "超分完成", "eta": 0})
        seq = [event["progress"] for event in self.events]
        self.assertEqual(seq, sorted(seq))
        self.assertFalse(list(self.root.glob("media-*")))

    def test_mode_and_budget(self):
        self.assertEqual(worker.Job.parse({k: v for k, v in self.config.items() if k != "mode"}).mode, "repair")
        for mode in ("x2", None, True, ["upscale"]):
            with self.assertRaisesRegex(worker.JobError, "模式"):
                self.job(mode=mode)
        for job in (self.job(), self.job(kind="video", output=str(self.root / "片段.mp4"))):
            self.assertEqual(job.rects, ())
            self.assertEqual(worker.startup_budget(job, self.status), 2.4)
            for key, threshold in (("ram", 6), ("commit", 6), ("gpu", 3)):
                with self.assertRaises(worker.ResourceShortage):
                    worker.startup_budget(job, {**self.status, key: {"free": threshold - .001}})
        with self.assertRaisesRegex(worker.JobError, "显存预算"):
            worker.startup_budget(self.job(gpuMemory=2.39), self.status)

    def test_preflight_before_torch_and_workspace(self):
        self.status["gpu"] = {"free": 2.99}
        with patch.object(worker.tempfile, "TemporaryDirectory") as folder, \
                patch.dict(sys.modules, {"torch": None, "kukkiri": None}), \
                self.assertRaises(worker.ResourceShortage) as raised:
            worker.run(self.job(), self.progress)
        self.assertEqual(worker.error_payload(raised.exception)["code"], "resource_shortage")
        folder.assert_not_called()

    def test_load_oom_is_retryable_and_bad_weights_are_permanent(self):
        for error, retry in [(RuntimeError("CUDA out of memory"), True), (MemoryError(), True),
                             (RuntimeError("incompatible state dict"), False)]:
            with patch.object(worker, "prepare_gpu", return_value=2.4), \
                    patch.object(sr, "RealESRGAN", side_effect=error), \
                    self.assertRaises(worker.JobError) as raised:
                worker.run(self.job(), self.progress)
            self.assertIs(raised.exception.__cause__, error)
            self.assertEqual(worker.error_payload(raised.exception).get("code"),
                             "resource_shortage" if retry else None)
        self.assertFalse(self.output.exists())
        self.assertFalse(list(self.root.glob("media-*")))

    def test_model_independence_full_image_alpha_and_orientation(self):
        engine = self.root / "独立环境"
        directory = engine / "models" / "super-resolution"
        directory.mkdir(parents=True)
        (engine / "python.exe").touch()
        job = self.job(engineDir=str(engine))
        with self.assertRaisesRegex(worker.JobError, "缺少本地超分模型"):
            worker.run(job, self.progress)
        (directory / sr.WEIGHT_NAME).touch()
        before = self.source.read_bytes()
        self.run_cpu(job)
        with Image.open(self.source) as source, Image.open(self.output) as result:
            oriented = ImageOps.exif_transpose(source)
            self.assertEqual(result.size, (86, 130))
            self.assertEqual(result.mode, "RGBA")
            np.testing.assert_array_equal(np.asarray(result.convert("RGB")), double(np.asarray(oriented.convert("RGB"))))
            alpha = oriented.getchannel("A").resize(result.size, Image.Resampling.LANCZOS)
            np.testing.assert_array_equal(np.asarray(result.getchannel("A")), np.asarray(alpha))
        self.assertEqual(before, self.source.read_bytes())
        with self.assertRaisesRegex(worker.JobError, "已存在"):
            self.job()

    def test_size_and_hdr_rejected_before_model(self):
        self.assertEqual(worker.upscale_size((4096, 4096)), (8192, 8192))
        with patch.object(worker, "prepare_gpu") as prepare:
            Image.new("RGB", (4097, 4)).save(self.source)
            with self.assertRaisesRegex(worker.JobError, "8192"):
                worker.restore_image(self.job(), self.output, self.progress)
            for code in (16, 18):
                metadata = PngImagePlugin.PngInfo()
                metadata.add(b"cICP", bytes((9, code, 0, 1)))
                Image.new("RGB", (8, 8)).save(self.source, pnginfo=metadata)
                with self.assertRaisesRegex(worker.JobError, "HDR"):
                    worker.restore_image(self.job(), self.output, self.progress)
            prepare.assert_not_called()

    def test_tiles_keep_pixel_phase_and_cover_odd_and_tiny_inputs(self):
        def check_even(crop):
            self.assertTrue(all(v % 2 == 0 for v in crop.shape[:2]))
            self.assertLessEqual(max(crop.shape[:2]), 96)
            return double(crop)
        for h, w in [(1, 1), (17, 32), (64, 64), (65, 67), (137, 191)]:
            rgb = np.random.default_rng(3).integers(0, 256, (h, w, 3), dtype=np.uint8)
            tiles = []
            result = sr.tiled_x2(rgb, check_even, 32, lambda n, total: tiles.append((n, total)))
            np.testing.assert_array_equal(result, double(rgb))
            self.assertEqual(tiles[-1], (len(tiles), len(tiles)))

    @unittest.skipUnless(WEIGHTS.is_file(), "Local x2plus checkpoint required")
    def test_real_cpu_x2plus(self):
        import torch
        torch.set_num_threads(2)
        with patch.object(torch, "load", wraps=torch.load) as read:
            model = sr.RealESRGAN(WEIGHTS, device="cpu", tile=32)
        read.assert_called_once_with(WEIGHTS, map_location="cpu", weights_only=True)
        rgb = np.full((31, 35, 3), (186, 91, 46), dtype=np.uint8)
        real = model(rgb)
        self.assertEqual(real.shape, (62, 70, 3))
        self.assertEqual(real.dtype, np.uint8)
        np.testing.assert_allclose(real.mean(axis=(0, 1)), (186, 91, 46), atol=7)
        self.run_cpu(self.job(), model)
        with Image.open(self.output) as result:
            self.assertEqual(result.size, (86, 130))
            self.assertEqual(result.mode, "RGBA")
        self.events.clear()
        job = self.video_job(start=.1, duration=.1)
        self.run_cpu(job, model)
        info = worker.probe(job, job.output)
        self.assertEqual((info.size, info.frames, info.audio), ((128, 96), 3, ("aac",)))

    def video_job(self, *, audio=True, hdr=False, rotated=False, **extra):
        source = self.root / "原始 视频.mp4"
        args = [FFMPEG, "-v", "error", "-nostdin", "-f", "lavfi", "-i", "testsrc2=s=64x48:r=30000/1001:d=0.8"]
        if audio:
            args.extend(["-f", "lavfi", "-i", "sine=duration=0.8", "-c:a", "aac"])
        if hdr:
            args.extend(["-bsf:v", "h264_metadata=transfer_characteristics=16:colour_primaries=9:matrix_coefficients=9"])
        subprocess.run([*args, "-c:v", "libx264", "-threads", "2", source], check=True, timeout=20)
        if rotated:
            rotated_file = self.root / "竖屏.mp4"
            subprocess.run([FFMPEG, "-v", "error", "-display_rotation:v:0", "90", "-i", source,
                            "-c", "copy", rotated_file], check=True, timeout=20)
            source = rotated_file
        return self.job(kind="video", source=str(source), output=str(self.root / "超分 结果.mp4"), **extra)

    def test_video_original_frame_rate_and_bitwise_audio(self):
        job = self.video_job()
        self.run_cpu(job)
        info = worker.probe(job, job.output)
        self.assertEqual((info.size, info.frames, info.audio), ((128, 96), 24, ("aac",)))
        self.assertEqual(info.rate, worker.Fraction(30000, 1001))
        self.assertTrue(any("fps" in event and "eta" in event for event in self.events))
        def audio(path):
            return subprocess.check_output([FFMPEG, "-v", "error", "-i", path, "-map", "0:a:0",
                                            "-c:a", "copy", "-f", "adts", "-"], timeout=10)
        self.assertEqual(audio(job.source), audio(job.output))

    def test_video_trim_and_rotation(self):
        job = self.video_job(rotated=True, start=.2, duration=.4)
        self.run_cpu(job)
        info = worker.probe(job, job.output)
        self.assertEqual((info.size, info.frames, info.audio, info.rotation), ((96, 128), 12, ("aac",), 0))
        self.assertEqual(info.rate, worker.Fraction(30000, 1001))

    def test_silent_video_trim_to_end(self):
        job = self.video_job(audio=False, start=.4)
        self.run_cpu(job)
        info = worker.probe(job, job.output)
        self.assertEqual((info.size, info.frames, info.audio), ((128, 96), 12, ()))

    def test_video_hdr_rejected(self):
        job = self.video_job(hdr=True)
        with patch.object(worker, "prepare_gpu") as prepare, self.assertRaisesRegex(worker.JobError, "HDR"):
            worker.run(job, self.progress)
        prepare.assert_not_called()
        self.assertFalse(job.output.exists())

    def test_stream_error_releases_pipes_and_never_publishes(self):
        job = self.video_job()
        def fail(_):
            raise RuntimeError("CUDA out of memory")
        with self.assertRaises(RuntimeError) as raised:
            self.run_cpu(job, fail)
        self.assertEqual(worker.error_payload(raised.exception)["code"], "resource_shortage")
        self.assertFalse(job.output.exists())
        self.assertFalse(list(self.root.glob("media-*")))
        self.assertTrue(job.source.is_file())


if __name__ == "__main__":
    unittest.main()
