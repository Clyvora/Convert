<p align="center">
  <img alt="" src="public/icon-192.png" width="96">
</p>

<h1 align="center">mewvi</h1>

<p align="center">
  <strong>Download public media and convert your own audio and video.</strong>
</p>

<p align="center">
  <a href="https://mewvi.xyz/">Website</a>
  ·
  <a href="https://mewvi.xyz/updates">Release notes</a>
  ·
  <a href="NETWORK.md">Network and privacy</a>
  ·
  <a href="https://github.com/Clyvora/Convert/issues">Issues</a>
</p>

<p align="center">
  <a href=".github/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/Clyvora/Convert/ci.yml?branch=main&style=flat-square&label=CI&labelColor=4b5563&color=94a3b8" alt="CI status"></a>
  <img src="https://img.shields.io/badge/Node.js-24-4b5563?style=flat-square&logo=nodedotjs&logoColor=white&labelColor=4b5563" alt="Node.js 24">
  <img src="https://img.shields.io/badge/pnpm-11-4b5563?style=flat-square&logo=pnpm&logoColor=white&labelColor=4b5563" alt="pnpm 11">
  <img src="https://img.shields.io/badge/React-19-4b5563?style=flat-square&logo=react&logoColor=white&labelColor=4b5563" alt="React 19">
  <img src="https://img.shields.io/badge/FFmpeg-WebAssembly-4b5563?style=flat-square&logo=ffmpeg&logoColor=white&labelColor=4b5563" alt="FFmpeg WebAssembly">
</p>

## What mewvi does

mewvi brings downloads and conversion together in one queue.

- Download audio and video from supported public links
- Convert local audio and video in your browser, without uploading them
- Choose an output format and save your preferences
- Follow and manage all downloads in one queue

mewvi is in beta. Which sources work can change without notice. Only download media you have permission to use.

mewvi was called Clyvora Convert before. This repository still uses the name `Convert`.

## Your files and links

| What you use | Where it goes |
| --- | --- |
| Local file | Stays in your browser |
| Public link | Goes to the Clyvora media service and the source platform |

mewvi does not support private content, account passwords, or bypassing sign-in or DRM. [NETWORK.md](NETWORK.md) explains connections, storage and how long remote files are kept.

## Quick start

### Requirements

- Node.js 24
- pnpm 11

### Run mewvi

```sh
git clone https://github.com/Clyvora/Convert.git
cd Convert
pnpm install --frozen-lockfile
pnpm dev
```

Open the local address that Vite prints. Local conversion works right away. Public-link downloads also need the separate media service, which is not part of this repository.

## Commands

| Command | Purpose |
| --- | --- |
| `pnpm dev` | Start the development server |
| `pnpm build` | Check types and create a production build |
| `pnpm preview` | View the production build locally |
| `pnpm test` | Run all tests, including the browser tests |
| `pnpm test:unit` | Run the tests for the core and converters |
| `pnpm test:media` | Run the media tests in Chromium |
| `pnpm lint` | Check the code with Oxlint |

The browser tests use Chromium. Install it once:

```sh
pnpm exec playwright install chromium
```

## Architecture

```mermaid
flowchart LR
  File[Local file] --> FFmpeg[FFmpeg in the browser]
  FFmpeg --> Save[Save on your device]
  Link[Public link] --> Service[Clyvora media service]
  Service --> Queue[Download queue]
  Queue --> Save
```

- `src/core/` contains the queue, preferences, link handling and media client
- `src/engines/` contains the local converters
- `src/components/` contains the interface
- `public/ffmpeg/` contains the FFmpeg files, hosted with the app
- `tests/` contains network and end-to-end checks

## Quality and CI

```sh
pnpm test
pnpm lint
pnpm build
```

The [CI workflow](.github/workflows/ci.yml) runs these checks, a dependency audit and a check of the API contract.

## Contributing

1. Read [CONTRIBUTING.md](CONTRIBUTING.md).
2. Keep each change small and focused on one bug or feature.
3. Add tests for new behavior.
4. Run the tests, lint and build before you open a pull request.

Report vulnerabilities as described in [SECURITY.md](SECURITY.md).

## License

mewvi is source-available under the [PolyForm Shield License 1.0.0](LICENSE). Other software it uses keeps its own license. See the [third-party notices](THIRD_PARTY_NOTICES.md).

---

<p align="center">
  <a href="https://mewvi.xyz/">mewvi</a>
  ·
  <a href="https://github.com/Clyvora/Convert">GitHub</a>
  ·
  <a href="NETWORK.md">Network and privacy</a>
  ·
  <a href="https://www.clyvora.tech/">Clyvora</a>
</p>
