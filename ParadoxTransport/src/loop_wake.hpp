/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */
#pragma once

#include <cstdint>

namespace mystic::bridge {

// [2026-11-08] What a session thread waits on between rounds: one event that a packet sets, from either side.
//  - The local game's UDP sockets are tied to it (WSAEventSelect, FD_READ), so a datagram from the game wakes the thread.
//  - Every ICE link calls notify() after it queued a received frame (or a signal), so a packet from the network wakes it too.
// Before, the loops slept a fixed 1 ms between rounds. Windows sleeps until its next timer tick, and a process that never asks
// for a finer timer (the launcher, which loads this module) is promised only the default 15.6 ms tick; each packet waited for up
// to two such rounds on each side. Now a packet is handled as soon as it arrives; the timeout only paces the session's timers.
//
// The event is manual-reset. A round goes: reset(), drain everything, then wait() - a packet that arrives after the reset sets it
// again, so the wait returns at once and nothing is left behind.
class LoopWake final {
public:
    LoopWake();
    ~LoopWake();
    LoopWake(const LoopWake&) = delete;
    LoopWake& operator=(const LoopWake&) = delete;

    // Any thread.
    void notify();
    // The session thread, before it drains its queues.
    void reset();
    // True when notified (or a tied socket has data), false after `timeout_ms`.
    bool wait(std::uint32_t timeout_ms);
    // Ties a nonblocking UDP socket (a Winsock SOCKET) to the event: a datagram that arrives sets it. False when Winsock refused.
    bool watch_socket(std::uintptr_t socket);

private:
    void* event_ = nullptr;
};

// [2026-11-09] Packet threads run ahead of other work on the PC.
// Host logs showed a received packet waiting 50-265 ms in this module while the host's PC loaded a new server: the session thread
// had been woken, but Windows ran the loading threads first, so every player already connected felt a hitch. The threads that move
// packets use a small share of one CPU and always block on their wake event between rounds, so the top priority of their class
// costs the rest of the PC very little. The thread is also opted out of power throttling (EcoQoS), which can run a background
// program's threads on slow cores. Call it on the thread itself; repeated calls on one thread do nothing.
struct PacketThreadPriority {
    bool priority_raised = false;      // THREAD_PRIORITY_TIME_CRITICAL took effect
    bool throttling_off = false;       // power throttling turned off (false on Windows versions without the setting)
    bool first_call = false;           // false when this thread was already raised
};
PacketThreadPriority RaisePacketThreadPriority() noexcept;

} // namespace mystic::bridge
