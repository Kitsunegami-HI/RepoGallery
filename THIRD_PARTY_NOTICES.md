# Third-party notices

RepoGallery includes code ported from, and files copied from, the projects below.
Their licenses require the copyright and permission notices to travel with the copies.

## airi — https://github.com/moeru-ai/airi

Ported (adapted) code:

- `web/src/avatar/loader.ts` — VRM / VRMA loading (stage-ui-three `composables/vrm/loader.ts`, `core.ts`)
- `web/src/avatar/expressions.ts` — blink controller and eye-saccade timing (`expression.ts`, `animation.ts`, `eye-motions.ts`)
- `web/src/avatar/animation.ts` — looping idle clip (`animation.ts`)
- `web/src/avatar/lip-sync.ts` — viseme smoothing (`lip-sync.ts`)

Copied unchanged:

- `assets/animations/idle_loop.vrma` (stage-ui-three `src/assets/vrm/animations/idle_loop.vrma`)
- `web/src/avatar/lip-sync-profile.json` (stage-ui-three `src/assets/lip-sync-profile.json`; originally the wLipSync profile, see below)

```
MIT License

Copyright (c) 2024-PRESENT Neko Ayaka

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## wLipSync — https://github.com/mrxz/wLipSync

Used as an npm dependency (`wlipsync`); its phoneme profile is copied as
`web/src/avatar/lip-sync-profile.json`.

```
The MIT License (MIT)

Copyright (c) 2021 hecomi
Copyright (c) 2024 Noeri Huisman

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```
