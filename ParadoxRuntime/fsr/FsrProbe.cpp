/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

// AMD FSR 2.2 in place of the engine's temporal AA (FsrUpscaler.h). Client only; nothing is hooked unless UPSCALER_FSR.flag or
// UPSCALER_PROBE.flag is beside the game executable, and nothing is changed unless UPSCALER_FSR.flag is there. That file may hold
// "sharpness=<0..1>" for FSR's sharpening pass (none = 0).
//
// The engine (UE 4.26) runs temporal anti-aliasing and temporal upsampling (TAAU) through ITemporalUpscaler::AddPasses. A
// temporal upscaler needs, every frame, what that pass reads: the low-resolution scene colour, depth and velocity, the
// full-resolution output and the camera jitter. This probe shows that all of them are reachable, and changes nothing:
//   - it wraps the default upscaler's AddPasses (the engine's call is made unchanged) and logs the pass inputs, the view
//     rectangle, the output rectangle and the projection jitter it finds in the view;
//   - it hooks ID3D11DeviceContext::Dispatch and recognises the temporal AA dispatch by its shape (the first dispatch after
//     AddPasses with output/8 thread groups writing a texture of the output size: the engine's shaders carry no reflection names),
//     then logs what is bound (textures, sizes, formats) and which slot is colour, depth, velocity, history and exposure;
//   - it hooks ID3D11Device::CreateComputeShader to name compute shaders from their reflection data where a build keeps it (and
//     then reads the TAA shader's own constants back from its constant buffer);
//   - at the 300th and 3000th frame, and on F8 (game window in front), it logs every compute dispatch of one frame;
//   - with UPSCALER_FSR.flag, it runs FSR in place of the TAA dispatch, with the compute stage's bindings saved and restored;
//     when FSR fails the engine's dispatch runs. Ctrl+Shift+D (or F7) switches between FSR and the engine's TAA, with a system
//     sound. Motion vectors come from
//     UpscalerMotion.hlsl: camera motion reprojected
//     from depth with this frame's and last frame's unjittered view-projection matrices, and the engine's own velocity where it
//     drew some (moving objects).
// Lines start with [UpscalerProbe] in the client's runtime log. Every engine address is checked by its bytes first; on another
// game build the AddPasses part stays off.

#include <windows.h>
#include <d3d11_1.h>
#include <dxgi.h>

#include <algorithm>
#include <atomic>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <unordered_map>
#include <vector>

#include "../MinHook/MinHook.h"
#include "../RuntimeShared.h"
#include "../UpscalerProbe.h"
#include "UpscalerMotionCs.h"  // compiled from UpscalerMotion.hlsl (command in that file)
#include "FsrUpscaler.h"

namespace UpscalerProbe {
namespace {

// ---- engine layout (1.14.7 client; RVAs off Globals::BaseAddress) ----
// FDefaultTemporalUpscaler::AddPasses(this, FRDGBuilder&, const FViewInfo&, const FPassInputs&, FRDGTextureRef* OutSceneColor,
// FIntRect* OutSceneColorViewRect, FRDGTextureRef* OutHalfResSceneColor, FIntRect* OutHalfResViewRect).
constexpr uintptr_t kAddPassesRva = 0x02D3C590;
// mov [rsp+8],rbx / mov [rsp+10h],rsi / push rdi / sub rsp,40h (stops before the rip-relative cvar load)
constexpr unsigned char kAddPassesPrologue[] = {0x48, 0x89, 0x5C, 0x24, 0x08, 0x48, 0x89, 0x74,
                                                0x24, 0x10, 0x57, 0x48, 0x83, 0xEC, 0x40};
// The default upscaler object and its vtable (slot 2 = AddPasses). An upscaler of our own would replace this object's vtable
// pointer; the probe only checks that it is what we expect.
constexpr uintptr_t kDefaultUpscalerRva = 0x06A990A0;
constexpr uintptr_t kDefaultUpscalerVtableRva = 0x05AC0ED0;
// FViewInfo::ViewRect (FIntRect) and PrimaryScreenPercentageMethod (1 = temporal upscale), where the TAA pass reads them.
constexpr size_t kViewRectOffset = 0x15F0;
constexpr size_t kScreenPercentageMethodOffset = 0x1574;
// FPassInputs: a bool and the downsample format, then four texture references (scene colour, depth, velocity, eye adaptation;
// the probe logs their names to confirm the order).
constexpr size_t kPassInputTextureOffsets[] = {0x08, 0x10, 0x18, 0x20};
// The view's projection matrices are in FSceneView, before ViewRect; this much of the view is scanned for the jittered and
// unjittered projection pair.
constexpr size_t kViewScanBytes = 0x1600;

// ---- D3D11 ----
constexpr size_t kDeviceCreateComputeShaderSlot = 18;
constexpr size_t kContextDispatchSlot = 41;
// WKPDID_D3DDebugObjectName
constexpr GUID kDebugObjectName = {0x429b8c22, 0x9188, 0x4b0c, {0x87, 0x42, 0xac, 0xb0, 0xbf, 0x85, 0xc2, 0x00}};
constexpr UINT kSrvSlots = 16;
constexpr UINT kUavSlots = 8;

constexpr uint64_t kPeriodicFrames = 600;
constexpr uint64_t kAutoDumpFrames[] = {300, 3000};
constexpr int kMaxDumpDispatches = 400;
constexpr uint64_t kFirstTaaDispatchesLogged = 5;

using AddPassesFn = void (*)(void*, void*, void*, void*, void**, int32_t*, void**, int32_t*);
using CreateDeviceFn = HRESULT(WINAPI*)(IDXGIAdapter*, D3D_DRIVER_TYPE, HMODULE, UINT, const D3D_FEATURE_LEVEL*, UINT, UINT,
                                        ID3D11Device**, D3D_FEATURE_LEVEL*, ID3D11DeviceContext**);
using CreateComputeShaderFn = HRESULT(STDMETHODCALLTYPE*)(ID3D11Device*, const void*, SIZE_T, ID3D11ClassLinkage*,
                                                          ID3D11ComputeShader**);
using DispatchFn = void(STDMETHODCALLTYPE*)(ID3D11DeviceContext*, UINT, UINT, UINT);

AddPassesFn g_OrigAddPasses = nullptr;
CreateDeviceFn g_OrigCreateDevice = nullptr;
CreateComputeShaderFn g_OrigCreateComputeShader = nullptr;
DispatchFn g_OrigDispatch = nullptr;

std::atomic<bool> g_D3DHooked{false};
std::atomic<int> g_DeviceCount{0};
std::atomic<uint64_t> g_Frames{0};
std::atomic<uint32_t> g_TaaThisFrame{0};
std::atomic<uint64_t> g_TaaDispatches{0};
std::atomic<bool> g_TaaShaderKnown{false};
std::atomic<bool> g_Dumping{false};
std::atomic<int> g_DumpCount{0};
std::atomic<int> g_ProjectionOffset{-1};  // offset of the jittered projection matrix in the view; -1 = not found yet
std::atomic<bool> g_NoReflectionLogged{false};

// The current frame's sizes, from AddPasses. The engine's shaders carry no reflection names, so the TAA dispatch is recognised
// by its shape: the first dispatch after AddPasses with (output / 8) thread groups whose u0 is a texture of the output size.
std::atomic<bool> g_ShapeArmed{false};
std::atomic<uint32_t> g_ExpectGroupsX{0};
std::atomic<uint32_t> g_ExpectGroupsY{0};
std::atomic<int32_t> g_ViewWidth{0};
std::atomic<int32_t> g_ViewHeight{0};
std::atomic<int32_t> g_OutWidth{0};
std::atomic<int32_t> g_OutHeight{0};
std::atomic<uint64_t> g_ShapeMatches{0};
std::atomic<float> g_JitterX{0.0f};  // this frame's jitter in render pixels (the view's projection, see ReadJitter)
std::atomic<float> g_JitterY{0.0f};
// [2026-10-29] For FSR: the view's near plane (engine units) and vertical field of view (radians), from
// its projection (UE's reversed-Z infinite perspective: M[3][2] = near, M[1][1] = 1 / tan(fovY / 2)), and the time between frames.
std::atomic<float> g_CameraNear{0.0f};
std::atomic<float> g_CameraFovY{0.0f};
std::atomic<float> g_FrameTimeMs{0.0f};

// ---- the upscaler pass (UPSCALER_FSR.flag): FSR runs in place of the TAA dispatch. Ctrl+Shift+D / F7 switch to the engine's TAA. ----
// What one frame hands the upscaler.
struct ParadoxUpscalerFrame {
    uint32_t Size;  // sizeof(ParadoxUpscalerFrame)
    ID3D11DeviceContext* Context;
    ID3D11Resource* Color;          // render-resolution scene colour (linear HDR, pre-exposed)
    ID3D11Resource* Depth;          // render-resolution depth (reversed Z: near = 1)
    ID3D11Resource* MotionVectors;  // render-resolution motion in render pixels (R16G16_FLOAT), current -> previous
    ID3D11Resource* Output;         // output-resolution target (UAV capable)
    uint32_t RenderWidth;           // the view inside the inputs, from their top-left corner
    uint32_t RenderHeight;
    uint32_t OutputWidth;
    uint32_t OutputHeight;
    float JitterX;                  // this frame's sub-pixel camera jitter, in render pixels
    float JitterY;
    float MotionScaleX;             // multiplier that turns MotionVectors into render pixels
    float MotionScaleY;
    int32_t Reset;                  // 1 when the history must be dropped (first frame, size change, re-enabled)
};
// Returns 1 when Output holds the upscaled frame; 0 leaves Output untouched (the caller then runs the engine's own pass).
using ParadoxUpscalerEvaluateFn = int(__cdecl*)(const ParadoxUpscalerFrame* Frame, char* Message, uint32_t MessageSize);
using ParadoxUpscalerShutdownFn = void(__cdecl*)();

std::atomic<bool> g_PluginWanted{false};
std::atomic<bool> g_PluginOn{true};
std::atomic<bool> g_PluginResetNext{true};
std::atomic<uint64_t> g_PluginFrames{0};
std::atomic<uint64_t> g_PluginFailures{0};
float g_JitterSign = 1.0f;  // UPSCALER_JITTER_FLIP.flag: -1 (for checking the jitter convention)
// Dispatch-thread state (the engine issues D3D11 work from one thread).
bool g_PluginTried = false;
bool g_PluginReady = false;
bool g_PluginShapeLogged = false;
ParadoxUpscalerEvaluateFn g_PluginEvaluate = nullptr;
ParadoxUpscalerShutdownFn g_PluginShutdown = nullptr;

// [2026-10-29] AMD FSR 2.2, built into this runtime (fsr/, any graphics card). UPSCALER_FSR.flag's text may hold
// "sharpness=<0..1>" for its sharpening pass (none = 0). Read once.
struct PluginChoice {
    const wchar_t* Name = L"FSR 2.2";
    float Sharpness = 0.0f;
};

const PluginChoice& Choice() {
    static const PluginChoice s_Choice = [] {
        PluginChoice Out;
        std::string Word;
        wchar_t Path[MAX_PATH] = {};
        const DWORD Length = GetModuleFileNameW(nullptr, Path, MAX_PATH);
        std::wstring File(Path, Length);
        File = File.substr(0, File.find_last_of(L'\\') + 1) + L"UPSCALER_FSR.flag";
        char Text[96] = {};
        DWORD Read = 0;
        HANDLE Handle = CreateFileW(File.c_str(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_EXISTING, 0, nullptr);
        if (Handle != INVALID_HANDLE_VALUE) {
            ReadFile(Handle, Text, sizeof(Text) - 1, &Read, nullptr);
            CloseHandle(Handle);
        }
        Word.assign(Text, Read);
        const size_t At = Word.find("sharpness=");
        if (At != std::string::npos) {
            const float Value = static_cast<float>(std::atof(Word.c_str() + At + 10));
            Out.Sharpness = Value < 0.0f ? 0.0f : Value > 1.0f ? 1.0f : Value;
        }
        return Out;
    }();
    return s_Choice;
}
// The upscaler is shut down when the game window is destroyed (engine shutdown), before the engine destroys its D3D11 device, so
// its resources are released while the device still exists.
SRWLOCK g_PluginLock = SRWLOCK_INIT;          // held by an evaluation, and by the shutdown
std::atomic<bool> g_PluginStopped{false};
std::atomic<HWND> g_GameWindow{nullptr};
using DestroyWindowFn = BOOL(WINAPI*)(HWND);
DestroyWindowFn g_OrigDestroyWindow = nullptr;
ID3D11Texture2D* g_MotionVectors = nullptr;
ID3D11UnorderedAccessView* g_MotionUav = nullptr;
UINT g_MotionWidth = 0;
UINT g_MotionHeight = 0;

// ---- camera motion vectors (UpscalerMotion.hlsl) ----
// FViewMatrices, from the projection pair found in the view: Projection, ProjectionNoAA, InvProjection, View, InvView,
// ViewProjection (UE 4.26 SceneView.h order).
constexpr size_t kViewMatricesFloats = 96;
struct MotionParams {  // the shader's MotionParams constant buffer
    float ClipToPrevClip[16];
    float ViewSize[2];
    float InvViewSize[2];
    uint32_t UseVelocity;
    uint32_t Padding[3];
};
static_assert(sizeof(MotionParams) == 96, "MotionParams must match the shader's constant buffer");
SRWLOCK g_MotionLock = SRWLOCK_INIT;
float g_ClipToPrevClip[16] = {1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1};  // this frame's current-clip -> previous-clip
double g_PrevViewProj[16] = {};
bool g_HavePrevViewProj = false;                 // render thread only
std::atomic<int> g_ViewMatricesOk{-1};           // -1 not checked yet, 0 layout check failed (camera motion off), 1 ok
std::atomic<float> g_CameraShift{0.0f};          // max |ClipToPrevClip - I| this frame, for the logs
std::atomic<uint64_t> g_CameraCuts{0};           // detected camera cuts (each resets the plugin's history)
std::atomic<uint64_t> g_PluginResets{0};         // frames handed to the plugin with Reset = 1
std::atomic<bool> g_DumpMotionStats{false};      // read the motion texture back once (dump frames)
// Dispatch-thread objects for the motion pass.
bool g_MotionPassTried = false;
ID3D11ComputeShader* g_MotionShader = nullptr;
ID3D11Buffer* g_MotionConstants = nullptr;
ID3D11Resource* g_DepthSrvResource = nullptr;  // the resource g_DepthSrv was made for (the view keeps it alive)
ID3D11ShaderResourceView* g_DepthSrv = nullptr;
ID3D11Resource* g_VelocitySrvResource = nullptr;
ID3D11ShaderResourceView* g_VelocitySrv = nullptr;

// ---- compute shaders, named from their reflection data ----
struct ShaderVar {
    std::string Name;
    uint32_t Offset = 0;
    uint32_t Size = 0;
};
struct ShaderInfo {
    uint64_t Hash = 0;
    uint32_t Size = 0;
    std::string Bindings;  // "t0:InputSceneColor u0:OutComputeTex_0 b0:$Globals ..."
    bool TemporalAA = false;
    int GlobalsSlot = -1;          // bind point of the $Globals constant buffer
    std::vector<ShaderVar> Globals;  // its variables (temporal AA shaders only)
};
SRWLOCK g_ShaderLock = SRWLOCK_INIT;
// Never freed: nothing here may run C++ teardown after the process starts detaching.
auto* g_Shaders = new std::unordered_map<const void*, ShaderInfo>();

std::string Hex64(uint64_t Value) {
    char Buf[24];
    std::snprintf(Buf, sizeof(Buf), "%016llX", static_cast<unsigned long long>(Value));
    return Buf;
}

uint64_t Fnv1a64(const uint8_t* Data, size_t Length) {
    uint64_t Hash = 0xCBF29CE484222325ull;
    for (size_t i = 0; i < Length; ++i) {
        Hash ^= Data[i];
        Hash *= 0x100000001B3ull;
    }
    return Hash;
}

uint32_t ReadU32(const uint8_t* At) {
    uint32_t Value;
    std::memcpy(&Value, At, sizeof(Value));
    return Value;
}

// A NUL-terminated name at Offset inside a reflection chunk of Size bytes.
std::string ChunkString(const uint8_t* Chunk, uint32_t Size, uint32_t Offset) {
    std::string Out;
    for (uint32_t i = Offset; i < Size && Out.size() < 64; ++i) {
        const char C = static_cast<char>(Chunk[i]);
        if (C == '\0') break;
        Out.push_back(C >= 32 && C < 127 ? C : '?');
    }
    return Out;
}

char BindingPrefix(uint32_t Type) {
    switch (Type) {
        case D3D_SIT_CBUFFER: return 'b';
        case D3D_SIT_SAMPLER: return 's';
        case D3D_SIT_TBUFFER:
        case D3D_SIT_TEXTURE:
        case D3D_SIT_STRUCTURED:
        case D3D_SIT_BYTEADDRESS: return 't';
        default: return 'u';
    }
}

// Reads the DXBC RDEF chunk: resource bindings and, for the temporal AA shader, the $Globals variables. Bounds-checked; a
// stripped or odd container leaves the info unnamed.
void ParseReflection(const uint8_t* Code, size_t Length, ShaderInfo& Info) {
    if (Length < 32 || std::memcmp(Code, "DXBC", 4) != 0) return;
    const uint32_t ChunkCount = ReadU32(Code + 28);
    if (ChunkCount > 64 || 32 + static_cast<size_t>(ChunkCount) * 4 > Length) return;
    for (uint32_t c = 0; c < ChunkCount; ++c) {
        const uint32_t ChunkOffset = ReadU32(Code + 32 + c * 4);
        if (static_cast<size_t>(ChunkOffset) + 8 > Length || std::memcmp(Code + ChunkOffset, "RDEF", 4) != 0) continue;
        const uint32_t Size = ReadU32(Code + ChunkOffset + 4);
        if (static_cast<size_t>(ChunkOffset) + 8 + Size > Length || Size < 28) return;
        const uint8_t* R = Code + ChunkOffset + 8;
        const uint32_t CbCount = ReadU32(R), CbOffset = ReadU32(R + 4);
        const uint32_t BindCount = ReadU32(R + 8), BindOffset = ReadU32(R + 12);
        const uint8_t Major = R[17];

        bool HasInput = false, HasHistory = false, HasOutput = false;
        for (uint32_t b = 0; b < BindCount && b < 128; ++b) {
            const uint32_t At = BindOffset + b * 32;
            if (static_cast<size_t>(At) + 32 > Size) break;
            const std::string Name = ChunkString(R, Size, ReadU32(R + At));
            const uint32_t Type = ReadU32(R + At + 4);
            const uint32_t BindPoint = ReadU32(R + At + 20);
            if (Type == D3D_SIT_CBUFFER && Name == "$Globals") Info.GlobalsSlot = static_cast<int>(BindPoint);
            HasInput |= Name == "InputSceneColor";
            HasHistory |= Name.rfind("HistoryBuffer", 0) == 0;
            HasOutput |= Name.rfind("OutComputeTex", 0) == 0;
            if (Type == D3D_SIT_SAMPLER) continue;
            if (!Info.Bindings.empty()) Info.Bindings += ' ';
            Info.Bindings += BindingPrefix(Type);
            Info.Bindings += std::to_string(BindPoint) + ":" + Name;
        }
        Info.TemporalAA = HasInput && HasHistory && HasOutput;
        if (!Info.TemporalAA) return;

        const uint32_t VarStride = Major >= 5 ? 40 : 24;
        for (uint32_t k = 0; k < CbCount && k < 16; ++k) {
            const uint32_t At = CbOffset + k * 24;
            if (static_cast<size_t>(At) + 24 > Size) break;
            if (ChunkString(R, Size, ReadU32(R + At)) != "$Globals") continue;
            const uint32_t VarCount = ReadU32(R + At + 4), VarOffset = ReadU32(R + At + 8);
            for (uint32_t v = 0; v < VarCount && v < 128; ++v) {
                const uint32_t VarAt = VarOffset + v * VarStride;
                if (static_cast<size_t>(VarAt) + VarStride > Size) break;
                ShaderVar Var;
                Var.Name = ChunkString(R, Size, ReadU32(R + VarAt));
                Var.Offset = ReadU32(R + VarAt + 4);
                Var.Size = ReadU32(R + VarAt + 8);
                Info.Globals.push_back(Var);
            }
        }
        return;
    }
}

void RecordShader(const void* Shader, const uint8_t* Code, size_t Length) {
    ShaderInfo Info;
    Info.Hash = Fnv1a64(Code, Length);
    Info.Size = static_cast<uint32_t>(Length);
    ParseReflection(Code, Length, Info);
    const uint64_t Hash = Info.Hash;
    const bool Named = !Info.Bindings.empty();
    const bool TemporalAA = Info.TemporalAA;
    std::string Line;
    if (TemporalAA) {
        Line = "[UpscalerProbe] temporal AA shader recognised: cs=" + MpPtr(Shader) + " hash=" + Hex64(Info.Hash) +
               " bytes=" + std::to_string(Info.Size) + " $Globals=b" + std::to_string(Info.GlobalsSlot) + " vars=" +
               std::to_string(Info.Globals.size()) + " bindings: " + Info.Bindings;
    }
    AcquireSRWLockExclusive(&g_ShaderLock);
    (*g_Shaders)[Shader] = std::move(Info);
    const size_t Count = g_Shaders->size();
    ReleaseSRWLockExclusive(&g_ShaderLock);

    if (TemporalAA) {
        g_TaaShaderKnown.store(true);
        MpLog(Line);
    }
    if (!Named && !g_NoReflectionLogged.exchange(true)) {
        MpLog("[UpscalerProbe] a compute shader carries no reflection names (hash=" + Hex64(Hash) +
              "); shaders like it are known by hash only");
    }
    if (Count == 1 || Count % 250 == 0) MpLog("[UpscalerProbe] compute shaders recorded: " + std::to_string(Count));
}

// ---- describing what a dispatch has bound ----
std::string NarrowName(const wchar_t* Wide) {
    char Buf[128] = {};
    WideCharToMultiByte(CP_UTF8, 0, Wide, -1, Buf, sizeof(Buf) - 1, nullptr, nullptr);
    return Buf;
}

std::string DescribeResource(ID3D11Resource* Resource) {
    if (Resource == nullptr) return "-";
    char Buf[160] = {};
    D3D11_RESOURCE_DIMENSION Dimension = D3D11_RESOURCE_DIMENSION_UNKNOWN;
    Resource->GetType(&Dimension);
    if (Dimension == D3D11_RESOURCE_DIMENSION_TEXTURE2D) {
        ID3D11Texture2D* Texture = nullptr;
        if (SUCCEEDED(Resource->QueryInterface(__uuidof(ID3D11Texture2D), reinterpret_cast<void**>(&Texture))) && Texture) {
            D3D11_TEXTURE2D_DESC Desc{};
            Texture->GetDesc(&Desc);
            Texture->Release();
            std::snprintf(Buf, sizeof(Buf), "%ux%u f%u m%u%s", Desc.Width, Desc.Height, static_cast<unsigned>(Desc.Format),
                          Desc.MipLevels, Desc.ArraySize > 1 ? " arr" : "");
        }
    } else if (Dimension == D3D11_RESOURCE_DIMENSION_BUFFER) {
        ID3D11Buffer* Buffer = nullptr;
        if (SUCCEEDED(Resource->QueryInterface(__uuidof(ID3D11Buffer), reinterpret_cast<void**>(&Buffer))) && Buffer) {
            D3D11_BUFFER_DESC Desc{};
            Buffer->GetDesc(&Desc);
            Buffer->Release();
            std::snprintf(Buf, sizeof(Buf), "buf%u", Desc.ByteWidth);
        }
    } else {
        std::snprintf(Buf, sizeof(Buf), "dim%d", static_cast<int>(Dimension));
    }
    std::string Out = Buf;
    char Name[96] = {};
    UINT NameSize = sizeof(Name) - 1;
    if (SUCCEEDED(Resource->GetPrivateData(kDebugObjectName, &NameSize, Name)) && NameSize > 0) {
        Name[NameSize < sizeof(Name) ? NameSize : sizeof(Name) - 1] = '\0';
        Out += " '" + std::string(Name) + "'";
    }
    return Out;
}

std::string DescribeBindings(ID3D11DeviceContext* Context) {
    std::string Out;
    ID3D11ShaderResourceView* Srvs[kSrvSlots] = {};
    Context->CSGetShaderResources(0, kSrvSlots, Srvs);
    for (UINT i = 0; i < kSrvSlots; ++i) {
        if (!Srvs[i]) continue;
        ID3D11Resource* Resource = nullptr;
        Srvs[i]->GetResource(&Resource);
        Out += " t" + std::to_string(i) + "=" + DescribeResource(Resource);
        if (Resource) Resource->Release();
        Srvs[i]->Release();
    }
    ID3D11UnorderedAccessView* Uavs[kUavSlots] = {};
    Context->CSGetUnorderedAccessViews(0, kUavSlots, Uavs);
    for (UINT i = 0; i < kUavSlots; ++i) {
        if (!Uavs[i]) continue;
        ID3D11Resource* Resource = nullptr;
        Uavs[i]->GetResource(&Resource);
        Out += " u" + std::to_string(i) + "=" + DescribeResource(Resource);
        if (Resource) Resource->Release();
        Uavs[i]->Release();
    }
    return Out;
}

// The compute stage's bound textures (references held until destruction).
struct BoundTexture {
    ID3D11Resource* Resource = nullptr;
    bool Texture2D = false;
    UINT Width = 0;
    UINT Height = 0;
    DXGI_FORMAT Format = DXGI_FORMAT_UNKNOWN;
};

void ReadTexture(ID3D11View* View, BoundTexture& Out) {
    View->GetResource(&Out.Resource);
    if (Out.Resource == nullptr) return;
    ID3D11Texture2D* Texture = nullptr;
    if (SUCCEEDED(Out.Resource->QueryInterface(__uuidof(ID3D11Texture2D), reinterpret_cast<void**>(&Texture))) && Texture) {
        D3D11_TEXTURE2D_DESC Desc{};
        Texture->GetDesc(&Desc);
        Texture->Release();
        Out.Texture2D = true;
        Out.Width = Desc.Width;
        Out.Height = Desc.Height;
        Out.Format = Desc.Format;
    }
}

struct BoundSet {
    BoundTexture Srv[kSrvSlots];
    BoundTexture Uav[kUavSlots];
    int UavCount = 0;

    explicit BoundSet(ID3D11DeviceContext* Context) {
        ID3D11ShaderResourceView* Srvs[kSrvSlots] = {};
        Context->CSGetShaderResources(0, kSrvSlots, Srvs);
        for (UINT i = 0; i < kSrvSlots; ++i) {
            if (!Srvs[i]) continue;
            ReadTexture(Srvs[i], Srv[i]);
            Srvs[i]->Release();
        }
        ID3D11UnorderedAccessView* Uavs[kUavSlots] = {};
        Context->CSGetUnorderedAccessViews(0, kUavSlots, Uavs);
        for (UINT i = 0; i < kUavSlots; ++i) {
            if (!Uavs[i]) continue;
            ReadTexture(Uavs[i], Uav[i]);
            Uavs[i]->Release();
            ++UavCount;
        }
    }
    ~BoundSet() {
        for (BoundTexture& T : Srv) if (T.Resource) T.Resource->Release();
        for (BoundTexture& T : Uav) if (T.Resource) T.Resource->Release();
    }
    BoundSet(const BoundSet&) = delete;
    BoundSet& operator=(const BoundSet&) = delete;
};

bool IsDepthFormat(DXGI_FORMAT Format) {
    switch (Format) {
        case DXGI_FORMAT_R32G8X24_TYPELESS:
        case DXGI_FORMAT_D32_FLOAT_S8X24_UINT:
        case DXGI_FORMAT_R32_FLOAT_X8X24_TYPELESS:
        case DXGI_FORMAT_R32_TYPELESS:
        case DXGI_FORMAT_D32_FLOAT:
        case DXGI_FORMAT_R24G8_TYPELESS:
        case DXGI_FORMAT_D24_UNORM_S8_UINT:
        case DXGI_FORMAT_R24_UNORM_X8_TYPELESS: return true;
        default: return false;
    }
}

// Which SRV slot of the TAA dispatch holds what. The scene textures may be a few pixels larger than the view (the engine
// rounds its buffer sizes), so "view size" allows a small margin.
struct TaaSlots {
    int Color = -1;
    int Depth = -1;
    int Velocity = -1;  // a view-size texture, or the engine's 1x1 dummy when nothing drew velocity
    bool VelocityDummy = false;
    int History = -1;
    int EyeAdaptation = -1;
};

// [2026-11-08] The scene colour the TAA reads is half-float RGBA, or R11G11B10 with Post Processing on Low or Medium
// (r.SceneColorFormat=3). Only half-float was known: an R11G11B10 colour was taken for the velocity (HDR colour decoded as motion,
// every pixel "moving" up to the half-float limit) and the TAA history for the colour, so the upscaler smeared the frame into
// streaks (Post Processing Low). The velocity is the engine's 16-bit UNORM, two channels or four.
bool IsSceneColorFormat(DXGI_FORMAT Format) {
    return Format == DXGI_FORMAT_R16G16B16A16_FLOAT || Format == DXGI_FORMAT_R11G11B10_FLOAT;
}

bool IsVelocityFormat(DXGI_FORMAT Format) {
    switch (Format) {
        case DXGI_FORMAT_R16G16_TYPELESS:
        case DXGI_FORMAT_R16G16_UNORM:
        case DXGI_FORMAT_R16G16B16A16_TYPELESS:
        case DXGI_FORMAT_R16G16B16A16_UNORM: return true;
        default: return false;
    }
}

TaaSlots ClassifyTaa(const BoundSet& Bound, int32_t ViewW, int32_t ViewH, int32_t OutW, int32_t OutH) {
    TaaSlots Slots;
    auto ViewSized = [&](const BoundTexture& T) {
        return T.Width >= static_cast<UINT>(ViewW) && T.Width <= static_cast<UINT>(ViewW) + 16 &&
               T.Height >= static_cast<UINT>(ViewH) && T.Height <= static_cast<UINT>(ViewH) + 16;
    };
    for (int i = 0; i < static_cast<int>(kSrvSlots); ++i) {
        const BoundTexture& T = Bound.Srv[i];
        if (!T.Texture2D) continue;
        if (T.Width == 1 && T.Height == 1) {
            if (T.Format == DXGI_FORMAT_R32G32B32A32_FLOAT && Slots.EyeAdaptation < 0) {
                Slots.EyeAdaptation = i;
            } else if (Slots.Velocity < 0) {
                Slots.Velocity = i;
                Slots.VelocityDummy = true;
            }
        } else if (IsDepthFormat(T.Format) && ViewSized(T)) {
            if (Slots.Depth < 0) Slots.Depth = i;
        } else if (IsSceneColorFormat(T.Format) && ViewSized(T) && Slots.Color < 0) {
            Slots.Color = i;
        } else if (T.Format == DXGI_FORMAT_R16G16B16A16_FLOAT && T.Width == static_cast<UINT>(OutW) &&
                   T.Height == static_cast<UINT>(OutH) && Slots.History < 0) {
            Slots.History = i;
        } else if (IsVelocityFormat(T.Format) && ViewSized(T) && (Slots.Velocity < 0 || Slots.VelocityDummy)) {
            Slots.Velocity = i;
            Slots.VelocityDummy = false;
        }
    }
    return Slots;
}

// [2026-11-01] The engine's temporal AA always binds its 1x1 eye-adaptation texture and reads nothing at half the view size.
// Depth of field's recombine pass, which adds the blur layers and the separately drawn effects (particles, fire, spells) back,
// also writes an output-size target at a render scale of 100 % and runs first, but binds three half-size layers and no 1x1
// texture: taken for the TAA, the upscaler replaced it and those effects were gone.
bool LooksLikeTaa(const BoundSet& Bound, int32_t ViewW, int32_t ViewH) {
    bool EyeAdaptation = false;
    for (int i = 0; i < static_cast<int>(kSrvSlots); ++i) {
        const BoundTexture& T = Bound.Srv[i];
        if (!T.Texture2D) continue;
        if (T.Width == 1 && T.Height == 1) {
            EyeAdaptation = true;
            continue;
        }
        const int32_t W = static_cast<int32_t>(T.Width), H = static_cast<int32_t>(T.Height);
        if (std::abs(W - ViewW / 2) <= 8 && std::abs(H - ViewH / 2) <= 8) return false;
    }
    return EyeAdaptation;
}

std::string SlotText(int Slot) {
    return Slot < 0 ? std::string("none") : "t" + std::to_string(Slot);
}

std::string DescribeTaaSlots(const BoundSet& Bound, const TaaSlots& Slots) {
    char Fmt[24];
    std::string Velocity = SlotText(Slots.Velocity);
    if (Slots.Velocity >= 0) {
        std::snprintf(Fmt, sizeof(Fmt), " f%u", static_cast<unsigned>(Bound.Srv[Slots.Velocity].Format));
        Velocity += Slots.VelocityDummy ? " (1x1 dummy)" : Fmt;
    }
    return "colour=" + SlotText(Slots.Color) + " depth=" + SlotText(Slots.Depth) + " velocity=" + Velocity +
           " history=" + SlotText(Slots.History) + " eye=" + SlotText(Slots.EyeAdaptation) +
           " uavs=" + std::to_string(Bound.UavCount);
}

bool IntegerVar(const std::string& Name) {
    return (Name.size() > 1 && Name[0] == 'b' && Name[1] >= 'A' && Name[1] <= 'Z') || Name.find("PixelCoord") != std::string::npos;
}

// Copies the temporal AA shader's $Globals constant buffer to a staging buffer and reads it (one GPU wait; only on the first
// temporal AA dispatch and during a dump).
std::string ReadBackGlobals(ID3D11DeviceContext* Context, int Slot, const std::vector<ShaderVar>& Vars) {
    if (Slot < 0 || Slot >= D3D11_COMMONSHADER_CONSTANT_BUFFER_API_SLOT_COUNT) return "no $Globals slot";
    ID3D11Buffer* Constants = nullptr;
    Context->CSGetConstantBuffers(static_cast<UINT>(Slot), 1, &Constants);
    if (Constants == nullptr) return "no $Globals buffer bound";
    D3D11_BUFFER_DESC Desc{};
    Constants->GetDesc(&Desc);
    ID3D11Device* Device = nullptr;
    Context->GetDevice(&Device);
    std::string Out;
    D3D11_BUFFER_DESC StagingDesc{};
    StagingDesc.ByteWidth = Desc.ByteWidth;
    StagingDesc.Usage = D3D11_USAGE_STAGING;
    StagingDesc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
    ID3D11Buffer* Staging = nullptr;
    HRESULT Hr = Device ? Device->CreateBuffer(&StagingDesc, nullptr, &Staging) : E_FAIL;
    if (SUCCEEDED(Hr) && Staging) {
        Context->CopyResource(Staging, Constants);
        D3D11_MAPPED_SUBRESOURCE Mapped{};
        Hr = Context->Map(Staging, 0, D3D11_MAP_READ, 0, &Mapped);
        if (SUCCEEDED(Hr) && Mapped.pData) {
            const auto* Bytes = static_cast<const uint8_t*>(Mapped.pData);
            for (const ShaderVar& Var : Vars) {
                if (Var.Offset + Var.Size > Desc.ByteWidth || Var.Size == 0) continue;
                const uint32_t Count = (Var.Size / 4) < 4 ? Var.Size / 4 : 4;
                Out += " " + Var.Name + "=";
                for (uint32_t i = 0; i < Count; ++i) {
                    char Buf[32];
                    if (IntegerVar(Var.Name)) {
                        int32_t Value;
                        std::memcpy(&Value, Bytes + Var.Offset + i * 4, 4);
                        std::snprintf(Buf, sizeof(Buf), "%s%d", i ? "," : "", Value);
                    } else {
                        float Value;
                        std::memcpy(&Value, Bytes + Var.Offset + i * 4, 4);
                        std::snprintf(Buf, sizeof(Buf), "%s%.5g", i ? "," : "", Value);
                    }
                    Out += Buf;
                }
            }
            Context->Unmap(Staging, 0);
        } else {
            Out = "map failed hr=" + Hex64(static_cast<uint32_t>(Hr));
        }
        Staging->Release();
    } else {
        Out = "staging buffer failed hr=" + Hex64(static_cast<uint32_t>(Hr));
    }
    if (Device) Device->Release();
    Constants->Release();
    return "bytes=" + std::to_string(Desc.ByteWidth) + Out;
}

// ---- the upscaler pass ----
std::wstring ExeDirectory() {
    wchar_t Path[MAX_PATH] = {};
    const DWORD Length = GetModuleFileNameW(nullptr, Path, MAX_PATH);
    if (Length == 0 || Length >= MAX_PATH) return {};
    std::wstring Directory(Path, Length);
    const size_t Slash = Directory.find_last_of(L'\\');
    return Slash == std::wstring::npos ? std::wstring() : Directory.substr(0, Slash);
}

// Saves the compute stage's bindings before the motion pass and the upscaler run and puts them back after, so the engine's RHI
// (which caches what it bound) finds the stage as it left it. The upscaler binds nothing in the other stages; GraphicsSnapshot
// checks that once and logs any difference. (A D3D11.1 context-state block would isolate
// everything, but swapping one in makes overlay tools such as RTSS take the game for a D3D10 one and draw nothing.)
class ComputeStateScope {
public:
    static constexpr UINT kSrvs = D3D11_COMMONSHADER_INPUT_RESOURCE_SLOT_COUNT;
    static constexpr UINT kUavs = D3D11_PS_CS_UAV_REGISTER_COUNT;
    static constexpr UINT kConstants = D3D11_COMMONSHADER_CONSTANT_BUFFER_API_SLOT_COUNT;
    static constexpr UINT kSamplers = D3D11_COMMONSHADER_SAMPLER_SLOT_COUNT;

    explicit ComputeStateScope(ID3D11DeviceContext* InContext) : Context(InContext) {
        Context->CSGetShader(&Shader, nullptr, nullptr);
        Context->CSGetShaderResources(0, kSrvs, Srvs);
        Context->CSGetUnorderedAccessViews(0, kUavs, Uavs);
        Context->CSGetConstantBuffers(0, kConstants, Constants);
        Context->CSGetSamplers(0, kSamplers, Samplers);
    }
    ~ComputeStateScope() {
        // UAVs first: a texture the plugin left bound as a UAV would otherwise knock the engine's views of it off the SRV slots.
        UINT KeepCounters[kUavs];
        for (UINT& Count : KeepCounters) Count = static_cast<UINT>(-1);
        Context->CSSetUnorderedAccessViews(0, kUavs, Uavs, KeepCounters);
        Context->CSSetShaderResources(0, kSrvs, Srvs);
        Context->CSSetConstantBuffers(0, kConstants, Constants);
        Context->CSSetSamplers(0, kSamplers, Samplers);
        Context->CSSetShader(Shader, nullptr, 0);
        if (Shader) Shader->Release();
        for (auto* View : Srvs) if (View) View->Release();
        for (auto* View : Uavs) if (View) View->Release();
        for (auto* Buffer : Constants) if (Buffer) Buffer->Release();
        for (auto* Sampler : Samplers) if (Sampler) Sampler->Release();
    }
    ComputeStateScope(const ComputeStateScope&) = delete;
    ComputeStateScope& operator=(const ComputeStateScope&) = delete;

private:
    ID3D11DeviceContext* Context;
    ID3D11ComputeShader* Shader = nullptr;
    ID3D11ShaderResourceView* Srvs[kSrvs] = {};
    ID3D11UnorderedAccessView* Uavs[kUavs] = {};
    ID3D11Buffer* Constants[kConstants] = {};
    ID3D11SamplerState* Samplers[kSamplers] = {};
};

// The graphics-pipeline objects the engine has bound (pointers only), to check once that the plugin leaves them alone.
struct GraphicsSnapshot {
    void* Items[12] = {};
    static constexpr const char* kNames[12] = {"VS", "PS", "GS", "HS", "DS", "input layout", "rasterizer", "blend",
                                               "depth-stencil", "render target 0", "depth target", "PS view 0"};
    explicit GraphicsSnapshot(ID3D11DeviceContext* Context) {
        ID3D11VertexShader* Vs = nullptr;
        ID3D11PixelShader* Ps = nullptr;
        ID3D11GeometryShader* Gs = nullptr;
        ID3D11HullShader* Hs = nullptr;
        ID3D11DomainShader* Ds = nullptr;
        ID3D11InputLayout* Layout = nullptr;
        ID3D11RasterizerState* Raster = nullptr;
        ID3D11BlendState* Blend = nullptr;
        ID3D11DepthStencilState* DepthStencil = nullptr;
        ID3D11RenderTargetView* Rtv = nullptr;
        ID3D11DepthStencilView* Dsv = nullptr;
        ID3D11ShaderResourceView* PsView = nullptr;
        FLOAT Factor[4];
        UINT Mask = 0, StencilRef = 0;
        Context->VSGetShader(&Vs, nullptr, nullptr);
        Context->PSGetShader(&Ps, nullptr, nullptr);
        Context->GSGetShader(&Gs, nullptr, nullptr);
        Context->HSGetShader(&Hs, nullptr, nullptr);
        Context->DSGetShader(&Ds, nullptr, nullptr);
        Context->IAGetInputLayout(&Layout);
        Context->RSGetState(&Raster);
        Context->OMGetBlendState(&Blend, Factor, &Mask);
        Context->OMGetDepthStencilState(&DepthStencil, &StencilRef);
        Context->OMGetRenderTargets(1, &Rtv, &Dsv);
        Context->PSGetShaderResources(0, 1, &PsView);
        IUnknown* Objects[12] = {Vs, Ps, Gs, Hs, Ds, Layout, Raster, Blend, DepthStencil, Rtv, Dsv, PsView};
        for (int i = 0; i < 12; ++i) {
            Items[i] = Objects[i];
            if (Objects[i]) Objects[i]->Release();  // only the addresses are compared
        }
    }
    std::string Differences(const GraphicsSnapshot& After) const {
        std::string Out;
        for (int i = 0; i < 12; ++i) {
            if (Items[i] != After.Items[i]) Out += std::string(Out.empty() ? "" : ", ") + kNames[i];
        }
        return Out;
    }
};

// The game's main window: this process's largest visible top-level window (FSR starts with the first rendered frame).
void RememberGameWindow() {
    struct Search {
        HWND Best = nullptr;
        LONG Area = 0;
    } State;
    EnumWindows(
        [](HWND Window, LPARAM Param) -> BOOL {
            DWORD Pid = 0;
            GetWindowThreadProcessId(Window, &Pid);
            if (Pid != GetCurrentProcessId() || !IsWindowVisible(Window)) return TRUE;
            RECT Rect{};
            GetClientRect(Window, &Rect);
            auto* S = reinterpret_cast<Search*>(Param);
            const LONG Area = (Rect.right - Rect.left) * (Rect.bottom - Rect.top);
            if (Area > S->Area) {
                S->Area = Area;
                S->Best = Window;
            }
            return TRUE;
        },
        reinterpret_cast<LPARAM>(&State));
    g_GameWindow.store(State.Best);
}

void ReleaseMotionObjects() {
    for (IUnknown** Object : {reinterpret_cast<IUnknown**>(&g_DepthSrv), reinterpret_cast<IUnknown**>(&g_VelocitySrv),
                              reinterpret_cast<IUnknown**>(&g_MotionUav), reinterpret_cast<IUnknown**>(&g_MotionVectors),
                              reinterpret_cast<IUnknown**>(&g_MotionShader), reinterpret_cast<IUnknown**>(&g_MotionConstants)}) {
        if (*Object) {
            (*Object)->Release();
            *Object = nullptr;
        }
    }
    g_DepthSrvResource = nullptr;
    g_VelocitySrvResource = nullptr;
}

void ShutdownPlugin(const char* Why) {
    if (g_PluginStopped.exchange(true)) return;
    AcquireSRWLockExclusive(&g_PluginLock);  // waits for an evaluation in progress
    // Diagnostics for the exit time: either step can be skipped with a flag.
    if (g_PluginReady && g_PluginShutdown && !MpExeRelativeFlagPresent(L"UPSCALER_DEBUG_NO_SHUTDOWN.flag")) g_PluginShutdown();
    if (!MpExeRelativeFlagPresent(L"UPSCALER_DEBUG_NO_RELEASE.flag")) ReleaseMotionObjects();
    g_PluginReady = false;
    ReleaseSRWLockExclusive(&g_PluginLock);
    MpLog(std::string("[UpscalerProbe] FSR shut down (") + Why + "); the engine's TAA runs from here");
}

BOOL WINAPI DestroyWindowHook(HWND Window) {
    if (Window != nullptr && Window == g_GameWindow.load()) ShutdownPlugin("the game window is closing");
    return g_OrigDestroyWindow(Window);
}

// [2026-10-29] FSR built into the runtime: the frame plus the camera data it needs.
int __cdecl FsrPluginEvaluate(const ParadoxUpscalerFrame* Frame, char* Message, uint32_t MessageSize) {
    FsrUpscalerFrame Fsr;
    Fsr.Context = Frame->Context;
    Fsr.Color = Frame->Color;
    Fsr.Depth = Frame->Depth;
    Fsr.MotionVectors = Frame->MotionVectors;
    Fsr.Output = Frame->Output;
    Fsr.RenderWidth = Frame->RenderWidth;
    Fsr.RenderHeight = Frame->RenderHeight;
    Fsr.OutputWidth = Frame->OutputWidth;
    Fsr.OutputHeight = Frame->OutputHeight;
    Fsr.JitterX = Frame->JitterX;
    Fsr.JitterY = Frame->JitterY;
    Fsr.MotionScaleX = Frame->MotionScaleX;
    Fsr.MotionScaleY = Frame->MotionScaleY;
    Fsr.Reset = Frame->Reset != 0;
    Fsr.CameraNear = g_CameraNear.load();
    Fsr.CameraFovY = g_CameraFovY.load();
    Fsr.FrameTimeMs = g_FrameTimeMs.load();
    Fsr.Sharpness = Choice().Sharpness;
    std::string Text;
    const bool Ok = FsrUpscalerEvaluate(Fsr, Text);
    if (Message && MessageSize) std::snprintf(Message, MessageSize, "%s", Text.c_str());
    return Ok ? 1 : 0;
}

void __cdecl FsrPluginShutdown() {
    FsrUpscalerShutdown();
}

bool LoadFsr(ID3D11DeviceContext* Context) {
    ID3D11Device* Device = nullptr;
    Context->GetDevice(&Device);
    if (Device == nullptr) return false;
    std::string Message;
    g_PluginReady = FsrUpscalerInit(Device, Message);
    Device->Release();
    g_PluginEvaluate = &FsrPluginEvaluate;
    g_PluginShutdown = &FsrPluginShutdown;
    char Line[200];
    std::snprintf(Line, sizeof(Line), "[UpscalerProbe] FSR 2.2 (built in) %s: %s; sharpness %.2f", g_PluginReady ? "ready" : "not usable",
                  Message.c_str(), Choice().Sharpness);
    MpLog(Line);
    if (g_PluginReady) RememberGameWindow();
    return g_PluginReady;
}

bool LoadPlugin(ID3D11DeviceContext* Context) {
    if (g_PluginTried) return g_PluginReady;
    g_PluginTried = true;
    return LoadFsr(Context);
}

// The render-size motion-vector texture the motion pass writes and the plugin reads (zero until the first pass).
bool EnsureMotionVectors(ID3D11DeviceContext* Context, UINT Width, UINT Height) {
    if (g_MotionVectors && g_MotionUav && g_MotionWidth == Width && g_MotionHeight == Height) return true;
    if (g_MotionUav) {
        g_MotionUav->Release();
        g_MotionUav = nullptr;
    }
    if (g_MotionVectors) {
        g_MotionVectors->Release();
        g_MotionVectors = nullptr;
    }
    ID3D11Device* Device = nullptr;
    Context->GetDevice(&Device);
    if (Device == nullptr) return false;
    D3D11_TEXTURE2D_DESC Desc{};
    Desc.Width = Width;
    Desc.Height = Height;
    Desc.MipLevels = 1;
    Desc.ArraySize = 1;
    Desc.Format = DXGI_FORMAT_R16G16_FLOAT;
    Desc.SampleDesc.Count = 1;
    Desc.Usage = D3D11_USAGE_DEFAULT;
    Desc.BindFlags = D3D11_BIND_SHADER_RESOURCE | D3D11_BIND_UNORDERED_ACCESS;
    std::vector<uint32_t> Zero(static_cast<size_t>(Width) * Height, 0u);
    D3D11_SUBRESOURCE_DATA Data{Zero.data(), Width * 4, 0};
    HRESULT Hr = Device->CreateTexture2D(&Desc, &Data, &g_MotionVectors);
    if (SUCCEEDED(Hr) && g_MotionVectors) Hr = Device->CreateUnorderedAccessView(g_MotionVectors, nullptr, &g_MotionUav);
    Device->Release();
    if (FAILED(Hr) || g_MotionVectors == nullptr || g_MotionUav == nullptr) {
        if (g_MotionVectors) g_MotionVectors->Release();
        g_MotionVectors = nullptr;
        g_MotionUav = nullptr;
        MpLog("[UpscalerProbe] motion-vector texture failed hr=" + Hex64(static_cast<uint32_t>(Hr)));
        return false;
    }
    g_MotionWidth = Width;
    g_MotionHeight = Height;
    return true;
}

// The shader-resource format for reading a (possibly typeless) engine texture.
DXGI_FORMAT ReadFormat(DXGI_FORMAT Format) {
    switch (Format) {
        case DXGI_FORMAT_R32G8X24_TYPELESS:
        case DXGI_FORMAT_D32_FLOAT_S8X24_UINT: return DXGI_FORMAT_R32_FLOAT_X8X24_TYPELESS;
        case DXGI_FORMAT_R32_TYPELESS:
        case DXGI_FORMAT_D32_FLOAT: return DXGI_FORMAT_R32_FLOAT;
        case DXGI_FORMAT_R24G8_TYPELESS:
        case DXGI_FORMAT_D24_UNORM_S8_UINT: return DXGI_FORMAT_R24_UNORM_X8_TYPELESS;
        case DXGI_FORMAT_R16G16_TYPELESS: return DXGI_FORMAT_R16G16_UNORM;
        case DXGI_FORMAT_R16G16B16A16_TYPELESS: return DXGI_FORMAT_R16G16B16A16_UNORM;
        default: return Format;
    }
}

// A cached shader-resource view of an engine texture (the view holds a reference, so the address cannot be reused).
ID3D11ShaderResourceView* ViewOf(ID3D11Device* Device, const BoundTexture& Texture, ID3D11Resource*& CachedFor,
                                 ID3D11ShaderResourceView*& Cached) {
    if (Cached && CachedFor == Texture.Resource) return Cached;
    if (Cached) {
        Cached->Release();
        Cached = nullptr;
        CachedFor = nullptr;
    }
    D3D11_SHADER_RESOURCE_VIEW_DESC Desc{};
    Desc.Format = ReadFormat(Texture.Format);
    Desc.ViewDimension = D3D11_SRV_DIMENSION_TEXTURE2D;
    Desc.Texture2D.MostDetailedMip = 0;
    Desc.Texture2D.MipLevels = 1;
    const HRESULT Hr = Device->CreateShaderResourceView(Texture.Resource, &Desc, &Cached);
    if (FAILED(Hr) || Cached == nullptr) {
        Cached = nullptr;
        MpLog("[UpscalerProbe] shader view for f" + std::to_string(static_cast<unsigned>(Texture.Format)) + " failed hr=" +
              Hex64(static_cast<uint32_t>(Hr)));
        return nullptr;
    }
    CachedFor = Texture.Resource;
    return Cached;
}

bool EnsureMotionPass(ID3D11Device* Device) {
    if (g_MotionPassTried) return g_MotionShader != nullptr && g_MotionConstants != nullptr;
    g_MotionPassTried = true;
    HRESULT Hr = Device->CreateComputeShader(kUpscalerMotionCs, sizeof(kUpscalerMotionCs), nullptr, &g_MotionShader);
    if (SUCCEEDED(Hr)) {
        D3D11_BUFFER_DESC Desc{};
        Desc.ByteWidth = sizeof(MotionParams);
        Desc.Usage = D3D11_USAGE_DEFAULT;
        Desc.BindFlags = D3D11_BIND_CONSTANT_BUFFER;
        Hr = Device->CreateBuffer(&Desc, nullptr, &g_MotionConstants);
    }
    if (FAILED(Hr)) MpLog("[UpscalerProbe] motion pass setup failed hr=" + Hex64(static_cast<uint32_t>(Hr)) + "; motion stays zero");
    return SUCCEEDED(Hr) && g_MotionShader && g_MotionConstants;
}

// Writes this frame's motion vectors (camera motion from depth, the engine's velocity where it drew some). Runs inside the
// plugin's ComputeStateScope; false leaves the texture zeroed.
bool RunMotionPass(ID3D11DeviceContext* Context, const BoundSet& Bound, const TaaSlots& Slots, UINT Width, UINT Height) {
    ID3D11Device* Device = nullptr;
    Context->GetDevice(&Device);
    if (Device == nullptr) return false;
    bool Ready = g_ViewMatricesOk.load() == 1 && EnsureMotionPass(Device);
    ID3D11ShaderResourceView* Depth = Ready ? ViewOf(Device, Bound.Srv[Slots.Depth], g_DepthSrvResource, g_DepthSrv) : nullptr;
    ID3D11ShaderResourceView* Velocity = nullptr;
    if (Ready && Slots.Velocity >= 0 && !Slots.VelocityDummy) {
        Velocity = ViewOf(Device, Bound.Srv[Slots.Velocity], g_VelocitySrvResource, g_VelocitySrv);
    }
    Device->Release();
    if (!Ready || Depth == nullptr) {
        const float Zero[4] = {};
        Context->ClearUnorderedAccessViewFloat(g_MotionUav, Zero);
        return false;
    }

    MotionParams Params{};
    AcquireSRWLockShared(&g_MotionLock);
    std::memcpy(Params.ClipToPrevClip, g_ClipToPrevClip, sizeof(Params.ClipToPrevClip));
    ReleaseSRWLockShared(&g_MotionLock);
    Params.ViewSize[0] = static_cast<float>(Width);
    Params.ViewSize[1] = static_cast<float>(Height);
    Params.InvViewSize[0] = 1.0f / static_cast<float>(Width);
    Params.InvViewSize[1] = 1.0f / static_cast<float>(Height);
    Params.UseVelocity = Velocity ? 1u : 0u;
    Context->UpdateSubresource(g_MotionConstants, 0, nullptr, &Params, 0, 0);

    ID3D11ShaderResourceView* Srvs[2] = {Depth, Velocity};
    Context->CSSetShader(g_MotionShader, nullptr, 0);
    Context->CSSetShaderResources(0, 2, Srvs);
    Context->CSSetUnorderedAccessViews(0, 1, &g_MotionUav, nullptr);
    Context->CSSetConstantBuffers(0, 1, &g_MotionConstants);
    g_OrigDispatch(Context, (Width + 7) / 8, (Height + 7) / 8, 1);
    // Unbind, so the plugin can read the motion texture.
    ID3D11UnorderedAccessView* NoUav = nullptr;
    ID3D11ShaderResourceView* NoSrvs[2] = {};
    Context->CSSetUnorderedAccessViews(0, 1, &NoUav, nullptr);
    Context->CSSetShaderResources(0, 2, NoSrvs);
    Context->CSSetShader(nullptr, nullptr, 0);
    return true;
}

float HalfToFloat(uint16_t Half) {
    const uint32_t Sign = (Half & 0x8000u) << 16, Exponent = (Half >> 10) & 0x1F, Mantissa = Half & 0x3FF;
    uint32_t Bits;
    if (Exponent == 0) {
        if (Mantissa == 0) {
            Bits = Sign;
        } else {  // subnormal
            float Value = std::ldexp(static_cast<float>(Mantissa), -24);
            return (Half & 0x8000u) ? -Value : Value;
        }
    } else if (Exponent == 31) {
        Bits = Sign | 0x7F800000u | (Mantissa << 13);
    } else {
        Bits = Sign | ((Exponent + 112) << 23) | (Mantissa << 13);
    }
    float Out;
    std::memcpy(&Out, &Bits, sizeof(Out));
    return Out;
}

// Reads the motion texture back (one GPU wait; dump frames only) and logs how much motion it holds.
void LogMotionStats(ID3D11DeviceContext* Context, UINT Width, UINT Height) {
    ID3D11Device* Device = nullptr;
    Context->GetDevice(&Device);
    if (Device == nullptr) return;
    D3D11_TEXTURE2D_DESC Desc{};
    g_MotionVectors->GetDesc(&Desc);
    Desc.Usage = D3D11_USAGE_STAGING;
    Desc.BindFlags = 0;
    Desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
    ID3D11Texture2D* Staging = nullptr;
    if (SUCCEEDED(Device->CreateTexture2D(&Desc, nullptr, &Staging)) && Staging) {
        Context->CopyResource(Staging, g_MotionVectors);
        D3D11_MAPPED_SUBRESOURCE Mapped{};
        if (SUCCEEDED(Context->Map(Staging, 0, D3D11_MAP_READ, 0, &Mapped))) {
            double Sum = 0.0;
            float Max = 0.0f, MaxX = 0.0f, MaxY = 0.0f;
            uint64_t Moving = 0, Bad = 0;
            for (UINT y = 0; y < Height && y < Desc.Height; ++y) {
                const auto* Row = reinterpret_cast<const uint16_t*>(static_cast<const uint8_t*>(Mapped.pData) + y * Mapped.RowPitch);
                for (UINT x = 0; x < Width && x < Desc.Width; ++x) {
                    const float Mx = HalfToFloat(Row[x * 2]), My = HalfToFloat(Row[x * 2 + 1]);
                    if (!std::isfinite(Mx) || !std::isfinite(My)) {
                        ++Bad;
                        continue;
                    }
                    const float Length = std::sqrt(Mx * Mx + My * My);
                    Sum += Length;
                    if (Length > 0.01f) ++Moving;
                    if (Length > Max) {
                        Max = Length;
                        MaxX = Mx;
                        MaxY = My;
                    }
                }
            }
            Context->Unmap(Staging, 0);
            char Line[240];
            std::snprintf(Line, sizeof(Line),
                          "[UpscalerProbe] motion vectors %ux%u: mean %.4f px, max %.3f px (%.3f,%.3f), moving %llu px, non-finite %llu, "
                          "camera shift %.6f",
                          Width, Height, Sum / (static_cast<double>(Width) * Height), Max, MaxX, MaxY,
                          static_cast<unsigned long long>(Moving), static_cast<unsigned long long>(Bad), g_CameraShift.load());
            MpLog(Line);
        }
        Staging->Release();
    }
    Device->Release();
}

bool TryPluginLocked(ID3D11DeviceContext* Context, const BoundSet& Bound, const TaaSlots& Slots);

// Runs the plugin in place of the TAA dispatch. True when the output holds the plugin's frame (the engine's dispatch is then
// skipped); false leaves everything to the engine.
bool TryPlugin(ID3D11DeviceContext* Context, const BoundSet& Bound, const TaaSlots& Slots) {
    if (!g_PluginWanted.load() || !g_PluginOn.load() || g_PluginStopped.load()) return false;
    AcquireSRWLockShared(&g_PluginLock);
    const bool Done = !g_PluginStopped.load() && TryPluginLocked(Context, Bound, Slots);
    ReleaseSRWLockShared(&g_PluginLock);
    return Done;
}

bool TryPluginLocked(ID3D11DeviceContext* Context, const BoundSet& Bound, const TaaSlots& Slots) {
    if (Bound.UavCount != 1 || Slots.Color < 0 || Slots.Depth < 0) {
        if (!g_PluginShapeLogged) {
            g_PluginShapeLogged = true;
            MpLog("[UpscalerProbe] this TAA dispatch has " + std::to_string(Bound.UavCount) +
                  " outputs or no colour/depth; the engine's TAA runs it");
        }
        return false;
    }
    if (!LoadPlugin(Context)) return false;
    const BoundTexture& Color = Bound.Srv[Slots.Color];
    if (!EnsureMotionVectors(Context, Color.Width, Color.Height)) return false;

    ParadoxUpscalerFrame Frame{};
    Frame.Size = sizeof(Frame);
    Frame.Context = Context;
    Frame.Color = Color.Resource;
    Frame.Depth = Bound.Srv[Slots.Depth].Resource;
    Frame.MotionVectors = g_MotionVectors;
    Frame.Output = Bound.Uav[0].Resource;
    Frame.RenderWidth = static_cast<uint32_t>(g_ViewWidth.load());
    Frame.RenderHeight = static_cast<uint32_t>(g_ViewHeight.load());
    Frame.OutputWidth = static_cast<uint32_t>(g_OutWidth.load());
    Frame.OutputHeight = static_cast<uint32_t>(g_OutHeight.load());
    Frame.JitterX = g_JitterX.load() * g_JitterSign;
    Frame.JitterY = g_JitterY.load() * g_JitterSign;
    Frame.MotionScaleX = 1.0f;
    Frame.MotionScaleY = 1.0f;
    Frame.Reset = g_PluginResetNext.load() ? 1 : 0;
    if (Frame.Reset) g_PluginResets.fetch_add(1);

    char Message[256] = {};
    int Ok = 0;
    {
        ComputeStateScope Scope(Context);
        RunMotionPass(Context, Bound, Slots, Frame.RenderWidth, Frame.RenderHeight);
        if (g_DumpMotionStats.exchange(false)) LogMotionStats(Context, Frame.RenderWidth, Frame.RenderHeight);
        static bool s_GraphicsChecked = false;  // dispatch thread only
        if (!s_GraphicsChecked) {
            s_GraphicsChecked = true;
            const GraphicsSnapshot Before(Context);
            Ok = g_PluginEvaluate(&Frame, Message, sizeof(Message));
            const std::string Changed = Before.Differences(GraphicsSnapshot(Context));
            MpLog(Changed.empty() ? std::string("[UpscalerProbe] the plugin left the graphics pipeline untouched")
                                  : "[UpscalerProbe] the plugin changed graphics state (" + Changed + "); expect glitches");
        } else {
            Ok = g_PluginEvaluate(&Frame, Message, sizeof(Message));
        }
    }
    if (Ok == 1) {
        g_PluginResetNext.store(false);
        if (g_PluginFrames.fetch_add(1) == 0) {
            char Line[200];
            std::snprintf(Line, sizeof(Line), "[UpscalerProbe] first frame from the upscaler plugin: %ux%u -> %ux%u jitter=(%.3f,%.3f)",
                          Frame.RenderWidth, Frame.RenderHeight, Frame.OutputWidth, Frame.OutputHeight, Frame.JitterX,
                          Frame.JitterY);
            MpLog(Line);
        }
        return true;
    }
    g_PluginResetNext.store(true);
    const uint64_t Failures = g_PluginFailures.fetch_add(1) + 1;
    if (Failures <= 5 || Failures % kPeriodicFrames == 0) {
        MpLog("[UpscalerProbe] upscaler plugin failed (#" + std::to_string(Failures) + "): " + Message + "; the engine's TAA ran");
    }
    return false;
}

bool ObserveDispatch(ID3D11DeviceContext* Context, UINT X, UINT Y, UINT Z, bool Dumping, bool ShapeCandidate) {
    ID3D11ComputeShader* Shader = nullptr;
    Context->CSGetShader(&Shader, nullptr, nullptr);
    if (Shader) Shader->Release();  // only the address is used, as the key of the shader table

    bool Known = false, TemporalAA = false;
    AcquireSRWLockShared(&g_ShaderLock);
    const auto Found = g_Shaders->find(Shader);
    if (Found != g_Shaders->end()) {
        Known = true;
        TemporalAA = Found->second.TemporalAA;
    }
    ReleaseSRWLockShared(&g_ShaderLock);

    std::string ShapeText;
    bool Replaced = false;
    if (ShapeCandidate) {
        const int32_t OutW = g_OutWidth.load(), OutH = g_OutHeight.load();
        BoundSet Bound(Context);
        const BoundTexture& Out = Bound.Uav[0];
        const bool OutputSized = Out.Texture2D && Out.Width == static_cast<UINT>(OutW) && Out.Height == static_cast<UINT>(OutH);
        const bool Taa = OutputSized && LooksLikeTaa(Bound, g_ViewWidth.load(), g_ViewHeight.load());
        if (OutputSized && !Taa) {
            static int s_Skipped = 0;  // dispatch thread only
            if (s_Skipped++ < 3) {
                MpLog("[UpscalerProbe] an output-size compute pass that is not the TAA (no eye adaptation, or half-size layers: "
                      "depth of field's recombine) left to the engine | " + DescribeBindings(Context));
            }
        }
        if (Taa) {
            g_ShapeArmed.store(false);  // one TAA dispatch per frame
            g_ShapeMatches.fetch_add(1);
            TemporalAA = true;
            const TaaSlots Slots = ClassifyTaa(Bound, g_ViewWidth.load(), g_ViewHeight.load(), OutW, OutH);
            ShapeText = " | by shape: " + DescribeTaaSlots(Bound, Slots);
            Replaced = TryPlugin(Context, Bound, Slots);
            if (Replaced) ShapeText += " | upscaled by the plugin";
        }
    }
    if (!TemporalAA && !Dumping) return Replaced;

    uint64_t TaaIndex = 0;
    bool Log = false;
    if (TemporalAA) {
        TaaIndex = g_TaaDispatches.fetch_add(1) + 1;
        g_TaaThisFrame.fetch_add(1);
        Log = TaaIndex <= kFirstTaaDispatchesLogged || TaaIndex % kPeriodicFrames == 0;
    }
    int DumpIndex = 0;
    if (Dumping) {
        DumpIndex = g_DumpCount.fetch_add(1) + 1;
        Log |= DumpIndex <= kMaxDumpDispatches;
    }
    if (!Log) return Replaced;

    ShaderInfo Info;
    if (Known) {
        AcquireSRWLockShared(&g_ShaderLock);
        const auto Again = g_Shaders->find(Shader);
        if (Again != g_Shaders->end()) Info = Again->second;
        ReleaseSRWLockShared(&g_ShaderLock);
    }
    char Head[160];
    std::snprintf(Head, sizeof(Head), "[UpscalerProbe] %s groups=%u,%u,%u cs=%s", TemporalAA ? "TAA dispatch" : "dispatch", X, Y,
                  Z, Known ? Hex64(Info.Hash).c_str() : "unrecorded");
    std::string Line = Head;
    if (TemporalAA) Line += " #" + std::to_string(TaaIndex);
    if (Dumping) Line += " d" + std::to_string(DumpIndex);
    Line += " |" + DescribeBindings(Context) + ShapeText;
    if (Dumping && Known && !TemporalAA && !Info.Bindings.empty()) Line += " | names: " + Info.Bindings;
    MpLog(Line);
    if (TemporalAA && Info.GlobalsSlot >= 0 && (TaaIndex == 1 || Dumping)) {
        MpLog("[UpscalerProbe] TAA constants: " + ReadBackGlobals(Context, Info.GlobalsSlot, Info.Globals));
    }
    return Replaced;
}

// ---- D3D11 hooks ----
HRESULT STDMETHODCALLTYPE CreateComputeShaderHook(ID3D11Device* Device, const void* Code, SIZE_T Length,
                                                  ID3D11ClassLinkage* Linkage, ID3D11ComputeShader** Out) {
    const HRESULT Hr = g_OrigCreateComputeShader(Device, Code, Length, Linkage, Out);
    if (SUCCEEDED(Hr) && Out && *Out && Code && Length) RecordShader(*Out, static_cast<const uint8_t*>(Code), Length);
    return Hr;
}

void STDMETHODCALLTYPE DispatchHook(ID3D11DeviceContext* Context, UINT X, UINT Y, UINT Z) {
    const bool Dumping = g_Dumping.load(std::memory_order_relaxed);
    const bool ShapeCandidate = Z == 1 && g_ShapeArmed.load(std::memory_order_relaxed) &&
                                X == g_ExpectGroupsX.load(std::memory_order_relaxed) &&
                                Y == g_ExpectGroupsY.load(std::memory_order_relaxed);
    bool Replaced = false;
    if (Dumping || ShapeCandidate || g_TaaShaderKnown.load(std::memory_order_relaxed)) {
        Replaced = ObserveDispatch(Context, X, Y, Z, Dumping, ShapeCandidate);
    }
    if (!Replaced) g_OrigDispatch(Context, X, Y, Z);
}

// Hooks CreateComputeShader and Dispatch through the vtables of a device and its immediate context. The code behind them is
// d3d11.dll's, shared by every device in the process, so one device is enough.
void HookD3D(ID3D11Device* Device, ID3D11DeviceContext* Context, const char* How) {
    bool Expected = false;
    if (!g_D3DHooked.compare_exchange_strong(Expected, true)) return;
    void* CreateTarget = (*reinterpret_cast<void***>(Device))[kDeviceCreateComputeShaderSlot];
    void* DispatchTarget = (*reinterpret_cast<void***>(Context))[kContextDispatchSlot];
    MH_STATUS CreateStatus = MH_CreateHook(CreateTarget, reinterpret_cast<void*>(&CreateComputeShaderHook),
                                           reinterpret_cast<void**>(&g_OrigCreateComputeShader));
    if (CreateStatus == MH_OK) CreateStatus = MH_EnableHook(CreateTarget);
    MH_STATUS DispatchStatus = MH_CreateHook(DispatchTarget, reinterpret_cast<void*>(&DispatchHook),
                                             reinterpret_cast<void**>(&g_OrigDispatch));
    if (DispatchStatus == MH_OK) DispatchStatus = MH_EnableHook(DispatchTarget);
    MpLog(std::string("[UpscalerProbe] D3D11 hooks ") + How + ": CreateComputeShader=" + MH_StatusToString(CreateStatus) +
          " Dispatch=" + MH_StatusToString(DispatchStatus));
}

std::string AdapterName(ID3D11Device* Device) {
    IDXGIDevice* Dxgi = nullptr;
    if (FAILED(Device->QueryInterface(__uuidof(IDXGIDevice), reinterpret_cast<void**>(&Dxgi))) || !Dxgi) return "?";
    std::string Out = "?";
    IDXGIAdapter* Adapter = nullptr;
    if (SUCCEEDED(Dxgi->GetAdapter(&Adapter)) && Adapter) {
        DXGI_ADAPTER_DESC Desc{};
        if (SUCCEEDED(Adapter->GetDesc(&Desc))) {
            char Vendor[16];
            std::snprintf(Vendor, sizeof(Vendor), "%04X", Desc.VendorId);
            Out = "'" + NarrowName(Desc.Description) + "' vendor " + Vendor;
        }
        Adapter->Release();
    }
    Dxgi->Release();
    return Out;
}

HRESULT WINAPI CreateDeviceHook(IDXGIAdapter* Adapter, D3D_DRIVER_TYPE DriverType, HMODULE Software, UINT Flags,
                                const D3D_FEATURE_LEVEL* Levels, UINT LevelCount, UINT SdkVersion, ID3D11Device** OutDevice,
                                D3D_FEATURE_LEVEL* OutLevel, ID3D11DeviceContext** OutContext) {
    const HRESULT Hr = g_OrigCreateDevice(Adapter, DriverType, Software, Flags, Levels, LevelCount, SdkVersion, OutDevice,
                                          OutLevel, OutContext);
    const int Number = g_DeviceCount.fetch_add(1) + 1;
    if (SUCCEEDED(Hr) && OutDevice && *OutDevice) {
        char Head[128];
        std::snprintf(Head, sizeof(Head), "[UpscalerProbe] D3D11 device #%d: feature level 0x%X flags 0x%X adapter ", Number,
                      static_cast<unsigned>((*OutDevice)->GetFeatureLevel()), Flags);
        MpLog(Head + AdapterName(*OutDevice));
        ID3D11DeviceContext* Context = nullptr;
        (*OutDevice)->GetImmediateContext(&Context);
        if (Context) {
            HookD3D(*OutDevice, Context, "at device creation");
            Context->Release();
        }
    } else if (OutDevice) {
        MpLog("[UpscalerProbe] D3D11 device #" + std::to_string(Number) + " not created hr=" + Hex64(static_cast<uint32_t>(Hr)));
    }
    return Hr;
}

// When the engine's device was made before our hook (it should not be), a throwaway device gives the same vtables; compute
// shaders created before this stay unrecorded.
void HookD3DLate() {
    HMODULE D3D11 = GetModuleHandleW(L"d3d11.dll");
    auto Create = g_OrigCreateDevice ? g_OrigCreateDevice
                                     : reinterpret_cast<CreateDeviceFn>(D3D11 ? GetProcAddress(D3D11, "D3D11CreateDevice") : nullptr);
    if (Create == nullptr) {
        MpLog("[UpscalerProbe] d3d11.dll not loaded; no D3D11 hooks");
        return;
    }
    ID3D11Device* Device = nullptr;
    ID3D11DeviceContext* Context = nullptr;
    const HRESULT Hr = Create(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr, 0, nullptr, 0, D3D11_SDK_VERSION, &Device, nullptr,
                              &Context);
    if (SUCCEEDED(Hr) && Device && Context) {
        HookD3D(Device, Context, "late, from a temporary device (earlier compute shaders unrecorded)");
    } else {
        MpLog("[UpscalerProbe] temporary D3D11 device failed hr=" + Hex64(static_cast<uint32_t>(Hr)));
    }
    if (Context) Context->Release();
    if (Device) Device->Release();
}

// ---- the view and the pass inputs (engine memory: every read guarded) ----
bool CopyGuarded(void* Destination, const void* Source, size_t Size) {
    __try {
        std::memcpy(Destination, Source, Size);
        return true;
    } __except (EXCEPTION_EXECUTE_HANDLER) {
        return false;
    }
}

// An RDG texture's debug name: the first of its leading pointer fields that points at a printable wide string. Returns the
// field offset, or -1.
int ReadRdgName(const void* Texture, char* Out, size_t OutSize) {
    Out[0] = '\0';
    __try {
        for (int Field = 0; Field <= 0x10; Field += 8) {
            const wchar_t* Name = *reinterpret_cast<const wchar_t* const*>(static_cast<const uint8_t*>(Texture) + Field);
            if (Name == nullptr || (reinterpret_cast<uintptr_t>(Name) & 1) != 0) continue;
            size_t Length = 0;
            while (Length + 1 < OutSize && Name[Length] >= 32 && Name[Length] < 127) {
                Out[Length] = static_cast<char>(Name[Length]);
                ++Length;
            }
            if (Length >= 3 && Name[Length] == 0 &&
                ((Out[0] >= 'A' && Out[0] <= 'Z') || (Out[0] >= 'a' && Out[0] <= 'z'))) {
                Out[Length] = '\0';
                return Field;
            }
            Out[0] = '\0';
        }
    } __except (EXCEPTION_EXECUTE_HANDLER) {
        Out[0] = '\0';
    }
    return -1;
}

std::string TextureLabel(const void* Texture) {
    if (Texture == nullptr) return "null";
    if (!IsReadablePointer(Texture, 0x18)) return "unreadable";
    char Name[64];
    const int Field = ReadRdgName(Texture, Name, sizeof(Name));
    if (Field < 0) return "unnamed@" + MpPtr(Texture);
    return "'" + std::string(Name) + "'@+" + std::to_string(Field);
}

bool LooksLikeProjection(const float* M) {
    auto Zero = [](float V) { return V > -1e-6f && V < 1e-6f; };
    return M[0] > 0.05f && M[0] < 20.0f && M[5] > 0.05f && M[5] < 20.0f && M[11] > 0.9999f && M[11] < 1.0001f && Zero(M[15]) &&
           Zero(M[1]) && Zero(M[3]) && Zero(M[4]) && Zero(M[7]);
}

// Finds the jittered projection matrix followed by its unjittered twin (FViewMatrices::ProjectionMatrix, ProjectionNoAAMatrix):
// the same matrix except row 2's x/y, which carry the sub-pixel jitter in clip space.
int FindProjectionPair(const uint8_t* View, size_t Size) {
    for (size_t At = 0; At + 128 <= Size; At += 16) {
        const auto* P = reinterpret_cast<const float*>(View + At);
        const auto* N = P + 16;
        if (!LooksLikeProjection(P) || !LooksLikeProjection(N)) continue;
        const float D0 = P[0] - N[0], D5 = P[5] - N[5];
        if (D0 > -1e-5f && D0 < 1e-5f && D5 > -1e-5f && D5 < 1e-5f) return static_cast<int>(At);
    }
    return -1;
}

bool KeyDown(int Key) {
    return (GetAsyncKeyState(Key) & 0x8000) != 0;
}

// A key (or key combination) press, the down edge, while the game window is in front. AddPasses runs on the render thread only.
bool KeyPressed(bool Down, bool& Was) {
    const bool Edge = Down && !Was;
    Was = Down;
    if (!Edge) return false;
    DWORD Pid = 0;
    GetWindowThreadProcessId(GetForegroundWindow(), &Pid);
    return Pid == GetCurrentProcessId();
}

// The upscaler's name for the log (PluginChoice).
const wchar_t* ModelName() {
    return Choice().Name;
}

// The upscaler's state for the log: what makes the frame, and the share of the output resolution
// the game draws (the last view seen).
std::wstring UpscalerLabel() {
    std::wstring Text;
    if (!g_PluginWanted.load() || !g_PluginOn.load()) Text = L"TAA";
    else if (g_PluginFrames.load() == 0 && g_PluginFailures.load() != 0) Text = std::wstring(ModelName()) + L" not running (TAA in use)";
    else Text = ModelName();
    const int32_t ViewW = g_ViewWidth.load(), OutW = g_OutWidth.load();
    if (ViewW > 0 && OutW > 0) Text += L" at " + std::to_wstring((ViewW * 100 + OutW / 2) / OutW) + L" %";
    return Text;
}

// This frame's projection jitter in clip space, from the view's jittered/unjittered projection pair (found once by a scan).
bool ReadJitter(void* View, float& ClipX, float& ClipY) {
    int Offset = g_ProjectionOffset.load();
    if (Offset < 0) {
        alignas(16) static uint8_t ViewCopy[kViewScanBytes];  // render thread only
        if (!CopyGuarded(ViewCopy, View, kViewScanBytes)) return false;
        Offset = FindProjectionPair(ViewCopy, kViewScanBytes);
        if (Offset < 0) return false;
        g_ProjectionOffset.store(Offset);
    }
    float Pair[32];
    if (!CopyGuarded(Pair, static_cast<uint8_t*>(View) + Offset, sizeof(Pair))) return false;
    ClipX = Pair[8] - Pair[16 + 8];
    ClipY = Pair[9] - Pair[16 + 9];
    return true;
}

// 4x4 row-major matrices in UE's row-vector convention (v' = v * M), in double for the camera-motion product.
void Multiply4(const double* A, const double* B, double* Out) {
    for (int r = 0; r < 4; ++r) {
        for (int c = 0; c < 4; ++c) {
            double Sum = 0.0;
            for (int k = 0; k < 4; ++k) Sum += A[r * 4 + k] * B[k * 4 + c];
            Out[r * 4 + c] = Sum;
        }
    }
}

bool Invert4(const double* M, double* Out) {
    double A[4][8];
    for (int r = 0; r < 4; ++r) {
        for (int c = 0; c < 4; ++c) {
            A[r][c] = M[r * 4 + c];
            A[r][c + 4] = r == c ? 1.0 : 0.0;
        }
    }
    for (int c = 0; c < 4; ++c) {
        int Pivot = c;
        for (int r = c + 1; r < 4; ++r) {
            if (std::fabs(A[r][c]) > std::fabs(A[Pivot][c])) Pivot = r;
        }
        if (std::fabs(A[Pivot][c]) < 1e-30) return false;
        if (Pivot != c) {
            for (int k = 0; k < 8; ++k) std::swap(A[c][k], A[Pivot][k]);
        }
        const double Inv = 1.0 / A[c][c];
        for (int k = 0; k < 8; ++k) A[c][k] *= Inv;
        for (int r = 0; r < 4; ++r) {
            if (r == c) continue;
            const double Factor = A[r][c];
            for (int k = 0; k < 8; ++k) A[r][k] -= Factor * A[c][k];
        }
    }
    for (int r = 0; r < 4; ++r) {
        for (int c = 0; c < 4; ++c) Out[r * 4 + c] = A[r][c + 4];
    }
    return true;
}

// Largest difference between A*B and Expected, relative to the size of Expected.
double ProductError(const float* A, const float* B, const float* Expected) {
    double Ad[16], Bd[16], P[16];
    for (int i = 0; i < 16; ++i) {
        Ad[i] = A[i];
        Bd[i] = B[i];
    }
    Multiply4(Ad, Bd, P);
    double Error = 0.0, Scale = 1.0;
    for (int i = 0; i < 16; ++i) {
        Error = (std::max)(Error, std::fabs(P[i] - Expected[i]));
        Scale = (std::max)(Scale, std::fabs(static_cast<double>(Expected[i])));
    }
    return Error / Scale;
}

// This frame's current-clip -> previous-clip matrix (unjittered: View * ProjectionNoAA of this frame, inverted, times last
// frame's), the reprojection the engine's temporal AA makes from View.ClipToPrevClip. Identity on the first frame.
void UpdateCameraMotion(void* View) {
    const int Offset = g_ProjectionOffset.load();
    if (Offset < 0) return;
    float M[kViewMatricesFloats];
    if (!CopyGuarded(M, static_cast<uint8_t*>(View) + Offset, sizeof(M))) return;
    const float* Projection = M;
    const float* ProjectionNoAA = M + 16;
    const float* ViewMatrix = M + 48;
    const float* InvViewMatrix = M + 64;
    const float* ViewProjection = M + 80;

    if (g_ViewMatricesOk.load() < 0) {
        static const float Identity[16] = {1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1};
        const double InverseError = ProductError(ViewMatrix, InvViewMatrix, Identity);
        const double ProductErr = ProductError(ViewMatrix, Projection, ViewProjection);
        const bool Ok = InverseError < 1e-3 && ProductErr < 1e-3;
        g_ViewMatricesOk.store(Ok ? 1 : 0);
        char Line[200];
        std::snprintf(Line, sizeof(Line),
                      "[UpscalerProbe] view matrices at +0x%X: View*InvView err %.2e, View*Proj vs ViewProj err %.2e -> camera motion %s",
                      Offset + 48 * 4, InverseError, ProductErr, Ok ? "ON" : "OFF (layout differs)");
        MpLog(Line);
    }
    if (g_ViewMatricesOk.load() != 1) return;

    // [2026-10-29] FSR's camera inputs, from the unjittered projection (UE's reversed-Z infinite perspective: M[3][2] = near plane,
    // M[1][1] = 1 / tan(fovY / 2)).
    if (ProjectionNoAA[5] > 1e-4f) g_CameraFovY.store(2.0f * std::atan(1.0f / ProjectionNoAA[5]));
    if (ProjectionNoAA[14] > 0.0f) g_CameraNear.store(ProjectionNoAA[14]);
    static bool s_CameraLogged = false;  // render thread only
    if (!s_CameraLogged) {
        s_CameraLogged = true;
        char Line[160];
        std::snprintf(Line, sizeof(Line), "[UpscalerProbe] camera for FSR: near plane %.2f units, vertical field of view %.1f degrees (M[2][2]=%.4f)",
                      g_CameraNear.load(), g_CameraFovY.load() * 57.29578f, ProjectionNoAA[10]);
        MpLog(Line);
    }

    double V[16], P[16], ViewProj[16];
    for (int i = 0; i < 16; ++i) {
        V[i] = ViewMatrix[i];
        P[i] = ProjectionNoAA[i];
    }
    Multiply4(V, P, ViewProj);
    float ClipToPrev[16] = {1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1};
    double Inverse[16];
    if (g_HavePrevViewProj && Invert4(ViewProj, Inverse)) {
        double C[16];
        Multiply4(Inverse, g_PrevViewProj, C);
        for (int i = 0; i < 16; ++i) ClipToPrev[i] = static_cast<float>(C[i]);
    }
    std::memcpy(g_PrevViewProj, ViewProj, sizeof(ViewProj));
    g_HavePrevViewProj = true;

    float Shift = 0.0f;  // for the logs only: not a measure of distance (the depth terms scale with 1 / near plane)
    for (int i = 0; i < 16; ++i) Shift = (std::max)(Shift, std::fabs(ClipToPrev[i] - ((i % 5) == 0 ? 1.0f : 0.0f)));
    g_CameraShift.store(Shift);

    // A camera cut (a teleport, a cinematic cut): the camera moved more than kCutDistance or turned more than ~45 degrees in one
    // frame. The history then no longer matches and the plugin starts over. Position = InvView's translation row; forward = the
    // world direction of the view's Z axis (ViewMatrix column 2).
    constexpr double kCutDistance = 1000.0;  // engine units (cm)
    constexpr double kCutCosine = 0.7071;
    const double Position[3] = {InvViewMatrix[12], InvViewMatrix[13], InvViewMatrix[14]};
    double Forward[3] = {ViewMatrix[2], ViewMatrix[6], ViewMatrix[10]};
    const double Length = std::sqrt(Forward[0] * Forward[0] + Forward[1] * Forward[1] + Forward[2] * Forward[2]);
    if (Length > 1e-6) {
        for (double& Component : Forward) Component /= Length;
    }
    static double s_PrevPosition[3] = {}, s_PrevForward[3] = {};  // render thread only
    static bool s_HavePrev = false;
    if (s_HavePrev) {
        const double Dx = Position[0] - s_PrevPosition[0], Dy = Position[1] - s_PrevPosition[1], Dz = Position[2] - s_PrevPosition[2];
        const double Moved = std::sqrt(Dx * Dx + Dy * Dy + Dz * Dz);
        const double Cosine = Forward[0] * s_PrevForward[0] + Forward[1] * s_PrevForward[1] + Forward[2] * s_PrevForward[2];
        if (Moved > kCutDistance || Cosine < kCutCosine) {
            g_PluginResetNext.store(true);
            const uint64_t Cuts = g_CameraCuts.fetch_add(1) + 1;
            if (Cuts <= 20 || Cuts % 100 == 0) {
                char Line[160];
                std::snprintf(Line, sizeof(Line), "[UpscalerProbe] camera cut #%llu: moved %.0f units, turned %.1f degrees",
                              static_cast<unsigned long long>(Cuts), Moved,
                              std::acos((std::max)(-1.0, (std::min)(1.0, Cosine))) * 57.29578);
                MpLog(Line);
            }
        }
    }
    std::memcpy(s_PrevPosition, Position, sizeof(Position));
    std::memcpy(s_PrevForward, Forward, sizeof(Forward));
    s_HavePrev = true;

    AcquireSRWLockExclusive(&g_MotionLock);
    std::memcpy(g_ClipToPrevClip, ClipToPrev, sizeof(ClipToPrev));
    ReleaseSRWLockExclusive(&g_MotionLock);
}

void OnFirstFrame(void* Self) {
    const uintptr_t Instance = Globals::BaseAddress + kDefaultUpscalerRva;
    uintptr_t Vtable = 0;
    CopyGuarded(&Vtable, reinterpret_cast<void*>(Instance), sizeof(Vtable));
    MpLog(std::string("[UpscalerProbe] first AddPasses: upscaler=") + MpPtr(Self) +
          (reinterpret_cast<uintptr_t>(Self) == Instance ? " (the default object)" : " (NOT the default object)") +
          " default vtable " + (Vtable == Globals::BaseAddress + kDefaultUpscalerVtableRva ? "as expected" : "DIFFERS"));
    if (!g_D3DHooked.load()) HookD3DLate();
}

void AddPassesHook(void* Self, void* GraphBuilder, void* View, void* Inputs, void** OutSceneColor, int32_t* OutRect,
                   void** OutHalfRes, int32_t* OutHalfResRect) {
    const uint64_t Frame = g_Frames.fetch_add(1) + 1;
    const uint32_t TaaLastFrame = g_TaaThisFrame.exchange(0);
    {
        static LARGE_INTEGER s_Frequency{}, s_Last{};  // render thread only
        LARGE_INTEGER Now;
        QueryPerformanceCounter(&Now);
        if (s_Frequency.QuadPart == 0) QueryPerformanceFrequency(&s_Frequency);
        if (s_Last.QuadPart != 0) g_FrameTimeMs.store(static_cast<float>((Now.QuadPart - s_Last.QuadPart) * 1000.0 / s_Frequency.QuadPart));
        s_Last = Now;
    }
    if (g_Dumping.exchange(false)) {
        const int Count = g_DumpCount.load();
        MpLog("[UpscalerProbe] dump end: " + std::to_string(Count) + " compute dispatches" +
              (Count > kMaxDumpDispatches ? " (first " + std::to_string(kMaxDumpDispatches) + " logged)" : std::string()));
    }
    if (Frame == 1) OnFirstFrame(Self);

    static bool F8Was = false, ToggleWas = false;
    bool Dump = KeyPressed(KeyDown(VK_F8), F8Was);
    for (uint64_t At : kAutoDumpFrames) Dump |= Frame == At;
    // The switch: Ctrl+Shift+D, or F7 (many keyboards send a media key on F7 unless Fn is held). A system sound confirms it.
    const bool ToggleDown = KeyDown(VK_F7) || (KeyDown(VK_CONTROL) && KeyDown(VK_SHIFT) && KeyDown('D'));
    if (g_PluginWanted.load() && KeyPressed(ToggleDown, ToggleWas)) {
        const bool On = !g_PluginOn.load();
        g_PluginOn.store(On);
        g_PluginResetNext.store(true);
        MessageBeep(On ? MB_ICONASTERISK : MB_ICONEXCLAMATION);
        MpLog(std::string("[UpscalerProbe] switch: ") + (On ? "FSR ON" : "engine TAA (FSR off)"));
    }
    const bool Periodic = Frame <= 3 || Frame % kPeriodicFrames == 0;

    std::string InputLabels;
    if (Periodic || Dump) {
        for (size_t Offset : kPassInputTextureOffsets) {
            void* Texture = nullptr;
            CopyGuarded(&Texture, static_cast<uint8_t*>(Inputs) + Offset, sizeof(Texture));
            InputLabels += " +" + std::to_string(Offset) + "=" + TextureLabel(Texture);
        }
    }

    g_OrigAddPasses(Self, GraphBuilder, View, Inputs, OutSceneColor, OutRect, OutHalfRes, OutHalfResRect);

    int32_t ViewRect[4] = {}, Out[4] = {};
    CopyGuarded(ViewRect, static_cast<uint8_t*>(View) + kViewRectOffset, sizeof(ViewRect));
    if (OutRect) CopyGuarded(Out, OutRect, sizeof(Out));
    const int32_t OutW = Out[2] - Out[0], OutH = Out[3] - Out[1];
    const int32_t ViewW = ViewRect[2] - ViewRect[0], ViewH = ViewRect[3] - ViewRect[1];
    float ClipX = 0.0f, ClipY = 0.0f;
    const bool HaveJitter = ReadJitter(View, ClipX, ClipY);
    UpdateCameraMotion(View);
    // UE's TemporalJitterPixels: the projection is offset by (2x/W, -2y/H) in clip space.
    g_JitterX.store(HaveJitter ? ClipX * ViewW * 0.5f : 0.0f);
    g_JitterY.store(HaveJitter ? -ClipY * ViewH * 0.5f : 0.0f);
    if (OutW > 0 && OutH > 0 && OutW <= 16384 && OutH <= 16384) {
        g_ViewWidth.store(ViewW);
        g_ViewHeight.store(ViewH);
        g_OutWidth.store(OutW);
        g_OutHeight.store(OutH);
        g_ExpectGroupsX.store(static_cast<uint32_t>(OutW + 7) / 8);
        g_ExpectGroupsY.store(static_cast<uint32_t>(OutH + 7) / 8);
        g_ShapeArmed.store(true);
    }
    // The log: which upscaler draws and at what share of the output, on the first frames and then every kPeriodicFrames.
    if (Periodic && g_PluginWanted.load()) {
        const std::wstring Label = UpscalerLabel();
        MpLog("[UpscalerProbe] drawing: " + std::string(Label.begin(), Label.end()) + " (Ctrl+Shift+D or F7 switches FSR and TAA)");
    }

    if (Periodic || Dump) {
        int32_t Method = -1;
        CopyGuarded(&Method, static_cast<uint8_t*>(View) + kScreenPercentageMethodOffset, sizeof(Method));
        void* OutTexture = nullptr;
        if (OutSceneColor) CopyGuarded(&OutTexture, OutSceneColor, sizeof(OutTexture));

        char Jitter[160] = "projection not found";
        if (HaveJitter) {
            std::snprintf(Jitter, sizeof(Jitter), "projection@+0x%X jitter clip=(%.6f,%.6f) px=(%.3f,%.3f)",
                          g_ProjectionOffset.load(), ClipX, ClipY, g_JitterX.load(), g_JitterY.load());
        }
        char Plugin[128] = "";
        if (g_PluginWanted.load()) {
            std::snprintf(Plugin, sizeof(Plugin), " plugin=%s frames=%llu failures=%llu resets=%llu cuts=%llu cameraShift=%.4f",
                          g_PluginOn.load() ? "on" : "off", static_cast<unsigned long long>(g_PluginFrames.load()),
                          static_cast<unsigned long long>(g_PluginFailures.load()),
                          static_cast<unsigned long long>(g_PluginResets.load()),
                          static_cast<unsigned long long>(g_CameraCuts.load()), g_CameraShift.load());
        }

        char Head[320];
        std::snprintf(Head, sizeof(Head),
                      "[UpscalerProbe] frame %llu: method=%d view=%d,%d-%d,%d (%dx%d) out=%d,%d-%d,%d (%dx%d) taaDispatchesLastFrame=%u%s",
                      static_cast<unsigned long long>(Frame), Method, ViewRect[0], ViewRect[1], ViewRect[2], ViewRect[3], ViewW,
                      ViewH, Out[0], Out[1], Out[2], Out[3], OutW, OutH, TaaLastFrame, Plugin);
        MpLog(std::string(Head) + " |" + InputLabels + " output=" + TextureLabel(OutTexture) + " | " + Jitter);
    }

    if (Dump) {
        g_DumpCount.store(0);
        g_Dumping.store(true);
        g_DumpMotionStats.store(true);
        MpLog("[UpscalerProbe] dump begin (frame " + std::to_string(Frame) + "): every compute dispatch until the next frame");
    }
}

}  // namespace

void Install() {
    if (Globals::AmServer) return;  // a hosted realm server renders nothing
    const bool FsrWanted = MpExeRelativeFlagPresent(L"UPSCALER_FSR.flag");
    if (!FsrWanted && !MpExeRelativeFlagPresent(L"UPSCALER_PROBE.flag")) return;

    auto* Target = reinterpret_cast<unsigned char*>(Globals::BaseAddress + kAddPassesRva);
    if (IsReadablePointer(Target, sizeof(kAddPassesPrologue)) &&
        std::memcmp(Target, kAddPassesPrologue, sizeof(kAddPassesPrologue)) == 0) {
        MH_STATUS Status = MH_CreateHook(Target, reinterpret_cast<void*>(&AddPassesHook),
                                         reinterpret_cast<void**>(&g_OrigAddPasses));
        if (Status == MH_OK) Status = MH_EnableHook(Target);
        MpLog(std::string("[UpscalerProbe] AddPasses hook ") + MH_StatusToString(Status));
    } else {
        MpLog("[UpscalerProbe] AddPasses bytes differ from this game build; the view part stays off");
    }

    void* CreateTarget = nullptr;
    MH_STATUS Status = MH_CreateHookApiEx(L"d3d11", "D3D11CreateDevice", reinterpret_cast<void*>(&CreateDeviceHook),
                                          reinterpret_cast<void**>(&g_OrigCreateDevice), &CreateTarget);
    if (Status == MH_OK) Status = MH_EnableHook(CreateTarget);
    g_PluginWanted.store(FsrWanted);
    if (MpExeRelativeFlagPresent(L"UPSCALER_JITTER_FLIP.flag")) g_JitterSign = -1.0f;
    if (g_PluginWanted.load()) {
        void* DestroyTarget = nullptr;
        MH_STATUS DestroyStatus = MH_CreateHookApiEx(L"user32", "DestroyWindow", reinterpret_cast<void*>(&DestroyWindowHook),
                                                     reinterpret_cast<void**>(&g_OrigDestroyWindow), &DestroyTarget);
        if (DestroyStatus == MH_OK) DestroyStatus = MH_EnableHook(DestroyTarget);
        MpLog(std::string("[UpscalerProbe] DestroyWindow hook ") + MH_StatusToString(DestroyStatus) +
              " (FSR shuts down before the renderer when the game window closes)");
    }
    MpLog(std::string("[UpscalerProbe] D3D11CreateDevice hook ") + MH_StatusToString(Status) +
          (g_PluginWanted.load() ? " (UPSCALER_FSR.flag: FSR replaces TAA, Ctrl+Shift+D or F7 switches)"
                                 : " (observe only; UPSCALER_PROBE.flag is on)") +
          (g_JitterSign < 0 ? " jitter flipped" : ""));
}

}  // namespace UpscalerProbe
