/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

// The Direct3D 11 backend for AMD's FSR 2.2 (see FsrDx11Backend.h). FSR's core creates its working textures and the pipelines of
// its passes through these callbacks, queues clear / copy / compute jobs while it dispatches a frame, then asks to execute them.
//
// - Resources: FSR's own textures are created here (an SRV of the whole chain, one UAV per mip). The game's textures are registered
//   each frame; their views are kept in a small cache (keyed by the texture) instead of being made again every frame.
// - Pipelines: one compute shader per pass from generated/fsr2_dx11_shaders.h. FSR's core binds by name, so each shader is reflected
//   (D3DReflect from the system's d3dcompiler_47.dll, loaded when FSR is first used) for the names and slots of its textures,
//   UAVs and constant buffers. Constant buffers become dynamic buffers written before each dispatch; the two samplers every pass
//   declares (point clamp s0, linear clamp s1) are bound with each job.
// - After each dispatch the pass's SRV and UAV slots are cleared, so the next pass can bind the same textures the other way round.

#include "FsrDx11Backend.h"

#include <windows.h>
#include <d3d11.h>
#include <d3d11shader.h>
#include <d3dcompiler.h>

#include <cstring>
#include <cwchar>
#include <new>

#include "generated/fsr2_dx11_shaders.h"

namespace {

constexpr uint32_t kMaxResources = 64;
constexpr uint32_t kMaxJobs = 32;
constexpr uint32_t kMaxMips = 16;
constexpr uint32_t kViewCacheSize = 12;

using D3DReflectFn = HRESULT(WINAPI*)(LPCVOID, SIZE_T, REFIID, void**);

struct Resource {
    ID3D11Resource* Object = nullptr;  // a reference is held for FSR's own textures only
    ID3D11ShaderResourceView* Srv = nullptr;
    ID3D11UnorderedAccessView* Uav[kMaxMips] = {};
    uint32_t UavCount = 0;
    bool Owned = false;
    FfxResourceDescription Description = {};
};

struct Pipeline {
    ID3D11ComputeShader* Shader = nullptr;
    ID3D11Buffer* Constants[FFX_MAX_NUM_CONST_BUFFERS] = {};  // by binding index
    uint32_t ConstantBytes[FFX_MAX_NUM_CONST_BUFFERS] = {};
};

// Views of a game texture, kept while it stays in use (a view holds a reference to its texture).
struct CachedViews {
    ID3D11Resource* Object = nullptr;
    ID3D11ShaderResourceView* Srv = nullptr;
    ID3D11UnorderedAccessView* Uav = nullptr;
    bool Depth = false;
    uint64_t LastUse = 0;
};

struct Backend {
    ID3D11Device* Device = nullptr;
    Resource Resources[kMaxResources];
    uint32_t NextStatic = 1;  // 0 is FFX_FSR2_RESOURCE_IDENTIFIER_NULL (an empty resource)
    uint32_t NextDynamic = kMaxResources - 1;
    FfxGpuJobDescription Jobs[kMaxJobs] = {};
    uint32_t JobCount = 0;
    ID3D11SamplerState* Samplers[2] = {};
    HMODULE Compiler = nullptr;
    D3DReflectFn Reflect = nullptr;
    CachedViews Cache[kViewCacheSize];
    uint64_t UseClock = 0;
};

Backend* Get(FfxFsr2Interface* Interface) {
    return static_cast<Backend*>(Interface->scratchBuffer);
}

template <typename T>
void SafeRelease(T*& Object) {
    if (Object) {
        Object->Release();
        Object = nullptr;
    }
}

DXGI_FORMAT ToDxgi(FfxSurfaceFormat Format) {
    switch (Format) {
        case FFX_SURFACE_FORMAT_R32G32B32A32_TYPELESS: return DXGI_FORMAT_R32G32B32A32_TYPELESS;
        case FFX_SURFACE_FORMAT_R32G32B32A32_FLOAT: return DXGI_FORMAT_R32G32B32A32_FLOAT;
        case FFX_SURFACE_FORMAT_R16G16B16A16_FLOAT: return DXGI_FORMAT_R16G16B16A16_FLOAT;
        case FFX_SURFACE_FORMAT_R16G16B16A16_UNORM: return DXGI_FORMAT_R16G16B16A16_UNORM;
        case FFX_SURFACE_FORMAT_R32G32_FLOAT: return DXGI_FORMAT_R32G32_FLOAT;
        case FFX_SURFACE_FORMAT_R32_UINT: return DXGI_FORMAT_R32_UINT;
        case FFX_SURFACE_FORMAT_R8G8B8A8_TYPELESS: return DXGI_FORMAT_R8G8B8A8_TYPELESS;
        case FFX_SURFACE_FORMAT_R8G8B8A8_UNORM: return DXGI_FORMAT_R8G8B8A8_UNORM;
        case FFX_SURFACE_FORMAT_R11G11B10_FLOAT: return DXGI_FORMAT_R11G11B10_FLOAT;
        case FFX_SURFACE_FORMAT_R16G16_FLOAT: return DXGI_FORMAT_R16G16_FLOAT;
        case FFX_SURFACE_FORMAT_R16G16_UINT: return DXGI_FORMAT_R16G16_UINT;
        case FFX_SURFACE_FORMAT_R16_FLOAT: return DXGI_FORMAT_R16_FLOAT;
        case FFX_SURFACE_FORMAT_R16_UINT: return DXGI_FORMAT_R16_UINT;
        case FFX_SURFACE_FORMAT_R16_UNORM: return DXGI_FORMAT_R16_UNORM;
        case FFX_SURFACE_FORMAT_R16_SNORM: return DXGI_FORMAT_R16_SNORM;
        case FFX_SURFACE_FORMAT_R8_UNORM: return DXGI_FORMAT_R8_UNORM;
        case FFX_SURFACE_FORMAT_R8_UINT: return DXGI_FORMAT_R8_UINT;
        case FFX_SURFACE_FORMAT_R8G8_UNORM: return DXGI_FORMAT_R8G8_UNORM;
        case FFX_SURFACE_FORMAT_R32_FLOAT: return DXGI_FORMAT_R32_FLOAT;
        default: return DXGI_FORMAT_UNKNOWN;
    }
}

FfxSurfaceFormat FromDxgi(DXGI_FORMAT Format) {
    switch (Format) {
        case DXGI_FORMAT_R32G32B32A32_TYPELESS: return FFX_SURFACE_FORMAT_R32G32B32A32_TYPELESS;
        case DXGI_FORMAT_R32G32B32A32_FLOAT: return FFX_SURFACE_FORMAT_R32G32B32A32_FLOAT;
        case DXGI_FORMAT_R16G16B16A16_TYPELESS:
        case DXGI_FORMAT_R16G16B16A16_FLOAT: return FFX_SURFACE_FORMAT_R16G16B16A16_FLOAT;
        case DXGI_FORMAT_R16G16B16A16_UNORM: return FFX_SURFACE_FORMAT_R16G16B16A16_UNORM;
        case DXGI_FORMAT_R32G32_FLOAT: return FFX_SURFACE_FORMAT_R32G32_FLOAT;
        case DXGI_FORMAT_R32_UINT: return FFX_SURFACE_FORMAT_R32_UINT;
        case DXGI_FORMAT_R8G8B8A8_TYPELESS: return FFX_SURFACE_FORMAT_R8G8B8A8_TYPELESS;
        case DXGI_FORMAT_R8G8B8A8_UNORM: return FFX_SURFACE_FORMAT_R8G8B8A8_UNORM;
        case DXGI_FORMAT_R11G11B10_FLOAT: return FFX_SURFACE_FORMAT_R11G11B10_FLOAT;
        case DXGI_FORMAT_R16G16_TYPELESS:
        case DXGI_FORMAT_R16G16_FLOAT: return FFX_SURFACE_FORMAT_R16G16_FLOAT;
        case DXGI_FORMAT_R16G16_UINT: return FFX_SURFACE_FORMAT_R16G16_UINT;
        case DXGI_FORMAT_R16_FLOAT: return FFX_SURFACE_FORMAT_R16_FLOAT;
        case DXGI_FORMAT_R16_UINT: return FFX_SURFACE_FORMAT_R16_UINT;
        case DXGI_FORMAT_R16_UNORM: return FFX_SURFACE_FORMAT_R16_UNORM;
        case DXGI_FORMAT_R16_SNORM: return FFX_SURFACE_FORMAT_R16_SNORM;
        case DXGI_FORMAT_R8_UNORM: return FFX_SURFACE_FORMAT_R8_UNORM;
        case DXGI_FORMAT_R8_UINT: return FFX_SURFACE_FORMAT_R8_UINT;
        case DXGI_FORMAT_R8G8_UNORM: return FFX_SURFACE_FORMAT_R8G8_UNORM;
        case DXGI_FORMAT_R32_TYPELESS:
        case DXGI_FORMAT_R32_FLOAT:
        case DXGI_FORMAT_D32_FLOAT:
        case DXGI_FORMAT_R24G8_TYPELESS:
        case DXGI_FORMAT_D24_UNORM_S8_UINT:
        case DXGI_FORMAT_R32G8X24_TYPELESS:
        case DXGI_FORMAT_D32_FLOAT_S8X24_UINT: return FFX_SURFACE_FORMAT_R32_FLOAT;
        default: return FFX_SURFACE_FORMAT_UNKNOWN;
    }
}

// The format a view of a game texture reads it as: a typed one for typeless textures, the depth part of a depth-stencil texture.
DXGI_FORMAT ViewFormat(DXGI_FORMAT Format, bool Depth) {
    switch (Format) {
        case DXGI_FORMAT_R24G8_TYPELESS:
        case DXGI_FORMAT_D24_UNORM_S8_UINT: return DXGI_FORMAT_R24_UNORM_X8_TYPELESS;
        case DXGI_FORMAT_R32G8X24_TYPELESS:
        case DXGI_FORMAT_D32_FLOAT_S8X24_UINT: return DXGI_FORMAT_R32_FLOAT_X8X24_TYPELESS;
        case DXGI_FORMAT_R32_TYPELESS:
        case DXGI_FORMAT_D32_FLOAT: return DXGI_FORMAT_R32_FLOAT;
        case DXGI_FORMAT_R16_TYPELESS:
        case DXGI_FORMAT_D16_UNORM: return DXGI_FORMAT_R16_UNORM;
        case DXGI_FORMAT_R16G16B16A16_TYPELESS: return DXGI_FORMAT_R16G16B16A16_FLOAT;
        case DXGI_FORMAT_R32G32B32A32_TYPELESS: return DXGI_FORMAT_R32G32B32A32_FLOAT;
        case DXGI_FORMAT_R16G16_TYPELESS: return DXGI_FORMAT_R16G16_FLOAT;
        case DXGI_FORMAT_R10G10B10A2_TYPELESS: return DXGI_FORMAT_R10G10B10A2_UNORM;
        case DXGI_FORMAT_R8G8B8A8_TYPELESS: return DXGI_FORMAT_R8G8B8A8_UNORM;
        case DXGI_FORMAT_B8G8R8A8_TYPELESS: return DXGI_FORMAT_B8G8R8A8_UNORM;
        default: return Depth && Format == DXGI_FORMAT_UNKNOWN ? DXGI_FORMAT_R32_FLOAT : Format;
    }
}

uint32_t BytesPerPixel(DXGI_FORMAT Format) {
    switch (Format) {
        case DXGI_FORMAT_R32G32B32A32_FLOAT: return 16;
        case DXGI_FORMAT_R16G16B16A16_FLOAT:
        case DXGI_FORMAT_R16G16B16A16_UNORM:
        case DXGI_FORMAT_R32G32_FLOAT: return 8;
        case DXGI_FORMAT_R32_UINT:
        case DXGI_FORMAT_R32_FLOAT:
        case DXGI_FORMAT_R8G8B8A8_UNORM:
        case DXGI_FORMAT_R11G11B10_FLOAT:
        case DXGI_FORMAT_R16G16_FLOAT:
        case DXGI_FORMAT_R16G16_UINT: return 4;
        case DXGI_FORMAT_R16_FLOAT:
        case DXGI_FORMAT_R16_UINT:
        case DXGI_FORMAT_R16_UNORM:
        case DXGI_FORMAT_R16_SNORM:
        case DXGI_FORMAT_R8G8_UNORM: return 2;
        case DXGI_FORMAT_R8_UNORM:
        case DXGI_FORMAT_R8_UINT: return 1;
        default: return 4;
    }
}

uint32_t FullMipCount(uint32_t Width, uint32_t Height) {
    uint32_t Count = 1;
    for (uint32_t Size = Width > Height ? Width : Height; Size > 1; Size >>= 1) ++Count;
    return Count;
}

// ---- device ----

FfxErrorCode GetDeviceCapabilitiesDx11(FfxFsr2Interface*, FfxDeviceCapabilities* Capabilities, FfxDevice) {
    // Shader Model 5 passes: no wave operations, no 16-bit maths.
    Capabilities->minimumSupportedShaderModel = FFX_SHADER_MODEL_5_1;
    Capabilities->waveLaneCountMin = 32;
    Capabilities->waveLaneCountMax = 32;
    Capabilities->fp16Supported = false;
    Capabilities->raytracingSupported = false;
    return FFX_OK;
}

FfxErrorCode CreateBackendContextDx11(FfxFsr2Interface* Interface, FfxDevice Device) {
    Backend* B = Get(Interface);
    auto* D3D = static_cast<ID3D11Device*>(Device);
    if (B->Device == nullptr) {
        D3D->AddRef();
        B->Device = D3D;
    }
    D3D11_SAMPLER_DESC Desc{};
    Desc.AddressU = Desc.AddressV = Desc.AddressW = D3D11_TEXTURE_ADDRESS_CLAMP;
    Desc.ComparisonFunc = D3D11_COMPARISON_NEVER;
    Desc.MaxLOD = D3D11_FLOAT32_MAX;
    Desc.Filter = D3D11_FILTER_MIN_MAG_MIP_POINT;
    if (FAILED(B->Device->CreateSamplerState(&Desc, &B->Samplers[0]))) return FFX_ERROR_BACKEND_API_ERROR;
    Desc.Filter = D3D11_FILTER_MIN_MAG_MIP_LINEAR;
    if (FAILED(B->Device->CreateSamplerState(&Desc, &B->Samplers[1]))) return FFX_ERROR_BACKEND_API_ERROR;
    return FFX_OK;
}

void ReleaseResource(Resource& R) {
    SafeRelease(R.Srv);
    for (auto& Uav : R.Uav) SafeRelease(Uav);
    if (R.Owned) SafeRelease(R.Object);
    R = Resource{};
}

FfxErrorCode DestroyBackendContextDx11(FfxFsr2Interface* Interface) {
    Backend* B = Get(Interface);
    for (auto& R : B->Resources) ReleaseResource(R);
    for (auto& Entry : B->Cache) {
        SafeRelease(Entry.Srv);
        SafeRelease(Entry.Uav);
        Entry = CachedViews{};
    }
    for (auto& Sampler : B->Samplers) SafeRelease(Sampler);
    B->NextStatic = 1;
    B->NextDynamic = kMaxResources - 1;
    B->JobCount = 0;
    SafeRelease(B->Device);
    return FFX_OK;
}

// ---- resources ----

FfxErrorCode CreateResourceDx11(FfxFsr2Interface* Interface, const FfxCreateResourceDescription* Create, FfxResourceInternal* Out) {
    Backend* B = Get(Interface);
    if (B->NextStatic >= B->NextDynamic) return FFX_ERROR_OUT_OF_MEMORY;
    const FfxResourceDescription& In = Create->resourceDescription;
    if (In.type != FFX_RESOURCE_TYPE_TEXTURE2D) return FFX_ERROR_INVALID_ENUM;  // FSR 2 makes 2D textures only (no 1D flag set)

    const DXGI_FORMAT Format = ToDxgi(In.format);
    const uint32_t Mips = In.mipCount == 0 ? FullMipCount(In.width, In.height) : In.mipCount;
    const bool Uav = (Create->usage & FFX_RESOURCE_USAGE_UAV) != 0;
    D3D11_TEXTURE2D_DESC Desc{};
    Desc.Width = In.width;
    Desc.Height = In.height;
    Desc.MipLevels = Mips;
    Desc.ArraySize = 1;
    Desc.Format = Format;
    Desc.SampleDesc.Count = 1;
    Desc.Usage = D3D11_USAGE_DEFAULT;
    Desc.BindFlags = D3D11_BIND_SHADER_RESOURCE | (Uav ? D3D11_BIND_UNORDERED_ACCESS : 0);

    D3D11_SUBRESOURCE_DATA Initial{};
    const bool HasData = Create->initData != nullptr && Create->initDataSize != 0 && Mips == 1;
    if (HasData) {
        Initial.pSysMem = Create->initData;
        Initial.SysMemPitch = In.width * BytesPerPixel(Format);
    }
    ID3D11Texture2D* Texture = nullptr;
    if (FAILED(B->Device->CreateTexture2D(&Desc, HasData ? &Initial : nullptr, &Texture))) return FFX_ERROR_BACKEND_API_ERROR;

    const uint32_t Index = B->NextStatic++;
    Resource& R = B->Resources[Index];
    R.Object = Texture;
    R.Owned = true;
    R.Description = In;
    R.Description.mipCount = Mips;

    D3D11_SHADER_RESOURCE_VIEW_DESC Srv{};
    Srv.Format = Format;
    Srv.ViewDimension = D3D11_SRV_DIMENSION_TEXTURE2D;
    Srv.Texture2D.MipLevels = Mips;
    if (FAILED(B->Device->CreateShaderResourceView(Texture, &Srv, &R.Srv))) return FFX_ERROR_BACKEND_API_ERROR;
    if (Uav) {
        R.UavCount = Mips < kMaxMips ? Mips : kMaxMips;
        for (uint32_t Mip = 0; Mip < R.UavCount; ++Mip) {
            D3D11_UNORDERED_ACCESS_VIEW_DESC View{};
            View.Format = Format;
            View.ViewDimension = D3D11_UAV_DIMENSION_TEXTURE2D;
            View.Texture2D.MipSlice = Mip;
            if (FAILED(B->Device->CreateUnorderedAccessView(Texture, &View, &R.Uav[Mip]))) return FFX_ERROR_BACKEND_API_ERROR;
        }
    }
    Out->internalIndex = static_cast<int32_t>(Index);
    return FFX_OK;
}

CachedViews* ViewsFor(Backend* B, ID3D11Resource* Object, bool Depth) {
    ++B->UseClock;
    CachedViews* Oldest = &B->Cache[0];
    for (auto& Entry : B->Cache) {
        if (Entry.Object == Object && Entry.Depth == Depth) {
            Entry.LastUse = B->UseClock;
            return &Entry;
        }
        if (Entry.LastUse < Oldest->LastUse) Oldest = &Entry;
    }
    SafeRelease(Oldest->Srv);
    SafeRelease(Oldest->Uav);
    *Oldest = CachedViews{};

    ID3D11Texture2D* Texture = nullptr;
    if (FAILED(Object->QueryInterface(__uuidof(ID3D11Texture2D), reinterpret_cast<void**>(&Texture))) || Texture == nullptr) return nullptr;
    D3D11_TEXTURE2D_DESC Desc{};
    Texture->GetDesc(&Desc);
    Texture->Release();
    const DXGI_FORMAT Format = ViewFormat(Desc.Format, Depth);
    if (Desc.BindFlags & D3D11_BIND_SHADER_RESOURCE) {
        D3D11_SHADER_RESOURCE_VIEW_DESC Srv{};
        Srv.Format = Format;
        Srv.ViewDimension = D3D11_SRV_DIMENSION_TEXTURE2D;
        Srv.Texture2D.MipLevels = Desc.MipLevels;
        B->Device->CreateShaderResourceView(Object, &Srv, &Oldest->Srv);
    }
    if (!Depth && (Desc.BindFlags & D3D11_BIND_UNORDERED_ACCESS)) {
        D3D11_UNORDERED_ACCESS_VIEW_DESC Uav{};
        Uav.Format = Format;
        Uav.ViewDimension = D3D11_UAV_DIMENSION_TEXTURE2D;
        B->Device->CreateUnorderedAccessView(Object, &Uav, &Oldest->Uav);
    }
    Oldest->Object = Object;
    Oldest->Depth = Depth;
    Oldest->LastUse = B->UseClock;
    return Oldest;
}

FfxErrorCode RegisterResourceDx11(FfxFsr2Interface* Interface, const FfxResource* In, FfxResourceInternal* Out) {
    Backend* B = Get(Interface);
    auto* Object = static_cast<ID3D11Resource*>(In->resource);
    if (Object == nullptr) {
        Out->internalIndex = FFX_FSR2_RESOURCE_IDENTIFIER_NULL;
        return FFX_OK;
    }
    if (B->NextDynamic <= B->NextStatic) return FFX_ERROR_OUT_OF_MEMORY;
    CachedViews* Views = ViewsFor(B, Object, In->isDepth);
    if (Views == nullptr) return FFX_ERROR_INVALID_ARGUMENT;

    const uint32_t Index = B->NextDynamic--;
    Resource& R = B->Resources[Index];
    R = Resource{};
    R.Object = Object;
    R.Srv = Views->Srv;  // not owned: the cache keeps them
    R.Uav[0] = Views->Uav;
    R.UavCount = Views->Uav ? 1 : 0;
    R.Description = In->description;
    ID3D11Texture2D* Texture = nullptr;
    if (SUCCEEDED(Object->QueryInterface(__uuidof(ID3D11Texture2D), reinterpret_cast<void**>(&Texture))) && Texture) {
        D3D11_TEXTURE2D_DESC Desc{};
        Texture->GetDesc(&Desc);
        Texture->Release();
        R.Description.type = FFX_RESOURCE_TYPE_TEXTURE2D;
        R.Description.format = FromDxgi(Desc.Format);
        R.Description.width = Desc.Width;
        R.Description.height = Desc.Height;
        R.Description.depth = 1;
        R.Description.mipCount = Desc.MipLevels;
    }
    Out->internalIndex = static_cast<int32_t>(Index);
    return FFX_OK;
}

FfxErrorCode UnregisterResourcesDx11(FfxFsr2Interface* Interface) {
    Backend* B = Get(Interface);
    for (uint32_t Index = B->NextDynamic + 1; Index < kMaxResources; ++Index) B->Resources[Index] = Resource{};  // views stay cached
    B->NextDynamic = kMaxResources - 1;
    return FFX_OK;
}

FfxResourceDescription GetResourceDescriptionDx11(FfxFsr2Interface* Interface, FfxResourceInternal In) {
    return Get(Interface)->Resources[In.internalIndex].Description;
}

FfxErrorCode DestroyResourceDx11(FfxFsr2Interface* Interface, FfxResourceInternal In) {
    Backend* B = Get(Interface);
    if (In.internalIndex > 0 && static_cast<uint32_t>(In.internalIndex) < kMaxResources) ReleaseResource(B->Resources[In.internalIndex]);
    return FFX_OK;
}

// ---- pipelines ----

void CopyName(wchar_t (&Out)[64], const char* In) {
    size_t Converted = 0;
    mbstowcs_s(&Converted, Out, In, _TRUNCATE);
}

FfxErrorCode CreatePipelineDx11(FfxFsr2Interface* Interface, FfxFsr2Pass Pass, const FfxPipelineDescription*, FfxPipelineState* Out) {
    Backend* B = Get(Interface);
    if (Pass < 0 || static_cast<size_t>(Pass) >= sizeof(kFsr2Dx11Shaders) / sizeof(kFsr2Dx11Shaders[0])) return FFX_ERROR_INVALID_ENUM;
    const Fsr2Dx11Shader& Blob = kFsr2Dx11Shaders[Pass];

    if (B->Reflect == nullptr) {
        if (B->Compiler == nullptr) B->Compiler = LoadLibraryExW(L"d3dcompiler_47.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
        if (B->Compiler) B->Reflect = reinterpret_cast<D3DReflectFn>(GetProcAddress(B->Compiler, "D3DReflect"));
        if (B->Reflect == nullptr) return FFX_ERROR_BACKEND_API_ERROR;
    }
    ID3D11ShaderReflection* Reflection = nullptr;
    if (FAILED(B->Reflect(Blob.Data, Blob.Size, __uuidof(ID3D11ShaderReflection), reinterpret_cast<void**>(&Reflection)))) {
        return FFX_ERROR_BACKEND_API_ERROR;
    }
    auto* P = new (std::nothrow) Pipeline();
    if (P == nullptr) {
        Reflection->Release();
        return FFX_ERROR_OUT_OF_MEMORY;
    }
    std::memset(Out, 0, sizeof(*Out));
    D3D11_SHADER_DESC ShaderDesc{};
    Reflection->GetDesc(&ShaderDesc);
    FfxErrorCode Result = FFX_OK;
    for (UINT Index = 0; Index < ShaderDesc.BoundResources && Result == FFX_OK; ++Index) {
        D3D11_SHADER_INPUT_BIND_DESC Bind{};
        if (FAILED(Reflection->GetResourceBindingDesc(Index, &Bind))) continue;
        switch (Bind.Type) {
            case D3D_SIT_TEXTURE:
            case D3D_SIT_STRUCTURED:
            case D3D_SIT_BYTEADDRESS:
                if (Out->srvCount >= FFX_MAX_NUM_SRVS) {
                    Result = FFX_ERROR_OUT_OF_RANGE;
                    break;
                }
                Out->srvResourceBindings[Out->srvCount].slotIndex = Bind.BindPoint;
                CopyName(Out->srvResourceBindings[Out->srvCount].name, Bind.Name);
                ++Out->srvCount;
                break;
            case D3D_SIT_UAV_RWTYPED:
            case D3D_SIT_UAV_RWSTRUCTURED:
            case D3D_SIT_UAV_RWBYTEADDRESS:
            case D3D_SIT_UAV_APPEND_STRUCTURED:
            case D3D_SIT_UAV_CONSUME_STRUCTURED:
            case D3D_SIT_UAV_RWSTRUCTURED_WITH_COUNTER:
                if (Out->uavCount >= FFX_MAX_NUM_UAVS) {
                    Result = FFX_ERROR_OUT_OF_RANGE;
                    break;
                }
                Out->uavResourceBindings[Out->uavCount].slotIndex = Bind.BindPoint;
                CopyName(Out->uavResourceBindings[Out->uavCount].name, Bind.Name);
                ++Out->uavCount;
                break;
            case D3D_SIT_CBUFFER: {
                if (Out->constCount >= FFX_MAX_NUM_CONST_BUFFERS) {
                    Result = FFX_ERROR_OUT_OF_RANGE;
                    break;
                }
                D3D11_SHADER_BUFFER_DESC BufferDesc{};
                ID3D11ShaderReflectionConstantBuffer* Buffer = Reflection->GetConstantBufferByName(Bind.Name);
                if (Buffer == nullptr || FAILED(Buffer->GetDesc(&BufferDesc))) {
                    Result = FFX_ERROR_BACKEND_API_ERROR;
                    break;
                }
                const uint32_t Slot = Out->constCount;
                Out->cbResourceBindings[Slot].slotIndex = Bind.BindPoint;
                CopyName(Out->cbResourceBindings[Slot].name, Bind.Name);
                D3D11_BUFFER_DESC Desc{};
                Desc.ByteWidth = (BufferDesc.Size + 15u) & ~15u;
                Desc.Usage = D3D11_USAGE_DYNAMIC;
                Desc.BindFlags = D3D11_BIND_CONSTANT_BUFFER;
                Desc.CPUAccessFlags = D3D11_CPU_ACCESS_WRITE;
                if (FAILED(B->Device->CreateBuffer(&Desc, nullptr, &P->Constants[Slot]))) {
                    Result = FFX_ERROR_BACKEND_API_ERROR;
                    break;
                }
                P->ConstantBytes[Slot] = Desc.ByteWidth;
                ++Out->constCount;
                break;
            }
            default:  // samplers: the two static ones are bound with every job
                break;
        }
    }
    Reflection->Release();
    if (Result == FFX_OK && FAILED(B->Device->CreateComputeShader(Blob.Data, Blob.Size, nullptr, &P->Shader))) {
        Result = FFX_ERROR_BACKEND_API_ERROR;
    }
    if (Result != FFX_OK) {
        SafeRelease(P->Shader);
        for (auto& Buffer : P->Constants) SafeRelease(Buffer);
        delete P;
        return Result;
    }
    Out->pipeline = P;
    Out->rootSignature = nullptr;
    return FFX_OK;
}

FfxErrorCode DestroyPipelineDx11(FfxFsr2Interface*, FfxPipelineState* State) {
    if (State == nullptr || State->pipeline == nullptr) return FFX_OK;
    auto* P = static_cast<Pipeline*>(State->pipeline);
    SafeRelease(P->Shader);
    for (auto& Buffer : P->Constants) SafeRelease(Buffer);
    delete P;
    State->pipeline = nullptr;
    return FFX_OK;
}

// ---- jobs ----

FfxErrorCode ScheduleGpuJobDx11(FfxFsr2Interface* Interface, const FfxGpuJobDescription* Job) {
    Backend* B = Get(Interface);
    if (B->JobCount >= kMaxJobs) return FFX_ERROR_OUT_OF_RANGE;
    B->Jobs[B->JobCount++] = *Job;  // the constant buffer data is held inline in the job
    return FFX_OK;
}

void RunCompute(Backend* B, ID3D11DeviceContext* Context, const FfxComputeJobDescription& Job) {
    const auto* P = static_cast<const Pipeline*>(Job.pipeline.pipeline);
    if (P == nullptr || P->Shader == nullptr) return;

    ID3D11ShaderResourceView* Srvs[D3D11_COMMONSHADER_INPUT_RESOURCE_SLOT_COUNT] = {};
    UINT SrvSlots = 0;
    for (uint32_t i = 0; i < Job.pipeline.srvCount; ++i) {
        const UINT Slot = Job.pipeline.srvResourceBindings[i].slotIndex;
        if (Slot >= D3D11_COMMONSHADER_INPUT_RESOURCE_SLOT_COUNT) continue;
        const int32_t Index = Job.srvs[i].internalIndex;
        Srvs[Slot] = Index >= 0 && static_cast<uint32_t>(Index) < kMaxResources ? B->Resources[Index].Srv : nullptr;
        if (Slot + 1 > SrvSlots) SrvSlots = Slot + 1;
    }
    ID3D11UnorderedAccessView* Uavs[D3D11_PS_CS_UAV_REGISTER_COUNT] = {};
    UINT UavSlots = 0;
    for (uint32_t i = 0; i < Job.pipeline.uavCount; ++i) {
        const UINT Slot = Job.pipeline.uavResourceBindings[i].slotIndex;
        if (Slot >= D3D11_PS_CS_UAV_REGISTER_COUNT) continue;
        const int32_t Index = Job.uavs[i].internalIndex;
        if (Index >= 0 && static_cast<uint32_t>(Index) < kMaxResources) {
            const Resource& R = B->Resources[Index];
            const uint32_t Mip = Job.uavMip[i];
            Uavs[Slot] = Mip < R.UavCount ? R.Uav[Mip] : nullptr;
        }
        if (Slot + 1 > UavSlots) UavSlots = Slot + 1;
    }
    for (uint32_t i = 0; i < Job.pipeline.constCount; ++i) {
        ID3D11Buffer* Buffer = P->Constants[i];
        if (Buffer == nullptr) continue;
        D3D11_MAPPED_SUBRESOURCE Mapped{};
        if (SUCCEEDED(Context->Map(Buffer, 0, D3D11_MAP_WRITE_DISCARD, 0, &Mapped))) {
            uint32_t Bytes = Job.cbs[i].uint32Size * 4u;
            if (Bytes > P->ConstantBytes[i]) Bytes = P->ConstantBytes[i];
            std::memcpy(Mapped.pData, Job.cbs[i].data, Bytes);
            Context->Unmap(Buffer, 0);
        }
        Context->CSSetConstantBuffers(Job.pipeline.cbResourceBindings[i].slotIndex, 1, &Buffer);
    }
    Context->CSSetSamplers(0, 2, B->Samplers);
    Context->CSSetShaderResources(0, SrvSlots, Srvs);
    Context->CSSetUnorderedAccessViews(0, UavSlots, Uavs, nullptr);
    Context->CSSetShader(P->Shader, nullptr, 0);
    Context->Dispatch(Job.dimensions[0], Job.dimensions[1], Job.dimensions[2]);

    ID3D11ShaderResourceView* NoSrvs[D3D11_COMMONSHADER_INPUT_RESOURCE_SLOT_COUNT] = {};
    ID3D11UnorderedAccessView* NoUavs[D3D11_PS_CS_UAV_REGISTER_COUNT] = {};
    Context->CSSetUnorderedAccessViews(0, UavSlots, NoUavs, nullptr);
    Context->CSSetShaderResources(0, SrvSlots, NoSrvs);
}

FfxErrorCode ExecuteGpuJobsDx11(FfxFsr2Interface* Interface, FfxCommandList CommandList) {
    Backend* B = Get(Interface);
    auto* Context = static_cast<ID3D11DeviceContext*>(CommandList);
    if (Context == nullptr) return FFX_ERROR_INVALID_POINTER;
    for (uint32_t i = 0; i < B->JobCount; ++i) {
        const FfxGpuJobDescription& Job = B->Jobs[i];
        switch (Job.jobType) {
            case FFX_GPU_JOB_CLEAR_FLOAT: {
                const int32_t Index = Job.clearJobDescriptor.target.internalIndex;
                if (Index > 0 && static_cast<uint32_t>(Index) < kMaxResources && B->Resources[Index].Uav[0]) {
                    const Resource& R = B->Resources[Index];
                    const FfxSurfaceFormat Format = R.Description.format;
                    if (Format == FFX_SURFACE_FORMAT_R32_UINT || Format == FFX_SURFACE_FORMAT_R16G16_UINT ||
                        Format == FFX_SURFACE_FORMAT_R16_UINT || Format == FFX_SURFACE_FORMAT_R8_UINT) {
                        const float* C = Job.clearJobDescriptor.color;
                        const UINT Values[4] = {static_cast<UINT>(C[0]), static_cast<UINT>(C[1]), static_cast<UINT>(C[2]),
                                                static_cast<UINT>(C[3])};
                        Context->ClearUnorderedAccessViewUint(R.Uav[0], Values);  // mip 0, as AMD's backends clear
                    } else {
                        Context->ClearUnorderedAccessViewFloat(R.Uav[0], Job.clearJobDescriptor.color);
                    }
                }
                break;
            }
            case FFX_GPU_JOB_COPY: {
                const int32_t Src = Job.copyJobDescriptor.src.internalIndex, Dst = Job.copyJobDescriptor.dst.internalIndex;
                if (Src > 0 && Dst > 0 && static_cast<uint32_t>(Src) < kMaxResources && static_cast<uint32_t>(Dst) < kMaxResources &&
                    B->Resources[Src].Object && B->Resources[Dst].Object) {
                    Context->CopyResource(B->Resources[Dst].Object, B->Resources[Src].Object);
                }
                break;
            }
            case FFX_GPU_JOB_COMPUTE:
                RunCompute(B, Context, Job.computeJobDescriptor);
                break;
            default:
                break;
        }
    }
    B->JobCount = 0;
    return FFX_OK;
}

}  // namespace

FfxErrorCode Fsr2GetInterfaceDx11(FfxFsr2Interface* Interface, ID3D11Device* Device) {
    if (Interface == nullptr || Device == nullptr) return FFX_ERROR_INVALID_POINTER;
    auto* B = new (std::nothrow) Backend();
    if (B == nullptr) return FFX_ERROR_OUT_OF_MEMORY;
    Device->AddRef();
    B->Device = Device;
    std::memset(Interface, 0, sizeof(*Interface));
    Interface->fpGetDeviceCapabilities = GetDeviceCapabilitiesDx11;
    Interface->fpCreateBackendContext = CreateBackendContextDx11;
    Interface->fpDestroyBackendContext = DestroyBackendContextDx11;
    Interface->fpCreateResource = CreateResourceDx11;
    Interface->fpRegisterResource = RegisterResourceDx11;
    Interface->fpUnregisterResources = UnregisterResourcesDx11;
    Interface->fpGetResourceDescription = GetResourceDescriptionDx11;
    Interface->fpDestroyResource = DestroyResourceDx11;
    Interface->fpCreatePipeline = CreatePipelineDx11;
    Interface->fpDestroyPipeline = DestroyPipelineDx11;
    Interface->fpScheduleGpuJob = ScheduleGpuJobDx11;
    Interface->fpExecuteGpuJobs = ExecuteGpuJobsDx11;
    Interface->scratchBuffer = B;
    Interface->scratchBufferSize = sizeof(Backend);
    return FFX_OK;
}

void Fsr2ReleaseInterfaceDx11(FfxFsr2Interface* Interface) {
    if (Interface == nullptr || Interface->scratchBuffer == nullptr) return;
    Backend* B = Get(Interface);
    DestroyBackendContextDx11(Interface);  // safe when FSR already destroyed it: everything is null by then
    if (B->Compiler) FreeLibrary(B->Compiler);
    delete B;
    Interface->scratchBuffer = nullptr;
}

FfxResource Fsr2ResourceDx11(ID3D11Resource* Object, const wchar_t* Name, bool IsDepth, FfxResourceStates State) {
    FfxResource Out{};
    Out.resource = Object;
    Out.state = State;
    Out.isDepth = IsDepth;
    if (Name) wcsncpy_s(Out.name, Name, _TRUNCATE);
    if (Object) {
        ID3D11Texture2D* Texture = nullptr;
        if (SUCCEEDED(Object->QueryInterface(__uuidof(ID3D11Texture2D), reinterpret_cast<void**>(&Texture))) && Texture) {
            D3D11_TEXTURE2D_DESC Desc{};
            Texture->GetDesc(&Desc);
            Texture->Release();
            Out.description.type = FFX_RESOURCE_TYPE_TEXTURE2D;
            Out.description.format = FromDxgi(Desc.Format);
            Out.description.width = Desc.Width;
            Out.description.height = Desc.Height;
            Out.description.depth = 1;
            Out.description.mipCount = Desc.MipLevels;
        }
    }
    return Out;
}
