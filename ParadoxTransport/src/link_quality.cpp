/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

#include "link_quality.hpp"

#include <algorithm>
#include <cmath>
#include <iomanip>
#include <sstream>

namespace mystic::bridge {

void QualitySample::add_rx_delay(double milliseconds) {
    if (!(milliseconds >= 0)) milliseconds = 0;
    ++rx_delay_count;
    rx_delay_sum_ms += milliseconds;
    rx_delay_max_ms = (std::max)(rx_delay_max_ms, milliseconds);
}

void QualitySample::add_rtt(double milliseconds) {
    if (!(milliseconds >= 0)) milliseconds = 0;
    rtt_min_ms = rtt_count == 0 ? milliseconds : (std::min)(rtt_min_ms, milliseconds);
    rtt_max_ms = rtt_count == 0 ? milliseconds : (std::max)(rtt_max_ms, milliseconds);
    ++rtt_count;
    rtt_sum_ms += milliseconds;
    if (last_rtt_ms >= 0) {
        ++jitter_count;
        jitter_sum_ms += std::fabs(milliseconds - last_rtt_ms);
    }
    last_rtt_ms = milliseconds;
}

void QualitySample::merge(const QualitySample& later) {
    rx_delay_count += later.rx_delay_count;
    rx_delay_sum_ms += later.rx_delay_sum_ms;
    rx_delay_max_ms = (std::max)(rx_delay_max_ms, later.rx_delay_max_ms);
    pings_sent += later.pings_sent;
    pongs += later.pongs;
    pings_lost += later.pings_lost;
    if (later.rtt_count > 0) {
        rtt_min_ms = rtt_count == 0 ? later.rtt_min_ms : (std::min)(rtt_min_ms, later.rtt_min_ms);
        rtt_max_ms = rtt_count == 0 ? later.rtt_max_ms : (std::max)(rtt_max_ms, later.rtt_max_ms);
        rtt_count += later.rtt_count;
        rtt_sum_ms += later.rtt_sum_ms;
    }
    jitter_count += later.jitter_count;
    jitter_sum_ms += later.jitter_sum_ms;
    if (later.last_rtt_ms >= 0) last_rtt_ms = later.last_rtt_ms;
}

std::uint64_t LinkQualityMeter::Lost(const PairCipher::ReceiveCounters& counters) {
    if (counters.first == 0 || counters.highest < counters.first) return 0;
    const std::uint64_t expected = counters.highest - counters.first + 1;
    return expected > counters.accepted ? expected - counters.accepted : 0;
}

void LinkQualityMeter::observe(const LinkTraffic& traffic, const QualitySample& sample, std::chrono::steady_clock::time_point now) {
    if (!started_) {
        started_ = true;
        window_start_ = now;
        last_tick_ = now;
        start_ = traffic;
        last_ = traffic;
        sample_ = sample;
        largest_sent_ = traffic.largest_sent;
        largest_received_ = traffic.largest_received;
        return;
    }
    const double seconds = std::chrono::duration<double>(now - last_tick_).count();
    if (seconds > 0.2) {
        const auto rate = [seconds](std::uint64_t later, std::uint64_t earlier) {
            return later > earlier ? static_cast<double>(later - earlier) / 1000.0 / seconds : 0.0;
        };
        peak_down_kbps_ = (std::max)(peak_down_kbps_, rate(traffic.bytes_received, last_.bytes_received));
        peak_up_kbps_ = (std::max)(peak_up_kbps_, rate(traffic.bytes_sent, last_.bytes_sent));
        last_tick_ = now;
    }
    last_ = traffic;
    sample_.merge(sample);
    largest_sent_ = (std::max)(largest_sent_, traffic.largest_sent);
    largest_received_ = (std::max)(largest_received_, traffic.largest_received);
}

std::optional<std::string> LinkQualityMeter::take_line(std::string_view prefix, std::chrono::steady_clock::time_point now) {
    if (!started_ || now - window_start_ < window_) return std::nullopt;
    const double seconds = (std::max)(std::chrono::duration<double>(last_tick_ - window_start_).count(), 0.001);
    const auto delta = [](std::uint64_t later, std::uint64_t earlier) { return later > earlier ? later - earlier : 0; };
    const PairCipher::ReceiveCounters& before = start_.receive;
    const PairCipher::ReceiveCounters& after = last_.receive;
    const std::uint64_t expected = before.first == 0 ? (after.first == 0 ? 0 : after.highest - after.first + 1)
                                                     : delta(after.highest, before.highest);
    const std::uint64_t lost_before = Lost(before);
    const std::uint64_t lost_after = Lost(after);
    const std::uint64_t lost = lost_after > lost_before ? lost_after - lost_before : 0;

    std::ostringstream out;
    out << std::fixed << std::setprecision(2);
    out << "LINK_QUALITY " << prefix << " seconds=" << static_cast<long long>(std::llround(seconds))
        << " rxFrames=" << delta(after.accepted, before.accepted) << " rxLost=" << lost
        << " rxLossPct=" << (expected > 0 ? 100.0 * static_cast<double>(lost) / static_cast<double>(expected) : 0.0)
        << " rxLate=" << delta(after.late, before.late) << " rxDup=" << delta(after.duplicates, before.duplicates)
        << " txFrames=" << delta(last_.frames_sent, start_.frames_sent)
        << " downKBps=" << static_cast<double>(delta(last_.bytes_received, start_.bytes_received)) / 1000.0 / seconds
        << " upKBps=" << static_cast<double>(delta(last_.bytes_sent, start_.bytes_sent)) / 1000.0 / seconds
        << " peakDownKBps=" << peak_down_kbps_ << " peakUpKBps=" << peak_up_kbps_
        << " maxDown=" << largest_received_ << " maxUp=" << largest_sent_
        << " fragmentedUp=" << delta(last_.fragmented_sent, start_.fragmented_sent);
    if (sample_.rx_delay_count > 0) {
        out << " rxDelayAvgMs=" << sample_.rx_delay_sum_ms / static_cast<double>(sample_.rx_delay_count)
            << " rxDelayMaxMs=" << sample_.rx_delay_max_ms;
    }
    if (sample_.pings_sent > 0) {
        out << " pings=" << sample_.pings_sent << " pongs=" << sample_.pongs << " pingsLost=" << sample_.pings_lost;
    }
    if (sample_.rtt_count > 0) {
        out << std::setprecision(1) << " rttMin=" << sample_.rtt_min_ms
            << " rttAvg=" << sample_.rtt_sum_ms / static_cast<double>(sample_.rtt_count) << " rttMax=" << sample_.rtt_max_ms;
        if (sample_.jitter_count > 0) out << " jitterMs=" << sample_.jitter_sum_ms / static_cast<double>(sample_.jitter_count);
    }
    out << " sendFailures=" << delta(last_.send_failures, start_.send_failures)
        << " rejected=" << delta(last_.frames_rejected, start_.frames_rejected)
        << " queueDrops=" << delta(last_.queue_drops, start_.queue_drops);

    // The next window starts where this one ended; the round-trip spread carries on from the last sample.
    const double last_rtt = sample_.last_rtt_ms;
    window_start_ = last_tick_;
    start_ = last_;
    sample_ = QualitySample{};
    sample_.last_rtt_ms = last_rtt;
    peak_down_kbps_ = 0;
    peak_up_kbps_ = 0;
    largest_sent_ = 0;
    largest_received_ = 0;
    return out.str();
}

} // namespace mystic::bridge
