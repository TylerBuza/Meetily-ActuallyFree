# Cohere Transcribe 2 and local runtime notices

## Cohere models

Cohere Transcribe 2 (`cohere-transcribe-2.0`) and Cohere Transcribe 2 Nano
(`cohere-transcribe-2.0-nano`) are provided by Cohere and Cohere Labs under the
Apache License, Version 2.0. The unmodified model cards and technical report are:

- https://huggingface.co/CohereLabs/cohere-transcribe-2.0
- https://huggingface.co/CohereLabs/cohere-transcribe-2.0-nano
- https://cohere.com/research/papers/cohere-transcribe-2-0-robust-speech-recognition-with-timestamps-2026-12-07

The GGUF conversions are published by `handy-computer/transcribe.cpp` from the
Cohere checkpoints identified in its v0.6.0 model catalog. The conversion does
not change the Cohere model license. Meetily does not modify the model weights.
The Apache license text is supplied in `LICENSE-Apache-2.0.txt`.

## transcribe.cpp and ggml

The isolated `cohere-helper` binary uses `transcribe.cpp` v0.6.0, copyright (c)
2026 The transcribe.cpp authors, under the MIT License. Its license and
third-party notices are supplied in `LICENSE-transcribe-cpp-MIT.txt` and
`THIRD-PARTY-LICENSES.md`. The helper also uses the ggml tensor library under
the MIT license; the applicable notices are included in the third-party file.

Meetily's helper integration is new code and is not a modification of the
Cohere weights or the upstream transcribe.cpp source.
