---
name: siliconlens
description: CLI-first zero-upload local semiconductor PDF datasheet parser, exact bitfield hex decoder/differ (preserving reserved bits up to 32-bit), C/Rust/CMSIS-SVD/KiCad exporter, Saleae/Sigrok I2C/SPI disassembler, and KiCad .kicad_sch anti-smoke auditor. Zero persistent MCP overhead; optional stdio MCP included.
---

# SiliconLens Agent Skill (CLI-First, Zero Context Overhead)

Prefer calling the lightweight CLI directly so you spend **0 persistent context tokens**. Never guess register bit offsets, masks, pin numbers, or voltage limits from memory when a local PDF datasheet is available.

## CLI Commands (Recommended for Coding Agents)
```bash
# Decode a logic-analyzer hex reading against the PDF bitfields (JSON)
node bin/siliconlens.mjs <datasheet.pdf> --decode CONFIGURATION=0x4127

# Bit-by-bit diff between working vs failing board hex readings
node bin/siliconlens.mjs <datasheet.pdf> --diff CONFIGURATION=0x4127:0x4927

# Export C header, Rust no_std, ARM CMSIS-SVD, or 2.54 mm KiCad symbol
node bin/siliconlens.mjs <datasheet.pdf> --format header|rust|svd|kicad|csv --out <out>

# Disassemble Saleae/Sigrok I2C or SPI capture against PDF rules
node bin/siliconlens.mjs <datasheet.pdf> --trace <capture.csv> --bus i2c --addr 0x40 --format json

# Anti-smoke audit a KiCad .kicad_sch or .net against PDF electrical limits
node bin/siliconlens.mjs <datasheet.pdf> --audit-sch <board.kicad_sch> --ref U1 --format json
```

## Optional Stdio MCP (`bin/siliconlens-mcp.mjs`)
Exposes the same 7 deterministic tools (`parse_datasheet`, `decode_hex`, `diff_register_hex`, `export_artifact`, `list_pins`, `disassemble_bus_trace`, `audit_schematic`) over JSON-RPC 2.0 when an MCP host cannot run shell commands.
