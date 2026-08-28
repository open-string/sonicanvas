## What & why

<!-- What does this change, and what problem does it solve? -->

## How it was verified

- [ ] `npm test` passes (with `npm run build:native` if the change touches Swift/DSP)
- [ ] `npm run test:gui` passes (for GUI changes)
- [ ] New/updated test covers the change (or explain why not)

<!-- For audio-path changes (driveMix, plugin hosts, the HAL driver): note how you
     checked realtime-safety — no allocations/locks added on the render path. -->
