/**
 * Minimal ES2022 host-agnostic globals shared by Desktop Node and Browser Web Worker.
 * Avoids pulling Node-only types into the Universal VS Code extension build.
 */
declare function setTimeout(callback: (...args: unknown[]) => void, ms?: number): unknown;
declare function clearTimeout(id: unknown): void;
declare function btoa(data: string): string;
declare function atob(data: string): string;

declare class TextEncoder {
  encode(input?: string): Uint8Array;
}

declare class TextDecoder {
  decode(input?: ArrayBufferView | ArrayBuffer): string;
}
