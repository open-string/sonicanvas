#pragma once
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct sm_drums sm_drums;

// Build the synthesized one-shots on the route worker, before the first callback.
sm_drums *sm_drums_open(double sample_rate);
void sm_drums_close(sm_drums *kit);
// Packed MIDI 1.0: status << 16 | note/controller << 8 | value. Overwrites both channels.
void sm_drums_render(sm_drums *kit, const uint32_t *events, int count, float *left, float *right, int frames);

#ifdef __cplusplus
}
#endif
