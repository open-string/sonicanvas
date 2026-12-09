<!-- Open items for the maintainers (see the PR description): the publishing entity and a privacy contact address.
     Until they are decided this document points to the GitHub repository. -->
# Privacy Policy

[中文](PRIVACY.zh.md) · [Terms of use](TERMS.md)

Sonicanvas runs entirely on your computer. It has no accounts, collects no usage data, and sends nothing over
the internet. Your audio never leaves your machine.

## What stays on your computer

| Data | Where |
| --- | --- |
| Settings, profiles and canvas layouts, including the names of the apps and devices you route | macOS: `~/Library/Application Support/sonicanvas`<br>Windows: `%LOCALAPPDATA%\Sonicanvas` |
| Recordings you make (WAV files) | the `recordings` folder inside the data folder above, or the file you chose |
| Logs and recent events, which include app and device names | the data folder above |
| Interface preferences such as language and theme | the app's built-in web view storage |

The audio itself is processed in memory and is written to disk only when you record. The separator node runs
its model locally. The macOS virtual audio driver passes audio between apps in memory and stores nothing.

None of this is sent to the Sonicanvas contributors or anyone else.

## Permissions

- **Microphone**, to capture audio from microphones and audio interfaces.
- **Screen & System Audio Recording** (macOS), to capture the audio of individual apps. macOS groups
  system audio capture with screen recording in one setting. Sonicanvas captures audio only and never
  records your screen.
- **Administrator approval** (macOS), once, to install the virtual audio driver into
  `/Library/Audio/Plug-Ins/HAL`.

You can revoke these permissions at any time in your system settings.

## The local control service

The app is driven by a control service on your computer at `http://127.0.0.1`. By default it accepts
connections only from this computer and rejects requests from web pages on other sites. If you start the
service with `--host` to listen on another network address, anyone who can reach that address can control
Sonicanvas and its recordings. Do that only on a network you trust.

## Third parties

- **Plugins** you load (Audio Units, CLAP, LV2, VST3) run with the same access as Sonicanvas. Their own
  privacy practices apply.
- **Operating system components**, such as macOS crash reporting or Microsoft Edge WebView2 on Windows,
  follow their own settings and privacy policies.
- **Apps you capture audio from** are not changed by Sonicanvas. Their own terms still apply to the content
  they play.

## Deleting your data

Quit Sonicanvas and delete the data folder listed above. To remove the macOS virtual audio driver as well,
run `sudo rm -rf /Library/Audio/Plug-Ins/HAL/SonicanvasVirtualAudio.driver && sudo killall coreaudiod`.

## Questions and changes

Ask questions in the GitHub repository's issues. Report security problems privately as described in
[SECURITY.md](../../SECURITY.md). This policy may change with new versions; changes are tracked in this
repository's history.
