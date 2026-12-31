"""CPU-only worker tests. Run with the Kukkiri Python executable, no model files are loaded."""
import json
import errno
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import numpy as np
from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "engine"))
import worker

ENGINE = Path(os.environ.get("LUMA_ENGINE_DIR", ROOT.parent / "LTX-Repair" / "kukkiri"))
RECT = dict(x=.25, y=.25, w=.5, h=.5)
REGIONS = [dict(x=.05, y=.3, w=.2, h=.4), dict(x=.75, y=.3, w=.2, h=.4)]


class FakeModel:
    def restore_canvas(self, clip):
        assert clip.dtype == np.uint8 and clip.shape[0] == 9
        assert clip.shape[1] % 32 == clip.shape[2] % 32 == 0
        assert np.array_equal(clip[0], clip[8])
        assert tuple(clip[4, 0, 0]) == (30, 20, 10)
        output = np.zeros_like(clip)
        output[4] = (40, 80, 240)  # BGR
        return output


class WorkerTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="luma-test-")
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.image = self.root / "原始 图片.png"
        Image.new("RGBA", (321, 201), (10, 20, 30, 130)).save(self.image)
        self.config = dict(kind="image", source=str(self.image), output=str(self.root / "结果.png"),
                           engineDir=str(ENGINE), workspace=str(self.root), rect=RECT, gpuMemory=16)
        self.events = []
        self.progress = worker.Progress(self.events.append)

    def job(self, **kwargs):
        return worker.Job.parse({**self.config, **kwargs})

    def test_geometry_and_validation(self):
        for rect in ((0, 0, 1, 1), (.84, .81, .16, .19), (.46, 0, .3, .2)):
            for size in ((301, 299), (1080, 1920), (1024, 66)):
                box = worker.selected_box(rect, size, video=True)
                context = worker.context_box(box, size, video=True)
                self.assertTrue(all(n % 2 == 0 for n in context + box))
                for i in (0, 1):
                    self.assertLessEqual(0, context[i])
                    self.assertLessEqual(context[i], box[i])
                    self.assertGreaterEqual(context[i+2], box[i+2])
                    self.assertLessEqual(context[i+2], size[i]+1)
        with self.assertRaises(worker.JobError):
            worker.selected_box((.1, .1, .01, .5), (500, 200))
        for bad in ({"rect": {**RECT, "w": 1}}, {"rect": {"x": None}},
                    {"strength": float("nan")}, {"duration": -1}, {"output": str(self.image)}):
            with self.assertRaises(worker.JobError):
                self.job(**bad)

    def test_photo_keeps_alpha_and_outside_box(self):
        job = self.job()
        with patch.object(worker, "prepare_gpu", return_value=10), patch.object(worker, "load_ltx", return_value=FakeModel()):
            worker.restore_image(job, job.output, self.progress)
        with Image.open(job.output) as result:
            self.assertEqual(result.size, (321, 201))
            self.assertEqual(result.getpixel((160, 100)), (240, 80, 40, 130))
            self.assertEqual(result.getpixel((0, 0)), (10, 20, 30, 130))
            self.assertEqual(result.getpixel((79, 100)), (10, 20, 30, 130))
            self.assertEqual(result.getpixel((242, 100)), (10, 20, 30, 130))
        self.assertEqual([e["progress"] for e in self.events], sorted(e["progress"] for e in self.events))

    def test_regions_override_legacy_rect_and_limit(self):
        self.assertEqual(self.job().rects, ((.25, .25, .5, .5),))
        self.assertIsNone(self.job(rects=[]).rect)
        self.assertEqual(len(self.job(rects=REGIONS*4).rects), 8)
        self.assertEqual(self.job(rects=REGIONS).rect, (.05, .3, .2, .4))
        for value in (None, RECT, [None], [RECT]*9, [RECT, {**RECT, "y": .8}]):
            with self.assertRaises(worker.JobError):
                self.job(rects=value)
        self.assertEqual(self.job(rects=[]).rects, ())

    def test_two_photo_regions_share_model_and_preserve_gap(self):
        job = self.job(rects=REGIONS)
        with patch.object(worker, "prepare_gpu", return_value=10), \
                patch.object(worker, "load_ltx", return_value=FakeModel()) as load:
            worker.restore_image(job, job.output, self.progress)
        load.assert_called_once()
        with Image.open(job.output) as result:
            for x in (50, 270):
                self.assertEqual(result.getpixel((x, 100)), (240, 80, 40, 130))
            self.assertEqual(result.getpixel((160, 100)), (10, 20, 30, 130))

    def test_jpeg_orientation_and_webp(self):
        for ext, size in (("jpeg", (100, 200)), ("webp", (200, 100))):
            source = self.root / f"oriented.{ext}"
            exif = Image.Exif()
            exif[274] = 6 if ext == "jpeg" else 1
            Image.new("RGB", (200, 100), (10, 20, 30)).save(source, exif=exif)
            job = self.job(source=str(source), output=str(self.root / f"{ext}.png"))
            with patch.object(worker, "prepare_gpu", return_value=9), patch.object(worker, "load_ltx", return_value=object()), \
                    patch.object(worker, "restore_photo_patch", return_value=Image.new("RGB", (size[0]//2, size[1]//2))):
                worker.restore_image(job, job.output, self.progress)
            with Image.open(job.output) as result:
                self.assertEqual(result.size, size)

    def test_auto_detection_filters_and_scales(self):
        def det(box, label=0):
            return SimpleNamespace(box=box, score=.9, label=label, mask=np.ones((8, 8), bool))
        a = det((10, 10, 50, 50))
        blocked = det((60, 60, 95, 90))
        detections = [a, a, det((0, 0, 50, 20), 1), blocked, det(blocked.box, 2)]
        regions = worker.detected_boxes(detections, (100, 100), (200, 300))
        self.assertEqual(len(regions), 1)
        self.assertEqual(regions[0][0], (20, 30, 100, 150))
        self.assertEqual(regions[0][1].size, (80, 120))

    def test_missing_detection_never_restores_entire_image(self):
        job = self.job(rect=None)
        with patch.object(worker, "prepare_gpu", return_value=8), patch.object(worker, "detect_image", return_value=[]), \
                patch.object(worker, "load_ltx") as load:
            with self.assertRaisesRegex(worker.JobError, "手动框选"):
                worker.restore_image(job, job.output, self.progress)
            load.assert_not_called()
        self.assertFalse(job.output.exists())

    def test_jsonl_errors_and_no_overwrite(self):
        config = self.root / "任务.json"
        config.write_text(json.dumps({**self.config, "output": str(self.image)}), encoding="utf8")
        p = subprocess.run([ENGINE / "python.exe", "-B", "-u", worker.__file__, config],
                           capture_output=True, encoding="utf8", timeout=20)
        self.assertNotEqual(p.returncode, 0)
        self.assertIn("已存在", json.loads(p.stdout)["error"])
        other = self.root / "unrelated"
        other.write_bytes(b"initial")
        with self.assertRaises(FileExistsError):
            worker.publish(self.image, other)
        self.assertEqual(other.read_bytes(), b"initial")

    def test_copy_across_volumes_is_exclusive_and_atomic(self):
        dest = self.root / "copied.png"
        worker.copy_across_volumes(self.image, dest)
        self.assertEqual(dest.read_bytes(), self.image.read_bytes())
        protected = self.root / "existing.png"
        protected.write_bytes(b"existing")
        with self.assertRaises(FileExistsError):
            worker.copy_across_volumes(self.image, protected)
        self.assertEqual(protected.read_bytes(), b"existing")
        failure = self.root / "failed.png"
        with patch.object(worker.shutil, "copyfileobj", side_effect=OSError("no space")):
            with self.assertRaises(OSError):
                worker.copy_across_volumes(self.image, failure)
        self.assertFalse(failure.exists())
        self.assertFalse(list(self.root.glob("*.partial")))

    @unittest.skipUnless(os.name == "nt", "Windows handle cleanup on cancellation")
    def test_abort_mid_copy_does_not_leak_partial(self):
        dest = self.root / "aborted.png"
        code = """
import os, sys, shutil
from pathlib import Path
sys.path.insert(0, sys.argv[1])
import worker
def cancel(src, out, **kwargs):
    out.write(b'partial')
    out.flush()
    os._exit(7)
shutil.copyfileobj = cancel
worker.copy_across_volumes(Path(sys.argv[2]), Path(sys.argv[3]))
"""
        p = subprocess.run([ENGINE / "python.exe", "-B", "-c", code, ROOT / "engine", self.image, dest],
                           timeout=20)
        self.assertEqual(p.returncode, 7)
        self.assertFalse(dest.exists())
        self.assertFalse(list(self.root.glob("*.partial")))

    def status(self, ram=10, commit=14, gpu=20):
        return {"ram": {"free": ram, "total": 32}, "commit": {"free": commit, "total": 64},
                "gpu": {"free": gpu, "total": 24, "name": "RTX"}, "limits": worker.luma_resources.LIMITS}

    def test_check_budget_before_loading_torch(self):
        with patch.object(worker.luma_resources, "snapshot", return_value=self.status(gpu=2)) as snapshot:
            with self.assertRaisesRegex(worker.JobError, "^启动资源不足.*显存"):
                worker.prepare_gpu(self.job())
            snapshot.assert_called_once()

    def test_low_resources_before_work_folder_creation(self):
        with patch.object(worker.luma_resources, "snapshot", return_value=self.status(commit=1)), \
                patch.object(worker.tempfile, "TemporaryDirectory") as temp:
            with self.assertRaises(worker.ResourceShortage) as shortage:
                worker.run(self.job(), self.progress)
        temp.assert_not_called()
        self.assertEqual(worker.error_payload(shortage.exception)["code"], "resource_shortage")
        self.assertFalse(self.job().output.exists())

    def test_only_temporary_resource_failures_are_retryable(self):
        OutOfMemoryError = type("OutOfMemoryError", (RuntimeError,), {})
        wrapped = RuntimeError("inference failed")
        wrapped.__cause__ = OutOfMemoryError("allocation failed")
        commit_error = OSError("页面文件太小")
        commit_error.winerror = 1455
        for exc in (MemoryError(), OutOfMemoryError(), wrapped, commit_error, OSError(errno.ENOMEM, "RAM"),
                    RuntimeError("CUDA out of memory"), RuntimeError("CUDA_ERROR_OUT_OF_MEMORY"),
                    RuntimeError("DefaultCPUAllocator: can't allocate memory")):
            with self.subTest(exc=exc):
                self.assertEqual(worker.error_payload(exc)["code"], "resource_shortage")
        for exc in (FileNotFoundError("1455.png"), ValueError("bad rect"), OSError(errno.ENOSPC, "no space"),
                    RuntimeError("CUDA driver version is insufficient"), worker.JobError("缺少模型"),
                    RuntimeError("failed to decode frame 1455"), PermissionError("xx")):
            with self.subTest(exc=exc):
                self.assertNotIn("code", worker.error_payload(exc))
        for job, status in ((self.job(gpuMemory=3), self.status()), (self.job(), {**self.status(), "gpu": None})):
            with self.assertRaises(worker.JobError) as invalid:
                worker.startup_budget(job, status)
            self.assertNotIn("code", worker.error_payload(invalid.exception))

    def test_actual_jsonl_resources_in_isolated_process(self):
        config = self.root / "job.json"
        config.write_text(json.dumps(self.config), encoding="utf-8")
        source = """
import sys
sys.path.insert(0, sys.argv.pop(1))
import worker
status = worker.json.loads(sys.argv.pop(1))
worker.luma_resources.snapshot = lambda: status
sys.exit(worker.main())
"""
        p = subprocess.run([ENGINE / "python.exe", "-I", "-B", "-c", source, ROOT / "engine",
                            json.dumps(self.status(ram=2)), config], capture_output=True, timeout=20, encoding="utf8")
        self.assertNotEqual(p.returncode, 0)
        events = [json.loads(line) for line in p.stdout.splitlines()]
        self.assertEqual(events[-1]["code"], "resource_shortage")
        self.assertIn("物理内存", events[-1]["error"])
        self.assertFalse(self.job().output.exists())

    @unittest.skipUnless(os.name == "nt", "Windows cross-process initialization guard")
    def test_cross_process_init_reservation_and_release(self):
        source = """
import sys
sys.path.insert(0, sys.argv[1])
import worker
try:
    with worker.cache_guard(worker.Path(sys.argv[2]), 'detector'):
        print('entered')
except worker.ResourceShortage as e:
    print(worker.error_payload(e)['code'])
"""
        def child():
            return subprocess.check_output([ENGINE / "python.exe", "-I", "-B", "-c", source,
                                            ROOT / "engine", self.root], timeout=20).strip()
        with worker.cache_guard(self.root, "detector"):
            self.assertEqual(child(), b"resource_shortage")
            with worker.cache_guard(self.root, "primary"):
                pass
        self.assertEqual(child(), b"entered")

    @unittest.skipUnless(os.name == "nt", "Windows cross-process initialization guard")
    def test_staged_auto_only_locks_initialization(self):
        from kukkiri import remaster
        job = self.job(kind="video", rects=[], output=str(self.root / "auto.mp4"))

        def staged(*args, progress, **kwargs):
            for phase, pct, held in (("preparing", 0, "detector"), ("detect", 1, None),
                                     ("preparing", 15, None), ("ltx", 25, None),
                                     ("preparing", 85, "primary"), ("remaster", 92, None)):
                progress(remaster.ProgressEvent(pct, phase))
                for category in ("detector", "primary"):
                    if category == held:
                        with self.assertRaisesRegex(worker.ResourceShortage, "引擎初始化"):
                            with worker.cache_guard(job.weights, category):
                                pass
                    else:
                        with worker.cache_guard(job.weights, category):
                            pass
            return SimpleNamespace(frames_touched=1)

        with patch.object(remaster, "remaster", staged):
            worker.restore_auto(job, job.source, job.output, self.progress)

    def test_startup_budget_targets_individual_shortages(self):
        for key, label in (("ram", "可用物理内存"), ("commit", "可提交内存"), ("gpu", "可用显存")):
            status = self.status(**{key: 3.456})
            with self.assertRaisesRegex(worker.JobError, "^启动资源不足") as caught:
                worker.startup_budget(self.job(), status)
            message = str(caught.exception)
            self.assertIn(label, message)
            self.assertIn("3.45 GiB", message)
            self.assertEqual(message.count("至少需要"), 1)
        with self.assertRaisesRegex(worker.JobError, "^启动资源不足.*物理内存.*可提交内存.*显存") as caught:
            worker.startup_budget(self.job(), self.status(ram=5.9999, commit=2, gpu=5.3999))
        self.assertIn("5.99 GiB", str(caught.exception))
        self.assertIn("5.39 GiB", str(caught.exception))

    def test_startup_budget_exact_thresholds_and_user_cap(self):
        self.assertAlmostEqual(worker.startup_budget(self.job(), self.status(6, 6, 5.4)), 4.8)
        self.assertEqual(worker.startup_budget(self.job(), self.status()), 16)
        self.assertAlmostEqual(worker.startup_budget(self.job(gpuMemory=0), self.status()), 19.4)
        with self.assertRaisesRegex(worker.JobError, "^启动资源不足.*显存预算"):
            worker.startup_budget(self.job(gpuMemory=3), self.status())
        video = dict(kind="video", output=str(self.root / "视频.mp4"))
        self.assertAlmostEqual(worker.startup_budget(self.job(**video), self.status(6, 6, 5.4)), 4.8)
        auto = self.job(**video, rect=None)
        self.assertAlmostEqual(worker.startup_budget(auto, self.status(6, 6, 8)), 7.4)
        with self.assertRaisesRegex(worker.JobError, "^启动资源不足.*8 GiB"):
            worker.startup_budget(auto, self.status(gpu=7.999))

    def test_probe_unavailable_is_not_zero(self):
        with patch.object(worker.luma_resources, "memory", return_value=(None, None)), \
                patch.object(worker.sp, "check_output", side_effect=FileNotFoundError()):
            status = worker.luma_resources.snapshot()
        self.assertTrue(all(status[key] is None for key in ("ram", "commit", "gpu")))
        with self.assertRaisesRegex(worker.JobError, "^无法读取.*物理内存.*可提交内存.*显存"):
            worker.startup_budget(self.job(), status)

    def test_nvidia_values_are_exact_gib(self):
        with patch.object(worker.sp, "check_output", return_value=b"6977, 24455, NVIDIA GeForce RTX 5090 D v2\r\n") as call:
            self.assertEqual(worker.luma_resources.gpu(),
                             {"free": 6977/1024, "total": 24455/1024, "name": "RTX 5090 D v2"})
            self.assertIn("0", call.call_args.args[0])
        for raw in (b"N/A, 20000, RTX", b"0, 0, RTX", b"bad", b"NaN, 3, RTX"):
            with patch.object(worker.sp, "check_output", return_value=raw):
                self.assertIsNone(worker.luma_resources.gpu())

    def test_isolated_probe_contract(self):
        proc = subprocess.run([ENGINE / "python.exe", "-I", "-S", "-B", ROOT / "engine" / "luma_resources.py"],
                              cwd=self.root, capture_output=True, encoding="utf-8", timeout=12, check=True)
        self.assertEqual(len(proc.stdout.splitlines()), 1)
        status = json.loads(proc.stdout)
        self.assertEqual(set(status), {"ram", "commit", "gpu", "limits"})
        self.assertEqual(status["limits"], {"ram": 6, "commit": 6, "autoVideo": 8, "other": 5.4, "upscale": 3})
        for key in ("ram", "commit", "gpu"):
            if status[key] is not None:
                self.assertTrue(0 <= status[key]["free"] <= status[key]["total"])
        if os.name == "nt":
            self.assertIsNotNone(status["ram"])
            self.assertIsNotNone(status["commit"])

    def make_video(self, audio):
        path = self.root / "视频 test.mp4"
        args = [ENGINE / "ffmpeg" / "ffmpeg.exe", "-v", "error", "-nostdin", "-f", "lavfi",
                "-i", "color=c=red:s=320x240:r=30000/1001:d=1.2"]
        if audio:
            args += ["-f", "lavfi", "-i", "sine=frequency=400:duration=1.2", "-c:a", "aac"]
        subprocess.run([*args, "-c:v", "libx264", "-threads", "2", "-preset", "ultrafast", path],
                       check=True, timeout=15)
        return path

    def test_manual_video_clip_preserves_audio_and_only_overlays_selection(self):
        path = self.make_video(True)
        job = self.job(kind="video", source=str(path), output=str(self.root / "结果.mp4"),
                       start=.2, duration=.6)
        def fake_clip(model, src, out, *_):
            subprocess.run([job.ffmpeg, "-v", "error", "-i", src, "-vf", "drawbox=c=blue:t=fill",
                            "-c:v", "libx264", "-threads", "2", out], check=True, timeout=20)
        with patch.object(worker, "prepare_gpu", return_value=8), patch.object(worker, "load_ltx"), \
                patch.object(worker, "restore_clip", fake_clip):
            worker.restore_video(job, job.output, self.progress)
        info = worker.probe(job, job.output)
        self.assertEqual((info.size, info.frames, info.audio), ((320, 240), 18, ("aac",)))
        self.assertEqual(info.rate, worker.Fraction(30000, 1001))
        raw = subprocess.check_output([job.ffmpeg, "-v", "error", "-i", job.output, "-vf", "select=eq(n\\,16)",
                                       "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], timeout=15)
        frame = np.frombuffer(raw, np.uint8).reshape(240, 320, 3)
        self.assertGreater(frame[20, 20, 0], 220)
        self.assertGreater(frame[120, 160, 2], 220)

    def test_multi_video_one_model_one_composite_and_no_change_in_gap(self):
        job = self.job(kind="video", source=str(self.make_video(True)), output=str(self.root / "multiple.mp4"),
                       start=.15, duration=.6, rects=REGIONS)
        def blue(model, src, out, count, advance):
            self.assertIs(model, identity)
            subprocess.run([job.ffmpeg, "-v", "error", "-i", src, "-vf", "drawbox=c=blue:t=fill",
                            "-c:v", "libx264", "-threads", "2", out], check=True, timeout=20)
            advance(count)
        identity = object()
        with patch.object(worker, "prepare_gpu", return_value=8), \
                patch.object(worker, "load_ltx", return_value=identity) as load, \
                patch.object(worker, "restore_clip", side_effect=blue) as clips, \
                patch.object(worker, "transcode", wraps=worker.transcode) as encodes:
            worker.restore_video(job, job.output, self.progress)
        load.assert_called_once()
        self.assertEqual(clips.call_count, 2)
        self.assertEqual(encodes.call_count, 2)  # One multi-output crop pass, one final composite.
        self.assertEqual(worker.probe(job, job.output).audio, ("aac",))
        raw = subprocess.check_output([job.ffmpeg, "-v", "error", "-i", job.output, "-frames:v", "1",
                                       "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], timeout=15)
        frame = np.frombuffer(raw, np.uint8).reshape(240, 320, 3)
        self.assertGreater(frame[120, 50, 2], 220)
        self.assertGreater(frame[120, 270, 2], 220)
        self.assertGreater(frame[120, 160, 0], 220)
        events = [e["progress"] for e in self.events]
        self.assertEqual(events, sorted(events))

    def test_eight_video_rectangles_use_one_final_encode(self):
        boxes = [dict(x=.25*(i % 4), y=.5*(i//4), w=.18, h=.25) for i in range(8)]
        job = self.job(kind="video", source=str(self.make_video(False)), output=str(self.root / "eight.mp4"),
                       duration=.2, rects=boxes)
        def identity(model, crop, restored, count, advance):
            shutil.copyfile(crop, restored)
            advance(count)
        with patch.object(worker, "prepare_gpu", return_value=8), patch.object(worker, "load_ltx") as load, \
                patch.object(worker, "restore_clip", side_effect=identity) as clips, \
                patch.object(worker, "transcode", wraps=worker.transcode) as encodes:
            worker.restore_video(job, job.output, self.progress)
        self.assertEqual(clips.call_count, 8)
        load.assert_called_once()
        self.assertEqual(encodes.call_count, 2)
        self.assertEqual(worker.probe(job, job.output).frames, 6)

    def test_auto_video_short_section_no_audio(self):
        path = self.make_video(False)
        job = self.job(kind="video", rect=None, source=str(path), output=str(self.root / "结果.mp4"),
                       start=.4, duration=0)
        def fake_auto(job, src, out, *_):
            shutil.copyfile(src, out)
        with patch.object(worker, "prepare_gpu", return_value=10), patch.object(worker, "restore_auto", fake_auto):
            worker.restore_video(job, job.output, self.progress)
        info = worker.probe(job, job.output)
        self.assertEqual((info.size, info.frames, info.audio), ((320, 240), 24, ()))

    def test_native_cpu_streaming_and_untrimmed_audio(self):
        path = self.make_video(True)
        job = self.job(kind="video", source=str(path), output=str(self.root / "untrimmed.mp4"))
        # Exercise the actual PyAV and Kukkiri clip adapter, substituting only the GPU model.
        class Identity:
            def restore_canvas(self, clip, lead=None):
                assert clip.device.type == "cpu"
                return clip.numpy()

        with patch.dict(os.environ, {"CUDA_VISIBLE_DEVICES": "-1", "OMP_NUM_THREADS": "2"}), \
                patch.object(worker, "prepare_gpu", return_value=8), \
                patch.object(worker, "load_ltx", return_value=Identity()):
            worker.restore_video(job, job.output, self.progress)
        before, after = worker.probe(job, path), worker.probe(job, job.output)
        self.assertEqual((before.size, before.rate, before.frames), (after.size, after.rate, after.frames))
        self.assertTrue(any("fps" in event for event in self.events))
        def audio(media):
            return subprocess.check_output([job.ffmpeg, "-v", "error", "-i", media, "-map", "0:a:0",
                                            "-c:a", "copy", "-f", "adts", "-"], timeout=15)
        self.assertEqual(audio(path), audio(job.output))


if __name__ == "__main__":
    unittest.main()
