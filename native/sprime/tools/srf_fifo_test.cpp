#include "audio_fifo.hpp"

#include <array>
#include <cstdio>
#include <thread>

using srf::AudioFIFO;

namespace {

bool preserves_timeline() {
    AudioFIFO<2> fifo;
    fifo.allocate(4);
    const std::array<float, 6> left{1, 2, 3, 4, 5, 6};
    const std::array<float, 6> right{-1, -2, -3, -4, -5, -6};
    std::array<float, 4> out_l{}, out_r{};
    if (fifo.push({left.data(), right.data()}, 6, 0) != 4) return false;
    if (fifo.pull({out_l.data(), out_r.data()}, 4, -2) != 2 || out_l != std::array<float, 4>{0, 0, 1, 2}) return false;
    // Frames 4 and 5 did not fit. The next published frame is still frame 6.
    if (fifo.push({left.data() + 4, right.data() + 4}, 2, 6) != 2) return false;
    if (fifo.pull({out_l.data(), out_r.data()}, 4, 2) != 2 || out_r != std::array<float, 4>{-3, -4, 0, 0}) return false;
    // A late frame, a missing frame, and wraparound: only the two due samples play.
    if (fifo.push({left.data(), right.data()}, 2, 10) != 2) return false;
    if (fifo.pull({out_l.data(), out_r.data()}, 4, 7) != 2 || out_l != std::array<float, 4>{6, 0, 0, 1}) return false;
    if (fifo.pull({out_l.data(), out_r.data()}, 4, 12) != 0 || out_l != std::array<float, 4>{0, 0, 0, 0}) return false;
    fifo.clear();
    return fifo.push({left.data(), nullptr}, 4, 0) == 4
        && fifo.pull({out_l.data(), out_r.data()}, 4, 0) == 4
        && out_l == std::array<float, 4>{1, 2, 3, 4} && out_r == std::array<float, 4>{0, 0, 0, 0};
}

bool concurrent_wraparound() {
    AudioFIFO<2> fifo;
    fifo.allocate(37);
    constexpr int total_frames = 20000;
    std::atomic<int> published{0};
    std::thread producer([&] {
        for (int frame = 0; frame < total_frames; ++frame) {
            const float left = float(frame + 1);
            const float right = -left;
            while (fifo.push({&left, &right}, 1, frame) == 0) std::this_thread::yield();
            published.store(frame + 1, std::memory_order_release);
        }
    });
    bool intact = true;
    for (int frame = 0; frame < total_frames; ++frame) {
        while (published.load(std::memory_order_acquire) <= frame) std::this_thread::yield();
        float left = 0, right = 0;
        const size_t count = fifo.pull({&left, &right}, 1, frame);
        intact &= count == 1 && left == float(frame + 1) && right == -left;
    }
    producer.join();
    return intact;
}

}  // namespace

int main() {
    if (!preserves_timeline()) {
        std::fputs("Audio FIFO changed playback timing across a gap or reset.\n", stderr);
        return 1;
    }
    if (!concurrent_wraparound()) {
        std::fputs("Audio FIFO lost or corrupted samples across concurrent wraparound.\n", stderr);
        return 1;
    }
    return 0;
}
