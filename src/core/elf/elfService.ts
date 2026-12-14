import {
  AresOriginalType,
  type AresOriginalTypeValue,
  type ElfMetadata,
  type ElfRawSymbol,
  type ElfSymbol,
} from '../types';

export interface ParsedElfBundle {
  symbols: ElfSymbol[];
  metadata: ElfMetadata;
}

/**
 * Maps DWARF / ELF raw symbol type & byte size into AresPlot protocol type and concise display badge.
 */
export function augmentElfSymbol(raw: ElfRawSymbol): ElfSymbol {
  const typeLower = (raw.type_name || '').toLowerCase().trim();
  const size = Number(raw.size) || 0;
  const address = Number(raw.address) >>> 0;
  const addressHex = `0x${address.toString(16).toUpperCase().padStart(8, '0')}`;

  let displayType = 'unk';
  let protocolType: AresOriginalTypeValue | null = null;

  if (typeLower.includes('*') || typeLower === 'pointer' || typeLower === 'reference') {
    displayType = size === 8 ? 'ptr64' : 'ptr32';
    protocolType = size <= 4 ? AresOriginalType.UINT32 : null;
  } else if (typeLower.includes('float') || typeLower === 'f32') {
    displayType = 'f32';
    protocolType = AresOriginalType.FLOAT32;
  } else if (typeLower.includes('double') || typeLower === 'f64') {
    displayType = 'f64';
    protocolType = AresOriginalType.FLOAT64;
  } else if (typeLower.includes('bool') || typeLower === '_bool') {
    displayType = 'bool';
    protocolType = AresOriginalType.BOOL;
  } else {
    const isUnsigned =
      typeLower.includes('unsigned') ||
      /^u(int)?(8|16|32|64)(_t)?$/.test(typeLower) ||
      typeLower === 'uchar' ||
      typeLower === 'ushort' ||
      typeLower === 'ulong' ||
      typeLower === 'size_t';
    const isSigned =
      !isUnsigned &&
      (typeLower.includes('int') ||
        typeLower.includes('short') ||
        typeLower.includes('long') ||
        typeLower === 'signed char' ||
        /^i(8|16|32|64)(_t)?$/.test(typeLower));

    switch (size) {
      case 1:
        displayType = isSigned ? 'i8' : 'u8';
        protocolType = isSigned ? AresOriginalType.INT8 : AresOriginalType.UINT8;
        break;
      case 2:
        displayType = isSigned ? 'i16' : 'u16';
        protocolType = isSigned ? AresOriginalType.INT16 : AresOriginalType.UINT16;
        break;
      case 4:
        displayType = isSigned ? 'i32' : 'u32';
        protocolType = isSigned ? AresOriginalType.INT32 : AresOriginalType.UINT32;
        break;
      case 8:
        displayType = isSigned ? 'i64' : 'u64';
        protocolType = isSigned ? AresOriginalType.INT32 : AresOriginalType.UINT32;
        break;
      default:
        displayType = size > 0 ? `b${size}` : 'unk';
        protocolType = null;
        break;
    }
  }

  return {
    ...raw,
    address,
    size,
    displayType,
    protocolType,
    addressHex,
  };
}

export function attachDisambiguationLabels(symbols: ElfSymbol[]): ElfSymbol[] {
  const counts = new Map<string, number>();
  for (const s of symbols) {
    counts.set(s.name, (counts.get(s.name) || 0) + 1);
  }
  return symbols.map((s) => {
    if ((counts.get(s.name) || 0) <= 1) return s;
    const shortFile = s.file_name ? s.file_name.split(/[/\\]/).pop() : undefined;
    const label =
      shortFile && s.line_number
        ? `${shortFile}:${s.line_number}`
        : shortFile
          ? shortFile
          : s.addressHex;
    return { ...s, disambiguationLabel: label };
  });
}

export interface SymbolSearchOptions {
  query: string;
  limit?: number;
  onlyMonitorable?: boolean;
  useRegex?: boolean;
}

export function filterElfSymbols(
  symbols: ReadonlyArray<ElfSymbol>,
  options: SymbolSearchOptions
): ElfSymbol[] {
  const limit = options.limit ?? 100;
  const trimmed = options.query.trim();
  const onlyMonitorable = options.onlyMonitorable ?? false;

  let regex: RegExp | null = null;
  if (options.useRegex && trimmed) {
    try {
      regex = new RegExp(trimmed, 'i');
    } catch {
      regex = null;
    }
  }

  const lower = trimmed.toLowerCase();
  const exactMatches: ElfSymbol[] = [];
  const prefixMatches: ElfSymbol[] = [];
  const substringMatches: ElfSymbol[] = [];

  for (let i = 0; i < symbols.length; i++) {
    const sym = symbols[i];
    if (onlyMonitorable && sym.protocolType === null) continue;

    if (!trimmed) {
      substringMatches.push(sym);
      if (substringMatches.length >= limit) break;
      continue;
    }

    if (regex) {
      if (regex.test(sym.name) || regex.test(sym.addressHex)) {
        substringMatches.push(sym);
      }
    } else {
      const nameLower = sym.name.toLowerCase();
      if (nameLower === lower || sym.addressHex.toLowerCase() === lower) {
        exactMatches.push(sym);
      } else if (nameLower.startsWith(lower)) {
        prefixMatches.push(sym);
      } else if (nameLower.includes(lower)) {
        substringMatches.push(sym);
      }
    }

    if (exactMatches.length + prefixMatches.length + substringMatches.length >= limit * 3) {
      break;
    }
  }

  return [...exactMatches, ...prefixMatches, ...substringMatches].slice(0, limit);
}

type WasmBindings = {
  default: (
    input?:
      | RequestInfo
      | URL
      | Response
      | BufferSource
      | WebAssembly.Module
      | { module_or_path?: RequestInfo | URL | Response | BufferSource | WebAssembly.Module }
  ) => Promise<unknown>;
  analyze_elf_recursively: (bytes: Uint8Array) => ElfRawSymbol[];
  analyze_elf_metadata: (bytes: Uint8Array) => ElfMetadata;
};

let wasmReadyPromise: Promise<WasmBindings> | null = null;

async function getWasmBindings(): Promise<WasmBindings> {
  if (!wasmReadyPromise) {
    wasmReadyPromise = (async () => {
      const mod = (await import('../../wasm/elf_analyzer_pkg/elf_analyzer_wasm.js')) as unknown as WasmBindings;
      try {
        await mod.default();
      } catch (fetchErr) {
        // Fallback for Node.js / Vitest jsdom where relative Wasm fetch is unavailable
        const nodeFsSpec = 'node:fs/promises';
        const nodePathSpec = 'node:path';
        const fsMod = (await import(/* @vite-ignore */ nodeFsSpec)) as {
          readFile: (p: string) => Promise<Uint8Array>;
        };
        const pathMod = (await import(/* @vite-ignore */ nodePathSpec)) as {
          resolve: (...parts: string[]) => string;
        };
        const wasmPath = pathMod.resolve(
          process.cwd(),
          'src/wasm/elf_analyzer_pkg/elf_analyzer_wasm_bg.wasm'
        );
        const wasmBytes = await fsMod.readFile(wasmPath);
        await mod.default({ module_or_path: wasmBytes });
        void fetchErr;
      }
      return mod;
    })().catch((err) => {
      wasmReadyPromise = null;
      throw err;
    });
  }
  return wasmReadyPromise;
}

export async function parseElfBinary(elfBytes: Uint8Array): Promise<ParsedElfBundle> {
  const wasm = await getWasmBindings();
  const rawSymbols = wasm.analyze_elf_recursively(elfBytes) || [];
  const metadata = wasm.analyze_elf_metadata(elfBytes);
  const augmented = attachDisambiguationLabels(rawSymbols.map(augmentElfSymbol));
  return {
    symbols: augmented,
    metadata: {
      architecture: metadata.architecture,
      is_little_endian: Boolean(metadata.is_little_endian),
      entry_point: Number(metadata.entry_point),
      has_dwarf: Boolean(metadata.has_dwarf),
      rtt_symbol_address:
        metadata.rtt_symbol_address !== null && metadata.rtt_symbol_address !== undefined
          ? Number(metadata.rtt_symbol_address)
          : null,
      rtt_symbol_size:
        metadata.rtt_symbol_size !== null && metadata.rtt_symbol_size !== undefined
          ? Number(metadata.rtt_symbol_size)
          : null,
      ram_regions: (metadata.ram_regions || []).map((r) => ({
        name: r.name,
        address: Number(r.address),
        size: Number(r.size),
      })),
    },
  };
}
