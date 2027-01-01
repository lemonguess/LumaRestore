# LumaRestore

[简体中文](README.md) · **English** · [日本語](README.ja.md)

LumaRestore uses **Kiyo-LTX** to repair mosaic pixelation and **Real-ESRGAN** to upscale entire photos and videos by **2×**. Both models run locally on Windows. No subscription or API key is required.

| Use case | Model | What it processes | Free VRAM required to start |
| --- | --- | --- | --- |
| **Mosaic repair** | [Kiyo-LTX v1.2](https://github.com/treehog2/kukkiri/blob/v0.19.9/docs/kiyo-ltx.md), based on [LTX-2.5](https://huggingface.co/Lightricks/LTX-2.5) | Reconstructs detail in automatically detected areas or up to eight fixed rectangles. | **8 GiB** for video with automatic detection. **5.4 GiB** for photos or video with fixed selections. |
| **HD super-resolution (2×)** | [Real-ESRGAN x2plus](https://github.com/xinntao/Real-ESRGAN/releases/tag/v0.2.1) | Enhances edges and textures while doubling both dimensions, from 1080p to 4K or from 4K to 8K. | **3 GiB** for photos or video. |

**Want to repair and upscale the same file?** Run two separate jobs. First export the result of **局部修复** (Mosaic repair), then import that file and choose **超分放大** (HD super-resolution).

Both modes also require at least **6 GiB of available physical RAM** and **6 GiB of remaining Windows commit capacity**. These are startup thresholds. Model warm-up and large regions can still exhaust memory.

> **AI-generated details are estimates.** They may differ from what the mosaic concealed. Only edit material you have permission to process. Avoid using generated details to identify people or establish facts. Label AI-restored material when sharing it and follow the terms of each model and tool.

![LumaRestore video preview with Kiyo-LTX automatic mosaic detection and export range controls](docs/workbench.png)

Scrub the timeline below the preview to choose a starting point. To try a five-second repair, click **从 … 开始** (Start here), **试修 5 秒** (Try 5 seconds), then **开始修复** (Start repair).

<details>
<summary>Show the 2× super-resolution controls and output dimensions</summary>

![Super-resolution settings with input and expected output dimensions](docs/upscale.jpg)

The upscaling screenshot uses an [original landscape image](docs/artwork.md) and simulated hardware readings. The welcome screen uses the same landscape to demonstrate the slider, with a downsampled version on the left and the original on the right.

</details>

## Installation

You need **Windows x64**, an **NVIDIA GPU with CUDA support** and the Windows runtime from [Kukkiri 0.19.9](https://github.com/treehog2/kukkiri/releases/tag/v0.19.9). Install the runtime and weights separately. The repository and portable build exclude both.

1. Install a trusted copy of Kukkiri. Keep its bundled Python, FFmpeg and `models` folder together. Install the models for the features you need.
   - For mosaic repair, use Kukkiri to install [Kiyo-LTX v1.2](https://github.com/treehog2/kukkiri/blob/v0.19.9/docs/kiyo-ltx.md) and the required detection models.
   - For super-resolution, download `RealESRGAN_x2plus.pth` from the [Real-ESRGAN v0.2.1 release](https://github.com/xinntao/Real-ESRGAN/releases/tag/v0.2.1) and place it at `models/super-resolution/RealESRGAN_x2plus.pth` under the engine folder. You can use this mode without Kiyo-LTX weights.
2. Double-click `LumaRestore.exe` in the portable folder or [build from source](#build-and-test-from-source). Copy the entire folder when moving the portable app.
3. The interface is in Simplified Chinese. Open **偏好设置** (Preferences) at the lower left or press **Ctrl + ,**. Under **Kukkiri 引擎目录**, choose the folder containing `python.exe`, `ffmpeg` and `models`. LumaRestore runs programs from that folder to read and process files. Choose a trusted installation. You can also set `LUMA_ENGINE_DIR` before first launch. A saved path takes precedence.
4. Choose separate, writable local folders for **输出文件夹** (output) and **工作区文件夹** (workspace). Leave room for temporary video files and keep personal files out of the app's `luma-*` task folders.

Drag local files into the workspace or press **Ctrl + O** to select several at once. Supported formats include PNG, JPEG, WebP, BMP and TIFF still images, plus MP4, MOV, MKV and WebM video. Playback and processing depend on the codecs inside the container.

## Mosaic repair with Kiyo-LTX

Select a file and choose **局部修复** under **处理设置** (Processing settings) on the right.

1. **Choose the area.** Use **自动检测** (Automatic detection) for moving mosaics. Increase sensitivity if the detector misses an area. The detector skips some content by design. See [Kukkiri's limitations](https://github.com/treehog2/kukkiri#limitations). For a mosaic that stays in one place, choose **手动画框** (Draw rectangles).
2. **Try a short clip.** Video jobs cover the entire file by default. Scrub to a starting point, click **从 … 开始** (Start here), then **试修 5 秒** to select a five-second sample. Choose **整片** to reset the range.
3. **Run and compare.** Click **开始修复** (Start repair) or **加入队列** (Add to queue). When processing finishes, drag the comparison slider to inspect the result. For a clip, the source side starts at the selected time. Click **查看导出文件** to locate the export in File Explorer or **新建副本再次处理** to try different settings on a copy.

### Working with fixed selections

Drag in an empty area of the preview to add a rectangle. Hold **Shift** while dragging to overlap an existing selection. Each job supports up to **eight rectangles**, each at least **12 × 12 source pixels**. They stay in the same position throughout the selected time range.

| Action | Control |
| --- | --- |
| Select or move | Click inside a rectangle or choose its number in the list. Drag inside it to move it. |
| Resize | Drag an edge or corner. |
| Undo | Click **撤销** or press **Ctrl + Z**. This also reverses **清空** (Clear all). |
| Redo | Click **重做** or press **Ctrl + Shift + Z** or **Ctrl + Y**. |
| Delete the selected rectangle | Press **Delete**. |
| Cancel a drag or deselect | Press **Esc**. |

SQLite saves the current selections. Undo history belongs to the current editing session and clears when you switch jobs or restart the app.

For video, the worker loads the model once, processes the selected regions in sequence and blends them back into the source frames. For photos, it repeats the image to form a short frame sequence and blends the selected areas from the middle frame into the original.

### Video preview and export limits

- The thumbnail and preview show the actual first frame when you import a video or switch jobs. If it is black, scrub forward to see later frames. Return to zero to see the first frame again.
- For videos the player cannot open directly, LumaRestore can generate a local preview proxy. If such a file exceeds **60 seconds or 256 MiB**, only a still preview is available. For precise seeking, convert the source to an MP4 with H.264 video and AAC audio.
- Both processing modes target **SDR video**. Convert HDR sources to SDR first. Fixed-region repair re-encodes video at a constant frame rate. Full-length exports preserve compatible audio tracks when possible. Trimmed exports re-encode audio as AAC. Subtitles are omitted and some metadata may be lost.

## HD super-resolution with Real-ESRGAN (2×)

Choose **超分放大** under **处理设置**. The panel shows the source and expected output dimensions. Each row below is a separate example of a single pass.

| Input | Output |
| --- | --- |
| 1920 × 1080 (1080p) | 3840 × 2160 (4K UHD) |
| 3840 × 2160 (4K UHD) | 7680 × 4320 (8K UHD) |

The longest edge can be up to **4096 pixels on input** and **8192 pixels on output**. Each frame has four times as many pixels after upscaling. Allow extra disk space, especially for long videos.

Click **开始超分** (Start upscaling) or **加入队列**. For high-resolution video, use **试跑 5 秒** to estimate processing time from a short sample. Super-resolution covers the entire frame. Switch back to **局部修复** to resume editing your saved selections.

- **Photos** export as PNG with transparency preserved. Convert HDR images to SDR before upscaling.
- **Videos** are processed in tiles and encoded frame by frame as H.264 MP4. Variable-frame-rate footage exports at a constant rate based on the source average. Fine details can flicker between frames.

Set the preferred mode for future imports in **偏好设置 → 新任务默认值** (Preferences → New task defaults).

## Queue and resources

**开始全部** (Start all) submits ready jobs in the current category. It skips manual repair jobs without a selection and upscale jobs that exceed the size limit.

- **Concurrency.** Open **偏好设置 → 任务队列** or click the running task count at the top of the workspace. **任务并发数** sets a limit of **1–4** simultaneous jobs. Start with the default of **1**. Raising it lets more jobs start if resources permit. Lowering it lets running jobs finish.
- **Resource readings.** The lower-left panel shows free VRAM, available physical RAM and remaining Windows commit capacity in GiB. Commit capacity is the additional memory Windows can promise to applications. Each bar shows the proportion available. The right panel flags shortages using the same readings. Values refresh every seven seconds or when you click **刷新资源**.
- **Scheduling.** Individual jobs, batches and retries follow queue order. Before each start, the scheduler checks all three resources and accounts for running jobs' reservations. Concurrent jobs share the available VRAM budget. If the first job has to wait, it keeps its place and the queue checks again every seven seconds.
- **Retries.** Memory shortages and conflicts during engine cache initialization return a job to the queue. The first retry waits seven seconds. Subsequent delays double up to five minutes. Each retry starts from the beginning. A missing source or corrupt file marks the job as failed and lets the queue advance. Hover over the task status to see the previous error.
- **Progress.** The task list shows the current stage and progress. The right panel shows processing speed and estimated time remaining when the worker reports them. Loading models and preparing TensorRT for the first time can take a while. Avoid initializing the same engine in another app during that first run.
- **Pause and cancel.** **暂停排队** pauses new starts while active jobs continue. **继续队列** resumes scheduling. You can cancel individual waiting or running jobs. Interrupted jobs return to the ready state after a restart and must be started again.

## Files and cleanup

| Item | Default location or behavior |
| --- | --- |
| Exports | `LumaRestore\Output` under your Windows Videos folder. Photos use PNG and videos use MP4. A random suffix keeps exports separate from the originals. |
| Workspace | `LumaRestore\Workspace` under Videos. Each attempt gets its own temporary folder. Long, high-resolution videos and multiple selections need more space. |
| Automatic cleanup | Off by default. Choose 1, 3, 7, 14, 30, 60 or 90 days under **定时清理**. Checks run at startup and hourly while the app is open. |
| Preferences and history | `%APPDATA%\LumaRestore\studio.sqlite` stores settings, task paths, selections and progress. Removing a task from the list leaves the original and export intact. |
| Preview cache | `previews` in the same application data folder. At the next launch the app attempts to remove its generated thumbnails and proxies. |
| New jobs | Mosaic repair, automatic detection, standard sensitivity and strength 0.90. The default VRAM budget is 16 GB. The worker adjusts it to available memory. Peak usage also depends on the driver and other jobs. |

Retention starts when an attempt ends. Cleanup only removes registered workspaces whose ownership marker and directory identity still match the SQLite record. It skips active jobs, links and protected source or output paths. The current policy also applies to registered folders in previous workspaces. Closing the app stops all scheduled checks.

## Build and test from source

Use **Node.js 24 and npm on Windows x64**. Initial dependency installation and the Electron runtime download require an internet connection.

```powershell
npm ci
npm start
```

<details>
<summary>Build commands, test fixtures and GPU verification</summary>

| Command | What it does |
| --- | --- |
| `npm run check` | Runs TypeScript checks, builds with Vite and runs the Node tests. |
| `npm run format` | Formats the frontend, main process and JavaScript tooling with Prettier. |
| `npm run package` | Runs the checks and assembles `release\LumaRestore`. Close the portable app before rebuilding it. |
| `npm run smoke` | Opens a hidden window to test concurrency settings, first-frame previews, multi-region undo, resource waits, progress and result comparison. With the upscale model present it also checks mode switching and output dimensions. Test data and screenshots go in `.local`. |

For media integration tests, set `LUMA_ENGINE_DIR` or install the engine at `LTX-Repair\kukkiri` alongside the project folder. The relevant Node tests skip when FFmpeg is unavailable. Set `LUMA_TEST_VIDEO` to a short, directly playable clip to exercise playback, pause and seeking.

Set `LUMA_ENGINE_DIR` to your engine folder and use its Python interpreter to run the worker tests.

```powershell
& (Join-Path $env:LUMA_ENGINE_DIR 'python.exe') -B tests/test_worker.py -v
& (Join-Path $env:LUMA_ENGINE_DIR 'python.exe') -B tests/test_super_resolution.py -v
```

Automated tests use isolated directories, CPU media processing and model stand-ins. If the x2plus weights are available, the suite also runs real inference on a small image using the CPU. To assess output quality and performance on your GPU, process a short sample with enough memory available.

</details>

## Code layout and credits

| Path | Responsibility |
| --- | --- |
| `src/` | React workspace, preview controls, preferences and TypeScript interfaces. |
| `desktop/main.cjs` and `desktop/preload.cjs` | Electron windows, context isolation, native file pickers and a limited IPC interface. The renderer has no direct Node.js access. |
| `desktop/media.cjs` | Local media protocol, range requests, thumbnails and preview proxies keyed by task ID. |
| `desktop/store.cjs` | SQLite transactions, startup recovery and workspace cleanup. |
| `desktop/queue.cjs` and `desktop/resources.cjs` | Concurrent scheduling, resource checks, cancellation and progress. |
| `engine/worker.py` | One process per job, with status updates over JSON Lines. It validates results before export and uses an exclusively created temporary file when copying across drives. |
| `engine/super_resolution.py` | PyTorch loading for the local x2plus weights, tiled inference and blending of overlapping edges. |
| `scripts/` and `tests/` | Portable packaging, window-based smoke tests and Node and Python regression tests. |

The interface uses React and [Lucide](https://github.com/lucide-icons/lucide). The portable build retains Electron runtime notices and frontend dependency licenses. [Kukkiri](https://github.com/treehog2/kukkiri), Kiyo-LTX and [Real-ESRGAN](https://github.com/xinntao/Real-ESRGAN) are installed separately and remain subject to their respective licenses.
