# W4V3

W4V3 is a macOS-first desktop music player built with HTML, CSS, JavaScript, and Tauri. It is designed for personal listening: imported songs are copied into the app's local data folder and are never uploaded.

## Platform support

macOS is the primary development platform. The GitHub release workflow also builds a Windows x64 installer; treat Windows support as experimental until it has been tested on your system.

Windows playback supports the equalizer, Extra Bass, and audio visualizer through the Web Audio graph.

The equalizer labels each band by frequency and tonal range. **IEM Balanced** and **IEM Warm** are general starting points, not model-specific tuning; adjust them to your IEM and preference.

The public-repository release workflow uses standard GitHub-hosted runners, which GitHub currently provides at no charge for public repositories. See [GitHub Actions billing](https://docs.github.com/en/billing/concepts/product-billing/github-actions).

Android APKs are not included in this release because the project has no initialized or tested Android target. Direct APK distribution is technically possible without publishing through Google Play, but Android developer-verification protections began rolling out in select regions in 2026 and are planned to expand globally in 2027. See [Android developer verification](https://developer.android.com/developer-verification).

## Download a release

Download the macOS Apple Silicon DMG or Windows x64 installer from the project's GitHub Releases page after a release has been built and published.

macOS builds are ad-hoc signed but are not Developer ID signed or notarized, so Gatekeeper may still show a warning. Windows builds are unsigned and may trigger SmartScreen. Only install software you trust; for macOS, use the one-time Open override only for a download from this official repository.

## Build on macOS

Requirements:

- macOS
- Xcode Command Line Tools (`xcode-select --install`)
- Node.js and npm
- Rust stable ([rustup.rs](https://rustup.rs))

Run the app in development:

```sh
npm ci
npm run tauri dev
```

Build the Mac app and disk image:

```sh
npm run tauri build
```

The generated `.app` and `.dmg` are in `~/Library/Caches/com.jj.welcomejj/cargo-target/release/bundle/`.

## Build on Windows

Requirements:

- Windows 10 or later
- Node.js and npm
- Rust stable with the MSVC toolchain
- Microsoft C++ Build Tools with **Desktop development with C++**
- Microsoft Edge WebView2 Runtime

Then run:

```powershell
npm ci
npm run tauri dev
```

The release workflow packages Windows x64 builds as NSIS installers when a version tag is pushed.

## Publish a release

Update the version in `src-tauri/tauri.conf.json`, commit the change, then tag and push the matching version. For example:

```sh
git tag v1.0.0
git push origin v1.0.0
```

GitHub Actions builds a macOS Apple Silicon DMG and a Windows x64 installer, then creates a draft GitHub Release for review.

## Music library

Use **Choose folder** to scan a folder and its subfolders for audio. You can choose the same folder again later; W4V3 checks against the existing library and imports only newly added tracks. Imported songs are copied to `~/Library/Application Support/com.jj.welcomejj/music/`; the app keeps its library metadata in the same folder. Removing the original files will not affect these copies. The app does not yet have a remove-track feature, so avoid deleting files from that folder manually.

Change the display name in **Settings**; it is saved on this Mac and used in the five-second welcome message. Favorites and playback preferences are stored locally.

## Keyboard shortcuts

- **J**: seek back 10 seconds
- **K**: play or pause
- **L**: seek forward 10 seconds

Shortcuts are inactive while entering text or when no track is loaded.

The browser prototype's IndexedDB library is separate from the desktop app. Add those songs again from their original files to copy them into the desktop library.

## Browser preview

Run `npm run dev` and open the local address printed by Vite. The browser preview uses browser storage rather than the app-managed music folder.

## License

No license is provided yet. The public source is visible, but reuse and redistribution are not granted by default.
