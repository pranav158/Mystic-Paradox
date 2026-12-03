# FSR 2.2 in the runtime

AMD FidelityFX Super Resolution 2.2 for the game's Direct3D 11 renderer: FSR runs in place of the engine's temporal AA pass,
called through the entry points in `FsrUpscaler.h`.

## Turning it on

FSR is off unless a file named `UPSCALER_FSR.flag` is beside `Dauntless-Win64-Shipping.exe` on the game client. The file may
hold `sharpness=<0..1>` for FSR's sharpening pass (none = 0). In game, Ctrl+Shift+D (or F7) switches between FSR and the
engine's TAA. `UPSCALER_PROBE.flag` alone only logs what the hook sees and changes nothing. Servers never load it.

## Where the parts come from

- `ffx-fsr2-api/`: AMD's FSR 2.2.1 API and shaders, unchanged except as listed below. Source:
  `github.com/GPUOpen-Effects/FidelityFX-FSR2`, commit `1680d1edd5c034f88ebbbb793d8b88f8842cf804` ("FidelityFX FSR v2.2.1",
  31 May 2023), folder `src/ffx-fsr2-api` without its Direct3D 12 and Vulkan backends and GLSL shaders. Each file was checked
  against its git blob hash when it was copied. Licence: MIT, `ffx-fsr2-api/LICENSE.txt` (Copyright (c) 2022-2023 Advanced Micro
  Devices, Inc.).
- `FsrDx11Backend.*`, `FsrUpscaler.*`, `FsrProbe.cpp` (the hook on the engine's temporal AA pass), `UpscalerMotion.hlsl` and
  `UpscalerMotionCs.h` (the motion vectors FSR reads), `compile_shaders.py`: ours (AGPL-3.0-only). AMD ships Direct3D 12 and Vulkan backends only;
  the Direct3D 11 backend implements the same `FfxFsr2Interface` callbacks.
- `generated/fsr2_dx11_shaders.h`: the compiled passes (`python compile_shaders.py`, the Windows SDK's fxc, `cs_5_0`).

## Changes to AMD's files (marked `Mystic Paradox (Direct3D 11)` in the source)

- `ffx_fsr2.cpp`: the new-locks texture is `R32_FLOAT` (was `R8_UNORM`) and the luminance mip chain `R32_FLOAT` (was
  `R16_FLOAT`). Both are read back through their UAVs, which Direct3D 11 allows on every card only for 32-bit one-channel formats.
- `shaders/ffx_fsr2_callbacks_hlsl.h`: `r/rw_lock_status` and `r/rw_new_locks` are declared `float`, not `unorm`, to match
  their formats (`R16G16_FLOAT`, `R32_FLOAT`); Direct3D 11 checks the declared type against the view.

## The permutation compiled

HDR scene colour, reversed depth with an infinite far plane, motion vectors at render resolution without jitter, no 16-bit maths
(`FFX_HALF=0`) and no wave operations (`SPD_NO_WAVE_OPERATIONS`): Shader Model 5 has neither. FSR's context is created with
`HIGH_DYNAMIC_RANGE | DEPTH_INVERTED | DEPTH_INFINITE | AUTO_EXPOSURE | DYNAMIC_RESOLUTION`.
