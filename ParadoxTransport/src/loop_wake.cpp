/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <winsock2.h>
#include <windows.h>

#include "loop_wake.hpp"

#include <stdexcept>

namespace mystic::bridge {

LoopWake::LoopWake() {
    // Manual reset, not signalled. A WSAEVENT is a plain Win32 event handle.
    event_ = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    if (!event_) throw std::runtime_error("failed to create the session wake event");
}

LoopWake::~LoopWake() {
    if (event_) CloseHandle(static_cast<HANDLE>(event_));
}

void LoopWake::notify() {
    (void)SetEvent(static_cast<HANDLE>(event_));
}

void LoopWake::reset() {
    (void)ResetEvent(static_cast<HANDLE>(event_));
}

bool LoopWake::wait(std::uint32_t timeout_ms) {
    return WaitForSingleObject(static_cast<HANDLE>(event_), timeout_ms) == WAIT_OBJECT_0;
}

bool LoopWake::watch_socket(std::uintptr_t socket) {
    // WSAEventSelect keeps the socket nonblocking (the bridges already are). FD_READ is posted again by every recvfrom that leaves
    // data behind, so a round that stops at its per-round limit is woken again.
    return WSAEventSelect(static_cast<SOCKET>(socket), static_cast<WSAEVENT>(event_), FD_READ) == 0;
}

PacketThreadPriority RaisePacketThreadPriority() noexcept {
    thread_local PacketThreadPriority applied{};
    thread_local bool done = false;
    if (done) {
        PacketThreadPriority again = applied;
        again.first_call = false;
        return again;
    }
    done = true;
    applied.first_call = true;
    applied.priority_raised = SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_TIME_CRITICAL) != 0;
    // ControlMask names the policy this thread decides itself; StateMask 0 = never throttle its execution speed. Windows versions
    // that do not know the setting refuse the call, and the thread keeps its default.
    THREAD_POWER_THROTTLING_STATE throttling{};
    throttling.Version = THREAD_POWER_THROTTLING_CURRENT_VERSION;
    throttling.ControlMask = THREAD_POWER_THROTTLING_EXECUTION_SPEED;
    throttling.StateMask = 0;
    applied.throttling_off =
        SetThreadInformation(GetCurrentThread(), ThreadPowerThrottling, &throttling, sizeof(throttling)) != 0;
    return applied;
}

} // namespace mystic::bridge
