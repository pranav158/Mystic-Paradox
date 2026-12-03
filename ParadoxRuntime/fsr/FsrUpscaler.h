/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

#pragma once

// AMD FSR 2.2 temporal upscaling on the game's Direct3D 11 device (FsrUpscaler.cpp, the backend in FsrDx11Backend.cpp, AMD's
// ffx-fsr2-api under the MIT licence). Works on any graphics card with Direct3D 11 compute shaders. The caller hands it the
// frame's inputs in place of the engine's temporal AA pass; FSR writes the upscaled frame into Output.

#include <cstdint>
#include <string>

struct ID3D11Device;
struct ID3D11DeviceContext;
struct ID3D11Resource;

struct FsrUpscalerFrame {
    ID3D11DeviceContext* Context = nullptr;
    ID3D11Resource* Color = nullptr;          // render-resolution scene colour (linear HDR)
    ID3D11Resource* Depth = nullptr;          // render-resolution depth (reversed Z: near = 1, infinite far plane)
    ID3D11Resource* MotionVectors = nullptr;  // render-resolution motion in render pixels (R16G16_FLOAT), current -> previous
    ID3D11Resource* Output = nullptr;         // output-resolution target (UAV capable)
    uint32_t RenderWidth = 0;
    uint32_t RenderHeight = 0;
    uint32_t OutputWidth = 0;
    uint32_t OutputHeight = 0;
    float JitterX = 0.0f;                     // this frame's sub-pixel camera jitter, in render pixels
    float JitterY = 0.0f;
    float MotionScaleX = 1.0f;                // multiplier that turns MotionVectors into render pixels
    float MotionScaleY = 1.0f;
    bool Reset = false;                       // drop the history (first frame, camera cut, re-enabled)
    float CameraNear = 10.0f;                 // distance to the near plane, in engine units (cm)
    float CameraFovY = 1.0f;                  // vertical field of view, radians
    float FrameTimeMs = 16.7f;                // time since the last frame
    float Sharpness = 0.0f;                   // 0 = no sharpening pass, up to 1
};

// Prepares FSR for Device (the pipelines are made with the first frame). Message: one line for the log.
bool FsrUpscalerInit(ID3D11Device* Device, std::string& Message);
// Upscales one frame into Frame.Output; false leaves Output untouched (the caller then runs the engine's pass). Re-creates FSR's
// working textures when the output size changes.
bool FsrUpscalerEvaluate(const FsrUpscalerFrame& Frame, std::string& Message);
void FsrUpscalerShutdown();
