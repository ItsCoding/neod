# Third-party notices

Software and assets that ship inside neod and are not covered by neod's own licence. Dependencies installed from npm are
licensed as their packages say (`pnpm licenses list`); this file lists what is copied into the repository.

## Symbols Nerd Font Mono (terminal icons)

- Files: `apps/web/src/features/terminal/fonts/SymbolsNerdFontMono-pua.woff2` and `SymbolsNerdFontMono-md.woff2`, subsets
  (private-use ranges only, converted to WOFF2 with fonttools) of `SymbolsNerdFontMono-Regular.ttf` from the Nerd Fonts
  release v3.5.1 (`NerdFontsSymbolsOnly.zip`), https://github.com/ryanoasis/nerd-fonts.
- Use: the browser terminal falls back to it for Nerd Font and Powerline glyphs that the main mono font does not have.
  It is served from the panel's own origin and only downloaded when such a glyph is first shown.
- Licence of the font as a whole: MIT, Copyright (c) 2014 Ryan L McIntyre. The glyphs come from the upstream icon sets below,
  which keep their own licences. The full texts are in `apps/web/src/features/terminal/fonts/licenses/`.

  | Icon set                              | Upstream                                              | Licence                                                                | Text                                                                 |
  | ------------------------------------- | ----------------------------------------------------- | ---------------------------------------------------------------------- | -------------------------------------------------------------------- |
  | Nerd Fonts (patcher, Powerline Extra) | https://github.com/ryanoasis/nerd-fonts               | MIT                                                                    | `LICENSE-MIT-NerdFonts.txt`                                          |
  | Codicons                              | https://github.com/microsoft/vscode-codicons          | CC BY 4.0, (c) Microsoft Corporation                                   | https://creativecommons.org/licenses/by/4.0/                         |
  | Devicons                              | https://github.com/devicons/devicon                   | MIT                                                                    | `LICENSE-MIT-upstream-icon-sets.txt`                                 |
  | extraglyphs                           | https://github.com/source-foundry/Hack                | MIT                                                                    | `LICENSE-MIT-upstream-icon-sets.txt`                                 |
  | Font Awesome Free                     | https://github.com/FortAwesome/Font-Awesome           | icons CC BY 4.0, (c) Fonticons, Inc.                                   | https://creativecommons.org/licenses/by/4.0/                         |
  | Font Awesome Extension                | https://github.com/AndreLZGava/font-awesome-extension | MIT, (c) 2017 André Luiz Gava                                          | `LICENSE-MIT-upstream-icon-sets.txt`                                 |
  | Font Logos                            | https://github.com/lukas-w/font-logos                 | public domain (Unlicense)                                              | `LICENSE-Unlicense-FontLogos.txt`                                    |
  | Material Design                       | https://github.com/Templarian/MaterialDesign-Font     | Apache 2.0 (Pictogrammers)                                             | `LICENSE-Pictogrammers-MaterialDesign.txt`, `LICENSE-Apache-2.0.txt` |
  | Octicons                              | https://github.com/primer/octicons                    | MIT, (c) GitHub, Inc.                                                  | `LICENSE-MIT-upstream-icon-sets.txt`                                 |
  | Seti and original                     | https://github.com/jesseweed/seti-ui                  | MIT                                                                    | `LICENSE-MIT-upstream-icon-sets.txt`                                 |
  | Pomicons                              | https://github.com/gabrielelana/pomicons              | SIL OFL 1.1 with Reserved Font Name "Pomicons", (c) 2021 Gabriele Lana | `LICENSE-OFL-1.1-Pomicons.txt`                                       |
  | Powerline Symbols                     | https://github.com/powerline/powerline                | MIT                                                                    | `LICENSE-MIT-upstream-icon-sets.txt`                                 |

- CC BY 4.0 (Codicons, Font Awesome): attribution is given above; the glyphs were subset and converted (no other change);
  no endorsement by the licensors is implied.
- The Pomicons Reserved Font Name is not used: the font here is named "Symbols Nerd Font Mono" and contains only the glyphs.
- The MIT licence texts and copyright lines of Devicons, extraglyphs (Hack), Octicons, Seti-UI, Powerline Symbols,
  Font Awesome Extension and Powerline Extra are in `LICENSE-MIT-upstream-icon-sets.txt`.

## code-server (VS Code in the browser, "Open in VS Code")

- Not shipped inside neod. When the `vscode` feature is on and someone chooses "Open in VS Code > In neod (web)", the machine of
  the terminal session downloads one pinned release tarball from https://github.com/coder/code-server/releases (version and
  SHA-256 in `apps/server/src/vscode/pins.ts`) and unpacks it into the login user's home. neod never redistributes it.
- Licence: MIT, Copyright (c) 2019 Coder Technologies Inc. The licence text is inside the tarball, next to the program.
- code-server bundles Code - OSS (MIT, Microsoft Corporation) and other components with their own licences, listed in the
  release's `ThirdPartyNotices.txt`. Extensions come from Open VSX (https://open-vsx.org); neod does not use the Microsoft
  Visual Studio Marketplace, whose terms do not allow it for code-server.

## Plate editor components (notes app)

- Files: `apps/web/src/features/notes/editor/ui/*.tsx` and `apps/web/src/features/notes/editor/plugins/*-kit.tsx`, copied
  from the Plate playground template (https://github.com/udecode/plate-playground-template, the shadcn-registry
  components the Plate documentation installs) and adapted: restyled with neod's tokens, the AI parts removed, links,
  images and embeds restricted to what the panel's content security policy allows, accessibility fixes. `remote-cursors.tsx`
  and `editor/collab.ts` are written for neod and are not from the template. The editor itself runs on the Plate packages
  (`platejs`, `@platejs/*`), https://github.com/udecode/plate, installed from npm.
- Licence of the template: MIT, Copyright (c) Ziad Beyens, Dylan Schiemann, Joe Anderson, shadcn.
  Licence of Plate: MIT, Copyright (c) Ziad Beyens, Dylan Schiemann, Joe Anderson, Felix Feng.

  ```text
  The MIT License (MIT)

  Copyright (c) Ziad Beyens, Dylan Schiemann, Joe Anderson, shadcn

  Permission is hereby granted, free of charge, to any person obtaining a copy
  of this software and associated documentation files (the "Software"), to deal
  in the Software without restriction, including without limitation the rights
  to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
  copies of the Software, and to permit persons to whom the Software is
  furnished to do so, subject to the following conditions:

  The above copyright notice and this permission notice shall be included in
  all copies or substantial portions of the Software.

  THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
  IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
  FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
  AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
  LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
  OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
  THE SOFTWARE.
  ```

  The same text applies to Plate with the copyright line "Ziad Beyens, Dylan Schiemann, Joe Anderson, Felix Feng".

## Cloudflare speedtest (formulas and thresholds of the speed test)

- Not shipped as a package. neod's speed test (Activity › Speed) has its own TypeScript engine; it follows the measurement list, the
  finish rule, the 90th percentile reduction, the server time subtraction and the AIM score thresholds of `cloudflare/speedtest`
  (https://github.com/cloudflare/speedtest, `src/config/defaultConfig.ts`, `src/config/internalConfig.ts`,
  `src/Results/MeasurementCalculations.ts`, `src/Results/ScoresCalculations.ts`, `src/utils/numbers.ts`,
  `src/engines/BandwidthEngine/BandwidthEngine.ts`). The code is neod's own; the numbers and the method are taken from there.
  The test talks to Cloudflare's public speed test endpoints (speed.cloudflare.com), which are Cloudflare's service.
- Licence: MIT, Copyright (c) 2023 Cloudflare.

  ```
  MIT License

  Copyright (c) 2023 Cloudflare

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

## IEEE OUI registry (maker names of the Network app)

- File: `apps/server/src/lan/oui-data.ts`, generated by `scripts/gen-oui.ts` from the IEEE Registration Authority's MA-L list
  (https://standards-oui.ieee.org/oui/oui.csv): the first three bytes of a MAC address and the registered organisation name, names cut to
  40 characters.
- Use: the Network app shows the maker of a device ("Apple, Inc.") next to its address. The list is bundled; neod never downloads it.
- Terms: the registry is published by the IEEE Registration Authority for public use. Refresh with the command at the top of the script.

## Coolify template metadata (test data of the App Store)

- File: `packages/catalog/test-fixtures/coolify-headers.json`, the category and tags of the service templates of Coolify
  (https://github.com/coollabsio/coolify, `templates/compose`), 405 entries, used only by tests of the catalog converter.
- Licence: Apache License 2.0 (Coolify). The file is data derived from the template headers; Coolify's licence and copyright
  apply to it.

## Natural Earth land outline (the globe of the Network app)

- File: `apps/web/src/features/network/traffic/land-110m.ts`, the 110m land polygons of Natural Earth (https://www.naturalearthdata.com),
  simplified.
- Licence: public domain (Natural Earth's terms of use: no permission is needed, an attribution is welcome).

## SQLite vec1 (the vector index of Memory's search)

- In the release tarball: `app/native/vec1.so`, compiled by `install/release/build-vec1.sh` from `ext/vec1/vec1.c` of the
  SQLite 3.55.0 source release (https://sqlite.org), unchanged.
- Licence: public domain ("The author disclaims copyright to this source code", as in the file).

## SecLists (common passwords)

- File: `apps/server/src/auth/common-passwords.ts`, the entries of 12 characters and more from
  `Passwords/Common-Credentials/xato-net-10-million-passwords-100000.txt` of SecLists
  (https://github.com/danielmiessler/SecLists).
- Use: neod refuses these as a new password. The list is bundled; neod never downloads it.
- Licence: MIT, Copyright (c) 2018 Daniel Miessler. The licence text is at the top of the file.

## Claude Code (the chat view of terminal sessions)

- neod does not contain, download or redistribute Claude Code. The chat view reads the files Claude Code writes in the login
  user's `~/.claude` and installs a small plugin of its own (`apps/server/src/claude-view/plugin/`, under the licence of the
  rest of neod) on a machine with the `claude plugin` commands, only when you press Install in Settings.
- Test data: `apps/server/src/claude-view/fixtures/` imitates the file formats and the screens of Claude Code 2.1.348 to
  2.1.353. Most files are written by hand. `fixtures/versions/2.1.353.jsonl` is the transcript of one short run (a prompt and one
  command) with the ids and folder names replaced, and `fixtures/screens/*.txt` are screens of such runs with the path and
  version words replaced; they hold the interface texts of Claude Code as drawn on the screen and are used only to test the
  screen reader. No code of Claude Code is included.
- Claude and Claude Code are products and trademarks of Anthropic, PBC. neod is not affiliated with or endorsed by Anthropic.

## Emoji names (the ":" search in notes)

- Not copied into the repository: installed from npm (`@emoji-mart/data` in `apps/web/package.json`) and built into the web
  app, as a part of its own that is loaded when an emoji is first searched for. The pictures are the device's own.
- emoji-mart, https://github.com/missive/emoji-mart: MIT, Copyright (c) Missive. The MIT text is the one above under the
  Plate editor components, with this copyright line.

## KaTeX and Mermaid (formulas and diagrams in notes)

- Not copied into the repository: installed from npm (`katex`, `mermaid` in `apps/web/package.json`) and built into the web
  app, so they ship inside neod. KaTeX's fonts are part of that build. Both are loaded only when a page has a formula or a
  diagram, from the panel's own origin.
- KaTeX, https://github.com/KaTeX/KaTeX: MIT, Copyright (c) 2013-2020 Khan Academy and other contributors.
- Mermaid, https://github.com/mermaid-js/mermaid: MIT, Copyright (c) 2014 - 2026 Knut Sveidqvist. The MIT text is the one above
  under the Plate editor components, with these copyright lines.
- Mermaid's sankey diagram re-implements d3-sankey (https://github.com/d3/d3-sankey), used under the BSD 3-Clause License,
  Copyright 2015, Mike Bostock. Its full text is in `THIRD_PARTY_NOTICES` of the `mermaid` package and repeated here:

  ```text
  Redistribution and use in source and binary forms, with or without modification,
  are permitted provided that the following conditions are met:

  * Redistributions of source code must retain the above copyright notice, this
    list of conditions and the following disclaimer.

  * Redistributions in binary form must reproduce the above copyright notice,
    this list of conditions and the following disclaimer in the documentation
    and/or other materials provided with the distribution.

  * Neither the name of the author nor the names of contributors may be used to
    endorse or promote products derived from this software without specific prior
    written permission.

  THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND
  ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED
  WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
  DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT OWNER OR CONTRIBUTORS BE LIABLE FOR
  ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES
  (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES;
  LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON
  ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
  (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS
  SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
  ```

## Go runtime and standard library (the `neod` command)

The `neod` command (`apps/cli`, the files a computer fetches from neod) is built with Go and contains parts of its runtime
and standard library, under this licence and patent grant.

```
Copyright 2009 The Go Authors.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are
met:

   * Redistributions of source code must retain the above copyright
notice, this list of conditions and the following disclaimer.
   * Redistributions in binary form must reproduce the above
copyright notice, this list of conditions and the following disclaimer
in the documentation and/or other materials provided with the
distribution.
   * Neither the name of Google LLC nor the names of its
contributors may be used to endorse or promote products derived from
this software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS
"AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT
LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR
A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT
OWNER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,
SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT
LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE,
DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY
THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
(INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.

Additional IP Rights Grant (Patents)

"This implementation" means the copyrightable works distributed by
Google as part of the Go project.

Google hereby grants to You a perpetual, worldwide, non-exclusive,
no-charge, royalty-free, irrevocable (except as stated in this section)
patent license to make, have made, use, offer to sell, sell, import,
transfer and otherwise run, modify and propagate the contents of this
implementation of Go, where such license applies only to those patent
claims, both currently owned or controlled by Google and acquired in
the future, licensable by Google that are necessarily infringed by this
implementation of Go.  This grant does not include claims that would be
infringed only as a consequence of further modification of this
implementation.  If you or your agent or exclusive licensee institute or
order or agree to the institution of patent litigation against any
entity (including a cross-claim or counterclaim in a lawsuit) alleging
that this implementation of Go or any code incorporated within this
implementation of Go constitutes direct or contributory patent
infringement, or inducement of patent infringement, then any patent
rights granted to you under this License for this implementation of Go
shall terminate as of the date such litigation is filed.
```
