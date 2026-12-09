# Security Policy

sonicanvas ships a HAL audio driver that runs inside `coreaudiod` and a privileged install step — security reports get priority attention.

## Reporting a vulnerability

Please **do not open a public issue** for security problems.

- Use GitHub's private vulnerability reporting: **Security → Report a vulnerability** on this repository, or
- Email the maintainer (address on the GitHub profile) with subject `sonicanvas security`.

Include what you can: affected component (driver / audio core / daemon / GUI), reproduction steps, and impact. You'll get an acknowledgment within a few days.

## Scope notes

- The daemon binds `127.0.0.1` only and has no authentication — that is by design for a local tool. It rejects requests whose `Host` is not `127.0.0.1` / `localhost` on the listening port (DNS rebinding) and cross-origin `Origin` headers (CSRF), and sends `X-Frame-Options: DENY` (clickjacking). Anything that still lets a **remote** origin reach it is in scope.
- The HAL driver (`native/virtual-audio.c`) parses commands from any local client via a CoreAudio custom property; memory-safety issues there run inside `coreaudiod` and are high-severity.
- Plugin scanning executes third-party code in sandbox-less subprocesses; escapes from "a crashing/hostile plugin only breaks its own probe" are in scope.

## Supported versions

Only the latest release receives fixes.
