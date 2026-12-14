# SiliconLens (v0.6.1)

[![CI — Multi-Vendor Datasheet Regression Suite](https://github.com/3444170875qqcom-blip/silicon-lens/actions/workflows/ci.yml/badge.svg)](https://github.com/3444170875qqcom-blip/silicon-lens/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

**Zero-upload Browser Extension (Chrome / Edge / Firefox), CLI & Live Web PDF Playground for semiconductor datasheets.**  
Turn peripheral IC and MCU PDFs directly into width-aware **C register headers (`.h`)**, zero-dependency **Rust `#![no_std]` bitfield modules (`.rs`)**, **ARM CMSIS-SVD (`.svd`)**, **KiCad 7/8 schematic symbols (`.kicad_sym`)**, **KiCad/Altium Pinout CSV**, interactive **bidirectional hex bitfield calculations**, and **before/after register hex-dump diffs** — 100% locally with zero cloud upload.

- **Zero-Install Live PDF Playground (Drop Any PDF in Browser)**: https://3444170875qqcom-blip.github.io/silicon-lens/playground.html
- **Live Online Chip Calculators (12 Chips, 10 Vendors)**: https://3444170875qqcom-blip.github.io/silicon-lens/
- **Direct Extension Downloads (Chrome/Edge & Firefox ZIPs)**: https://github.com/3444170875qqcom-blip/silicon-lens/releases/latest
- **Demo Video (92s)**: https://youtu.be/2lfaJVnIv8s

![SiliconLens Live Demo](demo/siliconlens_demo.gif)

## Why SiliconLens

- **Built for peripheral ICs without SVD**: Mainstream MCUs often ship official CMSIS-SVD files, while thousands of I2C/SPI sensors, PMICs, ADCs, and motor drivers (e.g., TI INA226, Bosch BME280) ship only as unstructured PDFs.
- **NDA-safe & deterministic**: Runs entirely offline on bundled Mozilla `pdfjs-dist` `(x, y)` glyph coordinate reconstruction — zero bytes leave your machine, and zero LLM bit-shift hallucinations.
- **Chrome side panel**: invoke the extension on the source tab, then use Parse / Sniff to request access to the selected PDF origin only. Open PDF and local drops work offline. Right-click hex values and choose the target register when ambiguous. Copy Clean AI Context uses the clipboard only.
- **Engineering exports**: C, Rust and SVD omit unknown offsets and report counts. Missing SVD base addresses are flagged, not set to zero. Supply them before importing the draft. Review all extracted values against the original PDF.

## Real Vendor Benchmarks (`npm test` — 10 Vendors, 12 Official PDFs)

Verified directly in CI against 12 unmodified official vendor PDFs in [`samples/`](samples/):

| Vendor & Part | PDF Pages | Parse Time | Extracted Output |
| :--- | ---: | ---: | :--- |
| **Texas Instruments INA226** (16-bit I2C) | 41 | ~8 ms | 10/10 registers (`0x00`–`0xFF`, 0 false positives), 18 bitfields, 10 pins, valid `.svd` + `.kicad_sym`, verified `0x4127` decode |
| **Texas Instruments ADS1115** (16-bit I2C ADC) | 57 | ~10 ms | 4/4 registers (`CONFIG 0x01`, `0x8583` verified decode across all 9 bitfields) |
| **Texas Instruments INA219** (16-bit Current) | 38 | ~5 ms | 6/6 registers (`CONFIGURATION 0x00`, `0x399F` verified decode across 6 bitfields), 7 pins |
| **Bosch Sensortec BME280** (8-bit I2C/SPI) | 60 | ~3 ms | 13 8-bit registers, `ctrl_meas (0xF4)` bitfields (`0x57` round-trip), 8 LGA pins, 16 specs |
| **Analog Devices ADXL345** (8-bit MEMS Accel) | 36 | ~4 ms | 30/30 registers, 8 full bitfield tables (`DATA_FORMAT 0x31`, `POWER_CTL 0x2D`, `INT_ENABLE`), verified `0x0B` decode |
| **Microchip MCP23017** (16-bit I2C GPIO) | 42 | ~5 ms | 21/21 registers (all 21 with full 8-bit bitfield maps including `IOCON`), 28 pins |
| **NXP PCA9685** (16-Ch 12-bit PWM) | 52 | ~6 ms | 75/75 registers, exact 8/8 `MODE1 (0x00)` bitfields (`0x21` verified decode), 27 pins |
| **TDK / InvenSense MPU-6050** (6-Axis IMU) | 47 | ~13 ms | 78 registers (74 with bitfields including `PWR_MGMT_1 0x6B`, `GYRO_CONFIG`, `ACCEL_CONFIG`), verified `0x01` decode |
| **Nordic Semiconductor nRF24L01+** (2.4 GHz RF) | 78 | ~11 ms | Full SPI register map (`CONFIG 0x00` 7/7 bitfields, `EN_AA`, `RF_SETUP`, `STATUS`), verified `0x0E` decode, 10 pins |
| **Maxim Integrated DS3231** (Precision I2C RTC) | 20 | ~4 ms | 13 registers, exact 8/8 `CONTROL (0x0E)` & 5/5 `CONTROL_STATUS (0x0F)` bitfields, verified `0x1C` decode |
| **Espressif ESP32-C3** (RISC-V MCU) | 78 | ~10 ms | 46+ pins with inferred KiCad electrical types, 16 electrical limits |
| **Raspberry Pi RP2040** (Cortex-M0+ MCU) | 615 | ~73 ms | 1,399 registers (476 with full bitfield tables), 48 pins, 17 specs |

## Command-Line Interface (`bin/siliconlens.mjs`)

```bash
npm install
node bin/siliconlens.mjs samples/ti_ina226.pdf --decode CONFIGURATION=0x4127
node bin/siliconlens.mjs samples/ti_ina226.pdf --diff CONFIGURATION=0x4127:0x4927
node bin/siliconlens.mjs samples/ti_ina226.pdf --format rust --out ina226_regs.rs
node bin/siliconlens.mjs samples/ti_ina226.pdf --format svd --out ina226.svd
node bin/siliconlens.mjs samples/microchip_mcp23017.pdf --format kicad --out mcp23017.kicad_sym
node bin/siliconlens.mjs samples/invensense_mpu6050.pdf --format header --out mpu6050_regs.h
```

## Local MCP Server

With Node 24 and the project dependencies installed, configure your MCP client to launch
`node /absolute/path/to/silicon-lens/bin/siliconlens-mcp.mjs` over stdio. The npm bin is
`siliconlens-mcp`. The server reads local PDFs and makes zero outbound requests.
Use absolute `pdfPath` values or paths relative to the client's working directory.

| Tool | Arguments beyond `pdfPath` | Result |
|---|---|---|
| `parse_datasheet` | | Metadata, register/pin/spec counts, and top registers and pins |
| `decode_hex` | `registerName`, `hexValue` | Named bit ranges and values, plus a C macro assignment |
| `export_artifact` | `format` | Artifact text in `c-header`, `rust`, `svd`, `kicad`, or `kicad-csv` format |
| `list_pins` | | Pin table with KiCad electrical types and datasheet page numbers |
| `disassemble_bus_trace` | Exactly one of `traceText` or `tracePath`, plus optional `bus`, `deviceAddress`, `endian` | Decoded transactions, bitfields, datasheet pages, and structured anomalies |
| `audit_schematic` | Exactly one of `schematicText` or `schematicPath`, plus optional `ref` | Schematic status, per-pin connections, voltage limits, and findings with PDF pages |

Try `decode_hex` with `samples/ti_ina226.pdf`, `CONFIGURATION`, and `0x4127`.

## Bus Trace Disassembler

Use a local datasheet to decode Saleae Logic 2 I2C/SPI CSV, packetized Sigrok-style
SPI CSV, or compact hex logs. Results cite the PDF page and flag read-only writes,
reserved bits, width mismatches, I2C NACKs, and unknown register offsets.

```bash
node bin/siliconlens.mjs samples/ti_ina226.pdf --trace samples/traces/ina226_saleae_i2c.csv --bus i2c --addr 0x40
node bin/siliconlens.mjs samples/bosch_bme280.pdf --trace samples/traces/bme280_spi_init.csv --format json
```

The CLI defaults to Markdown and big-endian values. Use `--endian le` for
little-endian payloads. MCP accepts the same options and either capture text
or a local file path. In the [Playground](landing/playground.html), open
**Bus Trace (I2C/SPI)** and select a bundled sample, or load a local PDF and
drop or paste your own trace. The Playground serves its bundled samples from
the same origin and processes your files in the browser.

The [sample traces](samples/traces/) are reproducible fixtures in analyzer
export formats. The INA226 fixture preserves the documented reset bit pattern
in `0x4127` and sets the previously clear bit 13 in `0x6127` to demonstrate the
reserved-bit finding. An I2C controller's final read-byte NACK is treated as
normal when the CSV shows a transaction boundary. SPI CSV uses the first MOSI
byte as the register command with bit 7 as the read flag. The JavaScript API
accepts a different `spiReadMask` when the device uses another flag bit.
Each payload is checked against the addressed register's width. Undocumented
bits are checked when the PDF supplies a field map, with evidence from the
extracted reset value taken into account.

## Schematic Audit (KiCad)

Compare a KiCad 7/8 schematic or S-expression `.net` export with a local PDF.
The audit checks supply and I/O over-voltage, I2C pull-ups, supply decoupling,
shorts and output conflicts, and floating critical pins.

```bash
node bin/siliconlens.mjs samples/bosch_bme280.pdf --audit-sch samples/schematics/bme280_smoke_board.kicad_sch --ref U1
node bin/siliconlens.mjs samples/ti_ina226.pdf --audit-sch samples/schematics/ina226_clean_board.kicad_sch --format json
```

Markdown is the default. In the [Playground](landing/playground.html), open
**Schematic Audit (KiCad)** and select a bundled board, or load a local PDF
and drop or paste a schematic. Use a KiCad netlist export for connectivity
across multiple sheet files. Local inputs stay on your device.

## Quick Start (Chrome Manifest V3 Extension)

1. Clone this repository.
2. Open Chrome and navigate to `chrome://extensions`.
3. Enable **Developer mode** (top right) and click **Load unpacked**.
4. Select the [`extension/`](extension/) folder.
5. Open any vendor datasheet PDF tab (or a DigiKey/TI/Mouser part page) and click the **SiliconLens** icon to open the Side Panel.

Build the Chrome ZIP with `npm run build:chrome` (Python 3.9+). For browser smoke tests, install Playwright and its Chromium browser in your test environment, extract the ZIP, then run `node tests/smoke_extension.cjs <extracted-folder>`. Set `SL_SCREENSHOTS=1` to refresh store captures.

## Run Automated Tests & Static Chip Calculator Pages

```bash
npm install
npm test          # Runs the 12 real PDFs, exporter, trace, schematic, CLI, and MCP checks
npm run build:seo # Generates standalone interactive HTML calculators & sitemap.xml in landing/
```

## Architecture

- [`extension/lib/parser.js`](extension/lib/parser.js) — Coordinate-aware PDF.js line reconstruction, multi-vendor register/bitfield/pinout/spec extractors.
- [`extension/lib/exporter.js`](extension/lib/exporter.js) — Bidirectional bitfield encoder/decoder, width-aware C headers, ARM CMSIS-SVD XML, KiCad 7/8 `.kicad_sym` (2.54 mm grid), Pinout CSV, and local clipboard context formatter.
- [`extension/sidepanel.js`](extension/sidepanel.js) & [`extension/background.js`](extension/background.js) — MV3 Side Panel UI, 5-manual LRU cache, tab PDF auto-detection, webpage PDF sniffer, and right-click context menu hex decoder.
- [`scripts/build_seo_pages.mjs`](scripts/build_seo_pages.mjs) — Static generator turning any PDF in `samples/` into an interactive online chip calculator + KiCad/SVD preview page under [`landing/chips/`](landing/chips/).
- [`tests/test_real_datasheets.mjs`](tests/test_real_datasheets.mjs) — Automated end-to-end verification suite.

> **Note on test fixtures**: Public PDF datasheets in `samples/` remain copyright their respective semiconductor manufacturers and are included strictly for reproducible offline parser regression tests.

## License

[MIT](LICENSE)
