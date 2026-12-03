/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */
#pragma once

#include "ice_link.hpp"

#include <chrono>
#include <cstdint>
#include <optional>
#include <string>
#include <string_view>

namespace mystic::bridge {

// [2026-11-08] What a session gathered about one link since it was last asked: how long received frames waited for the session
// thread (this module's own delay), and, on a joiner, its pings to the host (round trip, spread, losses).
struct QualitySample {
    std::uint64_t rx_delay_count = 0;
    double rx_delay_sum_ms = 0;
    double rx_delay_max_ms = 0;
    std::uint64_t pings_sent = 0;
    std::uint64_t pongs = 0;
    std::uint64_t pings_lost = 0;
    std::uint64_t rtt_count = 0;
    double rtt_sum_ms = 0;
    double rtt_min_ms = 0;
    double rtt_max_ms = 0;
    // Jitter: the mean change between one round trip and the next (RFC 3550's idea, on round trips).
    std::uint64_t jitter_count = 0;
    double jitter_sum_ms = 0;
    double last_rtt_ms = -1;

    void add_rx_delay(double milliseconds);
    void add_rtt(double milliseconds);
    // Adds a later sample (the window's running total); keeps last_rtt_ms of the later one.
    void merge(const QualitySample& later);
};

// One link's quality over a window (30 s by default): fed on every telemetry tick with the link's running totals and the session's
// sample since the last tick, it gives a LINK_QUALITY line once the window is over. Loss comes from the other side's frame counters
// (a gap that a late frame fills is not loss); rates are kB/s (1000 bytes), the peak over the window's ticks.
class LinkQualityMeter final {
public:
    explicit LinkQualityMeter(std::chrono::steady_clock::duration window = std::chrono::seconds(30)) : window_(window) {}

    void observe(const LinkTraffic& traffic, const QualitySample& sample, std::chrono::steady_clock::time_point now);
    // The line (after `prefix`, e.g. "role=join path=remote") when the window is over, and the next window starts; nullopt before.
    [[nodiscard]] std::optional<std::string> take_line(std::string_view prefix, std::chrono::steady_clock::time_point now);

private:
    static std::uint64_t Lost(const PairCipher::ReceiveCounters& counters);

    std::chrono::steady_clock::duration window_;
    bool started_ = false;
    std::chrono::steady_clock::time_point window_start_{};
    std::chrono::steady_clock::time_point last_tick_{};
    LinkTraffic start_{};
    LinkTraffic last_{};
    QualitySample sample_{};
    double peak_down_kbps_ = 0;
    double peak_up_kbps_ = 0;
    std::uint64_t largest_sent_ = 0;
    std::uint64_t largest_received_ = 0;
};

} // namespace mystic::bridge
