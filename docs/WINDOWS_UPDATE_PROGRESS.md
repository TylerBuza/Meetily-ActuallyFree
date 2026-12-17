# Windows update progress

The in-app download dialog ends before this window opens. `build-universal-windows.ps1`
builds the x86 Unicode `MeetilyProgress.dll` before Tauri compiles `windows/installer.nsi`.
The NSIS executable and updater signature become `universal-updater.exe` and its
`.sig` in `latest.json`. The separate setup bootstrapper is not this UI. Rebuild
the plugin before bundling; rebuilding only the bootstrapper reuses the old engine.

Tauri's default Windows mode is passive (`/P /R /UPDATE`). On the InstFiles
page, `MeetilyDarkenInstFiles` starts the plugin for updates. Only a passive
update asks it to switch to `UpdatePage.h` via `0x84D2`; `lParam` indicates
whether `/R` was requested. High contrast or control creation failure keeps
the existing wizard. NSIS owns Close, Cancel, progress-page lifetime, abort
and relaunch. Cancel is disabled during installation by NSIS. The plugin
styles the existing button without changing that restriction.

The UI thread keeps NSIS's original status control (1006) and details log
alive but hidden. File percentages still drive byte-weighted progress within
12–72%; `MeetilyReportProgress` supplies preflight, registration, runtime and
completion milestones via `0x84D1`. Previously each extraction message could
repaint the filename and rewrite the whole subtitle even at the same total.
Now only increasing totals update the native range control. Its percentage
and track are painted together from a memory DC; native labels are separate,
with the phase changed only at boundaries. Layout runs at entry and on DPI
change. An abort restores the NSIS page and error text before MUI sets its
abort header. The current bundle targets English; the existing extraction
parser depends on English NSIS file messages.

## Isolated local check

- Compile the production plugin with MSVC x86 `/W4` using
  `frontend/scripts/build-nsis-progress-plugin.ps1` in a temporary staging tree.
  Point the build process's `LOCALAPPDATA` at a private copy of Tauri NSIS 3.11.
  Use dummy 5 MB main and 15 MB CUDA files solely as weights. Include only the
  production GUI init, theming, InstFiles show/leave and progress functions in
  a user-level MUI2 fixture with the production icon and PMv2 manifest. Its
  section waits for test input or issues a synthetic abort; no install sections,
  registry operations, real payload or restart hooks.
- Send preflight messages, `WM_SETTEXT` to 1006 for each file in 2% increments,
  then 72/78/80/85/90/94/80/98/100/100, with 22–24 ms between frame checks.
  At 120 DPI and again with synthetic `WM_DPICHANGED` at 144 DPI, each run
  checked 117 window-only `PrintWindow` frames, 72 distinct totals and six
  phases. Compare range and filled width to the weighted total, check for
  visible text, compare same-label and same-total pixels, verify bounds,
  stable control/window positions and disabled Cancel. Inspect 68% and 85%
  captures for clipping. Fresh and interactive fixtures kept the wizard.
  A forced abort without `/R` restored the error text and enabled Cancel;
  Escape closed the fixture with exit code 2.
- `frontend/scripts/test-windows-backend-install.ps1` passed the dummy backend
  replacement and locked-file preservation cases.

These checks exercise compiled NSIS controls and rendering, not compositor
timing, physical multi-monitor transitions, assistive technology, an installed
upgrade or a signed release payload. Release qualification still requires
`node frontend/scripts/verify-windows-release.mjs` against the packaged artifacts.
