// Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
// Licensed under the GNU Affero General Public License v3.0.
// SPDX-License-Identifier: AGPL-3.0-only
//
// Motion vectors for FSR, at render resolution, in render pixels from the current to the previous position.
// Camera motion comes from the depth buffer and the current-clip -> previous-clip matrix (the same reprojection the engine's
// temporal AA does); where the engine drew its own velocity (moving objects) that velocity wins, decoded as the engine encodes it
// (0..1 per channel, 0 = not written).
//
// Compiled offline into UpscalerMotionCs.h:
//   (in ParadoxRuntime\fsr) fxc /nologo /T cs_5_0 /E main /O3 /Fh UpscalerMotionCs.h /Vn kUpscalerMotionCs UpscalerMotion.hlsl

cbuffer MotionParams : register(b0)
{
    row_major float4x4 ClipToPrevClip;  // row vectors: PrevClip = mul(ThisClip, ClipToPrevClip)
    float2 ViewSize;                    // render view size in pixels
    float2 InvViewSize;
    uint UseVelocity;                   // 1 when the engine's velocity texture is a real render-size texture
    uint3 Padding;
};

Texture2D<float> DepthTexture : register(t0);       // device Z, reversed (near = 1)
Texture2D<float4> VelocityTexture : register(t1);   // the engine's encoded velocity
RWTexture2D<float2> OutMotion : register(u0);

float2 DecodeVelocity(float2 Encoded)
{
    const float InvDiv = 1.0f / (0.499f * 0.5f);
    return Encoded * InvDiv - 32767.0f / 65535.0f * InvDiv;
}

[numthreads(8, 8, 1)]
void main(uint3 Id : SV_DispatchThreadID)
{
    if (Id.x >= (uint)ViewSize.x || Id.y >= (uint)ViewSize.y)
        return;

    const float DeviceZ = DepthTexture.Load(int3(Id.xy, 0));
    const float2 ScreenPos = ((float2)Id.xy + 0.5f) * InvViewSize * float2(2.0f, -2.0f) + float2(-1.0f, 1.0f);

    // The engine's convention: current minus previous, in screen space (-1..1, y up).
    float2 Back = float2(0.0f, 0.0f);
    const float4 PrevClip = mul(float4(ScreenPos, DeviceZ, 1.0f), ClipToPrevClip);
    if (abs(PrevClip.w) > 1e-6f)
        Back = ScreenPos - PrevClip.xy / PrevClip.w;

    if (UseVelocity != 0)
    {
        const float4 Encoded = VelocityTexture.Load(int3(Id.xy, 0));
        if (Encoded.x > 0.0f)
            Back = DecodeVelocity(Encoded.xy);
    }

    // The upscaler's convention: previous minus current, in render pixels (y down).
    OutMotion[Id.xy] = -Back * float2(0.5f, -0.5f) * ViewSize;
}
