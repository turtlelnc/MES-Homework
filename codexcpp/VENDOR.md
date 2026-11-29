# Vendored Codex.cpp

This directory is an unmodified copy of the [Codex.cpp](https://github.com/turtlelnc/Codex.cpp)
source tree, MIT licensed. It is vendored so MES-Homework ships the complete
C++ source alongside its CLI integration.

- Upstream commit: `729bd09`
- Source snapshot: 2026-11-29
- Precompiled binary source: <https://github.com/turtlelnc/Codex.cpp/releases>
- License: [LICENSE](LICENSE) (MIT, Copyright (c) 2026 turtlelnc)

`msh codexcpp` does not compile this directory at runtime. It downloads the
matching single-file release asset for the current platform and verifies the
SHA-256 digest before installing it under the MES-Homework data directory.
This keeps the npm package small and avoids requiring CMake, a C++ toolchain,
libgit2, libcurl or OpenSSL on user machines.

To refresh the snapshot, copy the upstream tree without `.git`:

```sh
tar -C /path/to/Codex.cpp --exclude=.git -cf - . | tar -C codexcpp -xf -
```

Then update the commit line above. The MES-specific integration lives outside
this directory: `cli/src/codexcpp.mjs`, `server/codexcpp-proxy.mjs` and the
`msh-config` skill under `cli/assets/codex-skills/`.

The npm package excludes `tests/`, `examples/`, `.github/` and `miniweb/test/`
to keep the published tarball small and avoid shipping upstream test fixtures.
The git snapshot keeps them complete for reference and upstream test runs.
