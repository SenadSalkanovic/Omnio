# Upstream license material

This directory contains third-party license texts, not additional restrictions
on OblakNest's original material. They retain their upstream licenses.

## Optional models

`npm run models:fetch` downloads the following pinned revisions and copies the
license texts in `models/` alongside them. Model weights are not included in
the source repository, web source archive or desktop installers.

| Model | Revision | Upstream license / provenance |
| --- | --- | --- |
| [Xenova CLIP ViT-B/32 ONNX export](https://huggingface.co/Xenova/clip-vit-base-patch32) | `d15189d7028b43f1d3e65039190477f6af591c2a` | Based on [OpenAI CLIP](https://github.com/openai/CLIP), MIT; see `models/CLIP-LICENSE.txt`. The export repository has no separate LICENSE file or license metadata. Do not assume that this licenses new exporter-owned material; clarify its terms before redistributing weights. |
| [Multilingual CLIP](https://huggingface.co/sentence-transformers/clip-ViT-B-32-multilingual-v1) | `58edf8cada9e398793dca955574a48cbb7f18be2` | Apache-2.0, as declared on the publisher's model card; see `models/Multilingual-CLIP-LICENSE.txt`. |
| [OpenCV YuNet](https://huggingface.co/opencv/face_detection_yunet) | `3cc26e7f1014a5ee5d74a42acee58bafc9d0a310` | MIT; publisher's LICENSE copied to `models/YuNet-LICENSE.txt`. |
| [OpenCV SFace](https://huggingface.co/opencv/face_recognition_sface) | `3d7082438a6e4551e840c9b2bb60b71e8da4b524` | Apache-2.0; publisher's LICENSE copied to `models/SFace-LICENSE.txt`. |

Local filenames and quantized variants are listed in `scripts/fetch-models.mjs`.
The app uses the models only for local inference and never uploads photos to a
model provider. These notices do not establish rights to upstream training data.

## Binary releases

Dependency manifests are not a substitute for distribution compliance. Preserve
the installed dependencies' licenses and notices. In particular, `sharp` native
packages include LGPL libraries; provide the exact corresponding library source
and build information required by their licenses, and permit replacement of
those libraries. Node's full upstream license is copied into the staged
server's `licenses/NODE-LICENSE.txt` by the packaging script.

Rust, Android, Node and native system libraries need an artifact-specific
license inventory before publishing installers. Publish the matching original
source archive with them. A source-only release that downloads dependencies
through the documented package managers does not redistribute those binaries.
