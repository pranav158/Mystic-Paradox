/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

// FSR 2.2 for the game (see FsrUpscaler.h). One FSR context sized to the output: its maximum render size is the output size, so
// every render scale the game's Quality Scale slider picks fits without re-creating it. The context flags describe the engine's
// inputs: HDR scene colour, reversed and infinite depth, motion vectors at render resolution, and FSR's own exposure (the engine's
// exposure texture is not passed).

#include "FsrUpscaler.h"

#include <windows.h>
#include <d3d11.h>

#include <cstdio>
#include <memory>

#include "FsrDx11Backend.h"
#include "ffx-fsr2-api/ffx_fsr2.h"

namespace {

ID3D11Device* g_Device = nullptr;
std::unique_ptr<FfxFsr2Context> g_Context;  // about 66 KB: on the heap
FfxFsr2Interface g_Interface = {};
bool g_HaveContext = false;
uint32_t g_OutputWidth = 0, g_OutputHeight = 0;

std::string ErrorText(FfxErrorCode Code) {
    char Text[32];
    std::snprintf(Text, sizeof(Text), "0x%08X", static_cast<unsigned>(Code));
    return Text;
}

void DestroyContext() {
    if (g_HaveContext) {
        ffxFsr2ContextDestroy(g_Context.get());
        g_HaveContext = false;
    }
    Fsr2ReleaseInterfaceDx11(&g_Interface);
    g_OutputWidth = g_OutputHeight = 0;
}

bool CreateContext(uint32_t Width, uint32_t Height, std::string& Message) {
    DestroyContext();
    FfxErrorCode Result = Fsr2GetInterfaceDx11(&g_Interface, g_Device);
    if (Result != FFX_OK) {
        Message = "FSR backend not created: " + ErrorText(Result);
        return false;
    }
    if (!g_Context) g_Context = std::make_unique<FfxFsr2Context>();
    FfxFsr2ContextDescription Desc{};
    Desc.flags = FFX_FSR2_ENABLE_HIGH_DYNAMIC_RANGE | FFX_FSR2_ENABLE_DEPTH_INVERTED | FFX_FSR2_ENABLE_DEPTH_INFINITE |
                 FFX_FSR2_ENABLE_AUTO_EXPOSURE | FFX_FSR2_ENABLE_DYNAMIC_RESOLUTION;
    Desc.maxRenderSize = {Width, Height};
    Desc.displaySize = {Width, Height};
    Desc.callbacks = g_Interface;
    Desc.device = g_Device;
    Result = ffxFsr2ContextCreate(g_Context.get(), &Desc);
    if (Result != FFX_OK) {
        Fsr2ReleaseInterfaceDx11(&g_Interface);
        Message = "FSR context not created (" + std::to_string(Width) + "x" + std::to_string(Height) + "): " + ErrorText(Result);
        return false;
    }
    g_HaveContext = true;
    g_OutputWidth = Width;
    g_OutputHeight = Height;
    return true;
}

}  // namespace

bool FsrUpscalerInit(ID3D11Device* Device, std::string& Message) {
    if (Device == nullptr) {
        Message = "no Direct3D 11 device";
        return false;
    }
    if (Device->GetFeatureLevel() < D3D_FEATURE_LEVEL_11_0) {
        Message = "FSR needs Direct3D feature level 11.0 (compute shaders 5.0)";
        return false;
    }
    if (g_Device != Device) {
        if (g_Device) g_Device->Release();
        Device->AddRef();
        g_Device = Device;
    }
    Message = "AMD FSR 2.2 ready (Direct3D 11)";
    return true;
}

bool FsrUpscalerEvaluate(const FsrUpscalerFrame& Frame, std::string& Message) {
    if (g_Device == nullptr || Frame.Context == nullptr || Frame.Color == nullptr || Frame.Depth == nullptr ||
        Frame.MotionVectors == nullptr || Frame.Output == nullptr || Frame.OutputWidth == 0 || Frame.OutputHeight == 0) {
        Message = "FSR called without the required inputs";
        return false;
    }
    bool Recreated = false;
    if (!g_HaveContext || Frame.OutputWidth != g_OutputWidth || Frame.OutputHeight != g_OutputHeight) {
        if (!CreateContext(Frame.OutputWidth, Frame.OutputHeight, Message)) return false;
        Recreated = true;
    }
    const uint32_t RenderWidth = Frame.RenderWidth < Frame.OutputWidth ? Frame.RenderWidth : Frame.OutputWidth;
    const uint32_t RenderHeight = Frame.RenderHeight < Frame.OutputHeight ? Frame.RenderHeight : Frame.OutputHeight;

    FfxFsr2DispatchDescription Dispatch{};
    Dispatch.commandList = Frame.Context;
    Dispatch.color = Fsr2ResourceDx11(Frame.Color, L"FSR2_InputColor", false, FFX_RESOURCE_STATE_COMPUTE_READ);
    Dispatch.depth = Fsr2ResourceDx11(Frame.Depth, L"FSR2_InputDepth", true, FFX_RESOURCE_STATE_COMPUTE_READ);
    Dispatch.motionVectors = Fsr2ResourceDx11(Frame.MotionVectors, L"FSR2_InputMotionVectors", false, FFX_RESOURCE_STATE_COMPUTE_READ);
    Dispatch.exposure = Fsr2ResourceDx11(nullptr, L"FSR2_InputExposure", false, FFX_RESOURCE_STATE_COMPUTE_READ);
    Dispatch.reactive = Fsr2ResourceDx11(nullptr, L"FSR2_InputReactiveMap", false, FFX_RESOURCE_STATE_COMPUTE_READ);
    Dispatch.transparencyAndComposition =
        Fsr2ResourceDx11(nullptr, L"FSR2_TransparencyAndCompositionMap", false, FFX_RESOURCE_STATE_COMPUTE_READ);
    Dispatch.output = Fsr2ResourceDx11(Frame.Output, L"FSR2_OutputUpscaledColor", false, FFX_RESOURCE_STATE_UNORDERED_ACCESS);
    Dispatch.jitterOffset = {Frame.JitterX, Frame.JitterY};
    Dispatch.motionVectorScale = {Frame.MotionScaleX, Frame.MotionScaleY};
    Dispatch.renderSize = {RenderWidth, RenderHeight};
    Dispatch.enableSharpening = Frame.Sharpness > 0.0f;
    Dispatch.sharpness = Frame.Sharpness > 1.0f ? 1.0f : Frame.Sharpness;
    Dispatch.frameTimeDelta = Frame.FrameTimeMs > 0.0f ? Frame.FrameTimeMs : 16.7f;
    Dispatch.preExposure = 1.0f;
    Dispatch.reset = Frame.Reset || Recreated;
    Dispatch.cameraNear = Frame.CameraNear > 0.0f ? Frame.CameraNear : 10.0f;
    Dispatch.cameraFar = 1.0e7f;  // unused with an infinite far plane
    Dispatch.cameraFovAngleVertical = Frame.CameraFovY > 0.0f ? Frame.CameraFovY : 1.0f;
    Dispatch.viewSpaceToMetersFactor = 0.01f;  // engine units are centimetres

    const FfxErrorCode Result = ffxFsr2ContextDispatch(g_Context.get(), &Dispatch);
    if (Result != FFX_OK) {
        Message = "FSR dispatch failed: " + ErrorText(Result);
        return false;
    }
    Message.clear();
    return true;
}

void FsrUpscalerShutdown() {
    DestroyContext();
    if (g_Device) {
        g_Device->Release();
        g_Device = nullptr;
    }
}
