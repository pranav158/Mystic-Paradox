/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */
import { useEffect, useState } from "react";
import { onWineGraphics, wineGraphicsStatus, type WineGraphics } from "../api/tauri";
import { Button } from "./Button";
import { Modal } from "./Modal";

// [2026-11-01] Linux and macOS: a game drawn through WineD3D (Wine's Direct3D on OpenGL) runs very slowly and its lighting comes out
// dark; DXVK (Direct3D on Vulkan) is the fix, and it is a setting of the player's Wine, not of the launcher. The launcher learns
// which one the game used a few seconds after Play (launch/wine_graphics.rs) and keeps the answer, so the warning also shows at the
// next start until a game runs without WineD3D. Closing it hides it for the rest of this run, unless a newer game finds it again.

/** The detection the player closed the warning for in this run. */
let closedFor = "";

/** Pure: whether a record calls for the warning. */
export function needsDxvk(record: WineGraphics | null | undefined): record is WineGraphics {
  return record?.renderer === "wined3d";
}

/** Where to turn DXVK on, for the system the launcher runs on. */
export function DxvkSteps({ system }: { system?: string | null }) {
  if (system === "Darwin") {
    return (
      <ol className="modal-points">
        <li>In CrossOver, open the bottle's settings and choose D3DMetal or DXVK as the graphics backend.</li>
        <li>Start the launcher again and press Play.</li>
      </ol>
    );
  }
  return (
    <ol className="modal-points">
      <li>Steam (Proton): DXVK is on by default. Remove <span className="mono">PROTON_USE_WINED3D=1</span> from the launch options if it is there.</li>
      <li>Lutris: Configure, Runner options, turn on DXVK.</li>
      <li>Bottles: open the bottle's Settings and turn on DXVK.</li>
      <li>Plain Wine: run <span className="mono">winetricks dxvk</span> for the Wine prefix the launcher runs in.</li>
      <li>
        Check that Vulkan works: <span className="mono">vulkaninfo --summary</span> should list your graphics card. If it does not, install
        your graphics driver's Vulkan package (64-bit and 32-bit).
      </li>
    </ol>
  );
}

export function WineGraphicsWarning() {
  const [record, setRecord] = useState<WineGraphics | null>(null);
  const [closed, setClosed] = useState(closedFor);

  useEffect(() => {
    let active = true;
    let unlisten: (() => void) | undefined;
    // A check that cannot run says nothing: the warning is advice, not a gate.
    wineGraphicsStatus().then((found) => { if (active) setRecord(found); }).catch(() => {});
    onWineGraphics((found) => setRecord(found))
      .then((stop) => { if (active) unlisten = stop; else stop(); })
      .catch(() => {});
    return () => {
      active = false;
      unlisten?.();
    };
  }, []);

  if (!needsDxvk(record) || record.detectedAt === closed) return null;

  const close = () => {
    closedFor = record.detectedAt;
    setClosed(record.detectedAt);
  };

  return (
    <Modal
      title="Your game is using Wine's slow graphics mode"
      tone="danger"
      onClose={close}
      footer={(
        <div className="modal-actions">
          <Button onClick={close}>Close</Button>
        </div>
      )}
    >
      <p className="modal-lead">
        Your last game drew through WineD3D (Direct3D on OpenGL) on {record.wine}. Dauntless runs much slower there, and some of its
        lighting comes out dark. Turn on DXVK (Direct3D on Vulkan) for the Wine the launcher runs in, then play again.
      </p>
      <DxvkSteps system={record.system} />
    </Modal>
  );
}
