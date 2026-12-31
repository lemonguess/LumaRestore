"""Independent, local Real-ESRGAN x2plus inference. Import torch only after preflight."""
from __future__ import annotations

import math

import numpy as np


WEIGHT_NAME = "RealESRGAN_x2plus.pth"
MAX_OUTPUT_EDGE = 8192


def _network():
    """Define the RRDB network with parameter paths matching the x2plus checkpoint."""
    import torch
    from torch import nn
    from torch.nn import functional as F

    def conv(inputs, outputs=64):
        return nn.Conv2d(inputs, outputs, kernel_size=3, padding=1)

    class Dense(nn.Module):
        def __init__(self):
            super().__init__()
            for i in range(5):
                self.add_module(f"conv{i+1}", conv(64 + 32*i, 64 if i == 4 else 32))

        def forward(self, x):
            features = x
            for layer in (self.conv1, self.conv2, self.conv3, self.conv4):
                extra = F.leaky_relu(layer(features), 0.2, inplace=True)
                features = torch.cat((features, extra), dim=1)
            return x + self.conv5(features) * 0.2

    class Block(nn.Module):
        def __init__(self):
            super().__init__()
            self.rdb1, self.rdb2, self.rdb3 = Dense(), Dense(), Dense()

        def forward(self, x):
            return x + 0.2 * self.rdb3(self.rdb2(self.rdb1(x)))

    class X2(nn.Module):
        def __init__(self):
            super().__init__()
            self.conv_first = conv(12)
            self.body = nn.Sequential(*(Block() for _ in range(23)))
            self.conv_body = conv(64)
            self.conv_up1, self.conv_up2 = conv(64), conv(64)
            self.conv_hr, self.conv_last = conv(64), conv(64, 3)

        def forward(self, rgb):
            base = self.conv_first(F.pixel_unshuffle(rgb, 2))
            x = base + self.conv_body(self.body(base))
            for layer in (self.conv_up1, self.conv_up2):
                x = F.leaky_relu(layer(F.interpolate(x, scale_factor=2, mode="nearest")), 0.2, inplace=True)
            return self.conv_last(F.leaky_relu(self.conv_hr(x), 0.2, inplace=True))

    return X2()


def _blend(previous, current):
    """Blend a narrow overlap along axis zero. Never allocate a full float image."""
    weight = (np.arange(len(current), dtype=np.float32) + 1) / (len(current) + 1)
    weight = weight[:, None, None]
    current[:] = np.rint(previous * (1 - weight) + current * weight)


def tiled_x2(rgb, predict, tile, on_tile=None):
    """Use even origins for pixel-unshuffle and a 32px context around each tile."""
    if rgb.ndim != 3 or rgb.shape[2] != 3 or rgb.dtype != np.uint8:
        raise ValueError("超分模型需要 8 位 RGB 画面。")
    h, w = rgb.shape[:2]
    if not min(h, w) or 2 * max(h, w) > MAX_OUTPUT_EDGE or tile < 32 or tile % 2:
        raise ValueError("超分输入或分块尺寸无效。")
    if w % 2 or h % 2:
        rgb = np.pad(rgb, ((0, h % 2), (0, w % 2), (0, 0)), mode="reflect")
    output = np.empty((h*2, w*2, 3), dtype=np.uint8)
    total = math.ceil(w/tile) * math.ceil(h/tile)
    # Keep only 8px of overlapping prediction and discard the remaining outer halo.
    # Assemble each strip horizontally before blending its top edge into the prior strip.
    count = 0
    for y in range(0, h, tile):
        bottom = min(h, y + tile + 8)
        top = max(y - 32, 0)
        strip = output[2*y:2*bottom]
        prior = strip[:16].copy() if y else None
        for x in range(0, w, tile):
            right = min(w, x + tile + 8)
            left = max(x - 32, 0)
            crop = rgb[top:y+tile+32, left:x+tile+32]
            patch = predict(crop)
            if patch.shape != (crop.shape[0]*2, crop.shape[1]*2, 3) or patch.dtype != np.uint8:
                raise ValueError("模型输出尺寸或颜色格式无效。")
            patch = patch[2*(y-top):2*(bottom-top), 2*(x-left):2*(right-left)]
            target = strip[:, 2*x:2*right]
            if x:
                _blend(target[:, :16].swapaxes(0, 1), patch[:, :16].swapaxes(0, 1))
            target[:] = patch
            count += 1
            if on_tile:
                on_tile(count, total)
        if y:
            _blend(prior, strip[:16])
    return output


class RealESRGAN:
    def __init__(self, path, *, device="cuda:0", tile=384):
        import torch
        self.device = torch.device(device)
        self.dtype = torch.float16 if self.device.type == "cuda" else torch.float32
        self.tile = tile
        state = torch.load(path, map_location="cpu", weights_only=True)["params_ema"]
        # Materialize parameters directly from the CPU checkpoint, without random initialization.
        with torch.device("meta"):
            net = _network()
        net.load_state_dict(state, strict=True, assign=True)
        self.model = net.eval().to(device=self.device, dtype=self.dtype)

    def _predict(self, rgb):
        import torch
        inputs = torch.from_numpy(np.array(rgb, copy=True, order="C"))
        inputs = inputs.to(device=self.device, dtype=self.dtype).permute(2, 0, 1).unsqueeze(0)
        pixels = self.model(inputs.div_(255))[0].permute(1, 2, 0)
        if not torch.isfinite(pixels).all().item():
            raise RuntimeError("超分模型产生无效像素，请检查模型文件和 GPU 环境。")
        return pixels.clamp_(0, 1).mul_(255).round_().to(torch.uint8).contiguous().cpu().numpy()

    def __call__(self, rgb, on_tile=None):
        import torch
        with torch.inference_mode():
            return tiled_x2(rgb, self._predict, self.tile, on_tile)
