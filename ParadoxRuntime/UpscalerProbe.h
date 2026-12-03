/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

#pragma once

// AMD FSR 2.2 in place of the engine's temporal AA (fsr\FsrProbe.cpp). Client only, and inert unless UPSCALER_FSR.flag (FSR on)
// or UPSCALER_PROBE.flag (observe only) is beside the game executable.
namespace UpscalerProbe {

// From InitClientHooks, after MH_Initialize and before the engine creates its D3D11 device: hooks the default temporal upscaler's
// AddPasses and D3D11CreateDevice (which then hooks compute-shader creation and Dispatch). Logs only, unless
// UPSCALER_FSR.flag is present: then FSR replaces the temporal AA dispatch.
void Install();

}  // namespace UpscalerProbe
