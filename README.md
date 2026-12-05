# SiliconLens (v0.4.0)

**Zero-upload Chrome Side Panel & local parser for semiconductor PDF datasheets.**  
Turn peripheral IC and MCU datasheets directly into width-aware **C register headers (`.h`)**, **ARM CMSIS-SVD (`.svd`)**, **KiCad 7/8 schematic symbols (`.kicad_sym`)**, **KiCad/Altium Pinout CSV**, and interactive **bidirectional hex bitfield calculations** — 100% locally in the browser with zero cloud upload.

- **Live Online Chip Calculators & KiCad/SVD Previews**: https://3444170875qqcom-blip.github.io/silicon-lens/

![SiliconLens Live Demo](demo/siliconlens_demo.gif)

## Why SiliconLens

- **Built for peripheral ICs without SVD**: Mainstream MCUs often ship official CMSIS-SVD files, while thousands of I2C/SPI sensors, PMICs, ADCs, and motor drivers (e.g., TI INA226, Bosch BME280) ship only as unstructured PDFs.
- **NDA-safe & deterministic**: Runs entirely offline on bundled Mozilla `pdfjs-dist` `(x, y)` glyph coordinate reconstruction — zero bytes leave your machine, and zero LLM bit-shift hallucinations.
- **Browser-native hardware workflow**: Auto-detects open PDF tabs, sniffs datasheet PDFs from DigiKey/TI/Mouser/ST product pages (`Parse / Sniff`), right-clicks any hex register value on GitHub or web logs to decode bitfields, and jumps directly to cited datasheet page numbers (`p.X`).

## Real Vendor Benchmarks (`npm test`)

Verified directly against 4 unmodified official vendor PDFs in [`samples/`](samples/):

| Vendor & Part | PDF Pages | Parse Time | Extracted Output |
| :--- | ---: | ---: | :--- |
| **Texas Instruments INA226** (16-bit I2C) | 41 | ~8 ms | 10/10 registers (`0x00`–`0xFF`, 0 false positives), 18 bitfields, 10 pins, valid `.svd` + `.kicad_sym`, verified `0x4127` decode |
| **Bosch Sensortec BME280** (8-bit I2C/SPI) | 60 | ~3 ms | 13 8-bit registers, `ctrl_meas (0xF4)` bitfields (`0x57` round-trip), 8 LGA pins, 16 specs |
| **Espressif ESP32-C3** (RISC-V MCU) | 78 | ~10 ms | 48 pins with inferred KiCad electrical types, 16 electrical limits |
| **Raspberry Pi RP2040** (Cortex-M0+ MCU) | 615 | ~73 ms | 1,399 registers (476 with full bitfield tables), 48 pins, 17 specs |

## Quick Start (Chrome Manifest V3 Extension)

1. Clone this repository.
2. Open Chrome and navigate to `chrome://extensions`.
3. Enable **Developer mode** (top right) and click **Load unpacked**.
4. Select the [`extension/`](extension/) folder.
5. Open any vendor datasheet PDF tab (or a DigiKey/TI/Mouser part page) and click the **SiliconLens** icon to open the Side Panel.

## Run Automated Tests & Static Chip Calculator Pages

```bash
npm install
npm test          # Runs 4-vendor parser, bitfield math, KiCad S-expression, and CMSIS-SVD regression tests
npm run build:seo # Generates standalone interactive HTML calculators & sitemap.xml in landing/
```

## Architecture

- [`extension/lib/parser.js`](extension/lib/parser.js) — Coordinate-aware PDF.js line reconstruction, multi-vendor register/bitfield/pinout/spec extractors.
- [`extension/lib/exporter.js`](extension/lib/exporter.js) — Bidirectional bitfield encoder/decoder, width-aware C headers, ARM CMSIS-SVD XML, KiCad 7/8 `.kicad_sym` (2.54 mm grid), Pinout CSV, and optional BYOK LLM context trimmer.
- [`extension/sidepanel.js`](extension/sidepanel.js) & [`extension/background.js`](extension/background.js) — MV3 Side Panel UI, 5-manual LRU cache, tab PDF auto-detection, webpage PDF sniffer, and right-click context menu hex decoder.
- [`scripts/build_seo_pages.mjs`](scripts/build_seo_pages.mjs) — Static generator turning any PDF in `samples/` into an interactive online chip calculator + KiCad/SVD preview page under [`landing/chips/`](landing/chips/).
- [`tests/test_real_datasheets.mjs`](tests/test_real_datasheets.mjs) — Automated end-to-end verification suite.

> **Note on test fixtures**: Public PDF datasheets in `samples/` remain copyright their respective semiconductor manufacturers and are included strictly for reproducible offline parser regression tests.

## License

[MIT](LICENSE)
