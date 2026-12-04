# Third-party software

The AGPL-3.0-or-later license applies only to original project material.
Third-party packages, runtimes, generated bindings, and optional model files
retain their own licenses and notices.

This source repository records exact dependency versions in its npm, Cargo,
and Gradle lock/configuration files. Important components include:

- [FFmpeg](https://ffmpeg.org/) is an optional external program used for video
  posters and browser-compatible previews. Desktop installers use the system
  FFmpeg. The Android server APK bundles FFmpeg and FFprobe from Termux with
  their matching native dependencies. FFmpeg builds are licensed
  separately under LGPL or GPL terms depending on their configuration; see
  [FFmpeg's legal page](https://ffmpeg.org/legal.html). Anyone who independently
  redistributes an FFmpeg build is responsible for that build's license terms.
- `sharp` (`Apache-2.0`) and its platform libraries, including libvips and
  other `LGPL-3.0-or-later` components. The current native package's README
  lists its libraries and versions; dynamic-library source/replacement
  obligations still apply to binary redistribution.
- `onnxruntime-node` (`MIT`) and `@huggingface/tokenizers` (`Apache-2.0`), plus
  their bundled native components and notices.
- Node.js, Tauri/Rust crates, Android libraries, and their transitive
  dependencies under their respective upstream licenses.
- Optional machine-learning models downloaded by `npm run models:fetch`.
  [licenses/README.md](licenses/README.md) records their pinned upstream
  revisions, publisher terms and the CLIP export's missing standalone license
  declaration. License files are copied next to downloaded models. Weights
  are not included in this source repository or application installers.

Installing dependencies does not relicense them under AGPL. Anyone who
redistributes a compiled installer, AppImage, APK, container, dependency
archive, or model file must identify exactly what that artifact contains and
provide all license texts, copyright notices, source code, or source offers
required by those components.

This file is a repository-level summary, not a substitute for the complete
license material shipped by each dependency.
