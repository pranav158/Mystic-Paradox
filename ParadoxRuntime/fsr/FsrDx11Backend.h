/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

#pragma once

// A Direct3D 11 backend for AMD's FSR 2.2 (ffx-fsr2-api, MIT). AMD ships Direct3D 12 and Vulkan backends only; this one runs the
// same compute passes (compiled for Shader Model 5 by compile_shaders.py) on a Direct3D 11 device. The command list FSR records
// into is the ID3D11DeviceContext itself: every job runs when FSR asks to execute them.

#include "ffx-fsr2-api/ffx_fsr2_interface.h"

struct ID3D11Device;
struct ID3D11Resource;

// Fills Interface with this backend for Device. Free it with Fsr2ReleaseInterfaceDx11 after ffxFsr2ContextDestroy.
FfxErrorCode Fsr2GetInterfaceDx11(FfxFsr2Interface* Interface, ID3D11Device* Device);
void Fsr2ReleaseInterfaceDx11(FfxFsr2Interface* Interface);

// A game texture as FSR's resource (for the dispatch description): a null Object makes an empty one (an optional input left out).
FfxResource Fsr2ResourceDx11(ID3D11Resource* Object, const wchar_t* Name, bool IsDepth, FfxResourceStates State);
