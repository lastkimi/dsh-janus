import {
  type AttachmentPayloadInput,
  type ImmutableAttachmentHandle,
  JanusDshError,
  type Modality,
  type ModelModalityConfig,
  type VisionBypassAdmissionResult,
  type VisionRouteKind,
  type VisionSynthesisOutput,
} from "@janus-dsh/shared-types";
import { AttachmentHandleRegistry } from "./handle-registry.ts";

export interface BinaryMagicInfo {
  format: "PNG" | "JPEG" | "WEBP" | "PDF" | "UNKNOWN_BINARY";
  width?: number;
  height?: number;
  pdfVersion?: string;
}

export interface ExtractAsciiSpansOptions {
  minLength?: number;
  maxSpans?: number;
  maxSpanLength?: number;
}

export interface VisionSynthesisContext {
  windowId?: string;
}

export interface VisionSynthesisProvider {
  synthesize(
    handle: ImmutableAttachmentHandle,
    bytes: Uint8Array,
    context?: VisionSynthesisContext,
  ): Promise<VisionSynthesisOutput> | VisionSynthesisOutput;
}

export interface SidecarVisionProvider extends VisionSynthesisProvider {
  isHealthy(): Promise<boolean> | boolean;
}

export interface MockSidecarVisionProviderOptions {
  healthy?: boolean;
  shouldFail?: boolean;
  failureMessage?: string;
}

export interface AttachmentAdmissionGatewayOptions {
  registry?: AttachmentHandleRegistry;
  sidecarProvider?: SidecarVisionProvider;
  localOcrProvider?: VisionSynthesisProvider;
  nativeVisionProvider?: VisionSynthesisProvider;
}

const PNG_STRUCTURAL_CHUNKS = new Set([
  "IHDR",
  "IDAT",
  "IEND",
  "PLTE",
  "sRGB",
  "gAMA",
  "pHYs",
  "cHRM",
]);

function matchesAsciiAt(bytes: Uint8Array, offset: number, ascii: string): boolean {
  if (offset < 0 || offset + ascii.length > bytes.byteLength) {
    return false;
  }
  for (let i = 0; i < ascii.length; i++) {
    if ((bytes[offset + i] ?? -1) !== ascii.charCodeAt(i)) {
      return false;
    }
  }
  return true;
}

export function inspectBinaryMagicHeader(bytes: Uint8Array): BinaryMagicInfo {
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes.byteLength >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    let width: number | undefined;
    let height: number | undefined;
    if (bytes.byteLength >= 24 && matchesAsciiAt(bytes, 12, "IHDR")) {
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const parsedW = view.getUint32(16, false);
      const parsedH = view.getUint32(20, false);
      if (parsedW > 0 && parsedH > 0) {
        width = parsedW;
        height = parsedH;
      }
    }
    return { format: "PNG", width, height };
  }

  // JPEG: FF D8 FF
  if (
    bytes.byteLength >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  ) {
    return { format: "JPEG" };
  }

  // WEBP: RIFF....WEBP
  if (
    bytes.byteLength >= 12 &&
    matchesAsciiAt(bytes, 0, "RIFF") &&
    matchesAsciiAt(bytes, 8, "WEBP")
  ) {
    return { format: "WEBP" };
  }

  // PDF: %PDF-
  if (bytes.byteLength >= 5 && matchesAsciiAt(bytes, 0, "%PDF-")) {
    let version = "";
    for (let i = 5; i < Math.min(bytes.byteLength, 13); i++) {
      const b = bytes[i] ?? 0;
      if (b === 0x0a || b === 0x0d || b === 0x20) {
        break;
      }
      if (b >= 0x21 && b <= 0x7e) {
        version += String.fromCharCode(b);
      } else {
        break;
      }
    }
    return {
      format: "PDF",
      ...(version.length > 0 ? { pdfVersion: version } : {}),
    };
  }

  return { format: "UNKNOWN_BINARY" };
}

export function extractPrintableAsciiSpans(
  bytes: Uint8Array,
  options?: ExtractAsciiSpansOptions,
): string[] {
  const minLength = options?.minLength ?? 4;
  const maxSpans = options?.maxSpans ?? 64;
  const maxSpanLength = options?.maxSpanLength ?? 256;

  const spans: string[] = [];
  const seen = new Set<string>();
  let currentChars: number[] = [];

  const flushRun = (): void => {
    if (currentChars.length === 0) {
      return;
    }
    const raw = String.fromCharCode(...currentChars).trim();
    currentChars = [];
    if (raw.length < minLength) {
      return;
    }
    if (PNG_STRUCTURAL_CHUNKS.has(raw)) {
      return;
    }
    if (!seen.has(raw) && spans.length < maxSpans) {
      seen.add(raw);
      spans.push(raw);
    }
  };

  for (let i = 0; i < bytes.byteLength; i++) {
    const b = bytes[i] ?? 0;
    if (b >= 0x20 && b <= 0x7e) {
      if (currentChars.length < maxSpanLength) {
        currentChars.push(b);
      }
    } else {
      flushRun();
      if (spans.length >= maxSpans) {
        break;
      }
    }
  }
  flushRun();

  return spans;
}

function deriveDetectedElements(
  handle: ImmutableAttachmentHandle,
  magic: BinaryMagicInfo,
  extractedText: string[],
  tokenPrefix: string,
  context?: VisionSynthesisContext,
): VisionSynthesisOutput["detectedElements"] {
  const elements: VisionSynthesisOutput["detectedElements"] = [];
  const baseWidth = Math.min(Math.max(magic.width ?? 800, 160), 1920);
  const baseHeight = Math.min(Math.max(magic.height ?? 600, 120), 1080);

  if (handle.source === "empty_ax_canvas" || context?.windowId !== undefined) {
    const primaryLabel =
      extractedText.find((line) => !line.startsWith("%PDF-")) ??
      `Canvas Primary Action (${context?.windowId ?? handle.filename})`;
    elements.push({
      suggestedToken: `${tokenPrefix}_canvas_primary`,
      role: "button",
      label: primaryLabel,
      bounds: {
        x: Math.round(baseWidth * 0.08),
        y: Math.round(baseHeight * 0.12),
        width: 180,
        height: 40,
      },
    });
    elements.push({
      suggestedToken: `${tokenPrefix}_canvas_input`,
      role: "textbox",
      label: `Canvas Input (${context?.windowId ?? handle.filename})`,
      bounds: {
        x: Math.round(baseWidth * 0.08),
        y: Math.round(baseHeight * 0.28),
        width: 260,
        height: 36,
      },
    });
    return elements;
  }

  if (handle.mimeType !== "application/pdf" && extractedText.length > 0) {
    elements.push({
      suggestedToken: `${tokenPrefix}_region_0`,
      role: "region",
      label: extractedText[0]!,
      bounds: { x: 16, y: 16, width: Math.min(320, baseWidth), height: 48 },
    });
  }

  return elements;
}

function requiredModalityForMime(mimeType: AttachmentPayloadInput["mimeType"]): Modality {
  if (mimeType === "application/pdf") {
    return "pdf";
  }
  return "image";
}

function buildInjectedTextPromptBlock(
  handle: ImmutableAttachmentHandle,
  route: VisionRouteKind,
  trappedTextDefault: boolean,
  modelConfig: ModelModalityConfig,
  synthesis: VisionSynthesisOutput,
): string {
  const lines = [
    `[JANUS_ATTACHMENT handle=${handle.handleId} filename=${JSON.stringify(handle.filename)} mime=${handle.mimeType} bytes=${handle.byteLength} sha256=${handle.sha256.slice(0, 12)} route=${route} model=${modelConfig.modelId} adapter=${modelConfig.adapter} trappedTextDefault=${String(trappedTextDefault)}]`,
    `Summary: ${synthesis.summary}`,
    `ExtractedText: ${synthesis.extractedText.length > 0 ? synthesis.extractedText.join(" | ") : "(none)"}`,
    `DetectedElements: ${
      synthesis.detectedElements.length > 0
        ? synthesis.detectedElements
            .map(
              (el) =>
                `${el.suggestedToken}(${el.role}:${JSON.stringify(el.label)}@${el.bounds.x},${el.bounds.y},${el.bounds.width}x${el.bounds.height})`,
            )
            .join("; ")
        : "(none)"
    }`,
  ];
  return lines.join("\n");
}

export class MockSidecarVisionProvider implements SidecarVisionProvider {
  private healthy: boolean;
  private shouldFail: boolean;
  private failureMessage: string;

  constructor(options?: MockSidecarVisionProviderOptions) {
    this.healthy = options?.healthy ?? true;
    this.shouldFail = options?.shouldFail ?? false;
    this.failureMessage =
      options?.failureMessage ?? "Sidecar Vision MCP provider failed";
  }

  setHealthy(healthy: boolean): void {
    this.healthy = healthy;
  }

  setShouldFail(shouldFail: boolean, failureMessage?: string): void {
    this.shouldFail = shouldFail;
    if (failureMessage !== undefined) {
      this.failureMessage = failureMessage;
    }
  }

  isHealthy(): boolean {
    return this.healthy;
  }

  synthesize(
    handle: ImmutableAttachmentHandle,
    bytes: Uint8Array,
    context?: VisionSynthesisContext,
  ): VisionSynthesisOutput {
    if (!this.healthy || this.shouldFail) {
      throw new JanusDshError(
        "SIDECAR_VISION_UNAVAILABLE",
        this.failureMessage,
        { handleId: handle.handleId, healthy: this.healthy },
      );
    }

    const magic = inspectBinaryMagicHeader(bytes);
    const extractedText = extractPrintableAsciiSpans(bytes);
    const dimTag =
      magic.width !== undefined && magic.height !== undefined
        ? ` ${magic.width}x${magic.height}`
        : "";
    const windowTag = context?.windowId ? ` for window "${context.windowId}"` : "";

    return {
      provider: "sidecar_vision_mcp",
      summary: `Sidecar Vision MCP analyzed ${magic.format}${dimTag} "${handle.filename}" (${handle.byteLength} bytes)${windowTag}.`,
      extractedText,
      detectedElements: deriveDetectedElements(
        handle,
        magic,
        extractedText,
        "el_sidecar",
        context,
      ),
    };
  }
}

export class LocalOcrFallbackProvider implements VisionSynthesisProvider {
  synthesize(
    handle: ImmutableAttachmentHandle,
    bytes: Uint8Array,
    context?: VisionSynthesisContext,
  ): VisionSynthesisOutput {
    const magic = inspectBinaryMagicHeader(bytes);
    const extractedText = extractPrintableAsciiSpans(bytes);
    const dimTag =
      magic.width !== undefined && magic.height !== undefined
        ? ` ${magic.width}x${magic.height}`
        : "";
    const pdfTag = magic.pdfVersion ? ` v${magic.pdfVersion}` : "";
    const windowTag = context?.windowId ? ` on window "${context.windowId}"` : "";

    return {
      provider: "local_ocr_fallback",
      summary: `Local OCR fallback inspected ${magic.format}${pdfTag}${dimTag} "${handle.filename}" (${handle.byteLength} bytes, ${extractedText.length} ASCII spans)${windowTag}.`,
      extractedText,
      detectedElements: deriveDetectedElements(
        handle,
        magic,
        extractedText,
        "el_ocr",
        context,
      ),
    };
  }
}

class DefaultNativeVisionProvider implements VisionSynthesisProvider {
  synthesize(
    handle: ImmutableAttachmentHandle,
    bytes: Uint8Array,
    context?: VisionSynthesisContext,
  ): VisionSynthesisOutput {
    const magic = inspectBinaryMagicHeader(bytes);
    const extractedText = extractPrintableAsciiSpans(bytes);
    const windowTag = context?.windowId ? ` for window "${context.windowId}"` : "";

    return {
      provider: "native_vision",
      summary: `Native model modality pass-through for ${magic.format} "${handle.filename}" (${handle.byteLength} bytes)${windowTag}.`,
      extractedText,
      detectedElements: deriveDetectedElements(
        handle,
        magic,
        extractedText,
        "el_native",
        context,
      ),
    };
  }
}

export class AttachmentAdmissionGateway {
  readonly registry: AttachmentHandleRegistry;
  private readonly sidecarProvider: SidecarVisionProvider;
  private readonly localOcrProvider: VisionSynthesisProvider;
  private readonly nativeVisionProvider: VisionSynthesisProvider;

  constructor(options?: AttachmentAdmissionGatewayOptions) {
    this.registry = options?.registry ?? new AttachmentHandleRegistry();
    this.sidecarProvider =
      options?.sidecarProvider ?? new MockSidecarVisionProvider();
    this.localOcrProvider =
      options?.localOcrProvider ?? new LocalOcrFallbackProvider();
    this.nativeVisionProvider =
      options?.nativeVisionProvider ?? new DefaultNativeVisionProvider();
  }

  async admit(
    input: AttachmentPayloadInput,
    modelConfig: ModelModalityConfig,
  ): Promise<VisionBypassAdmissionResult> {
    const handle = this.registry.register(input);
    const verifiedBytes = this.registry.readVerifiedBytes(handle.handleId);

    const hasExplicitModalities =
      Array.isArray(modelConfig.inputModalities) &&
      modelConfig.inputModalities.length > 0;
    const trappedTextDefault = !hasExplicitModalities;
    const effectiveModalities: Modality[] = hasExplicitModalities
      ? [...modelConfig.inputModalities]
      : ["text"];

    const requiredModality = requiredModalityForMime(handle.mimeType);
    const context: VisionSynthesisContext =
      input.windowId !== undefined ? { windowId: input.windowId } : {};

    let route: VisionRouteKind;
    let synthesis: VisionSynthesisOutput;

    if (effectiveModalities.includes(requiredModality)) {
      route = "PASS_THROUGH_NATIVE_VISION";
      synthesis = await this.nativeVisionProvider.synthesize(
        handle,
        verifiedBytes,
        context,
      );
    } else {
      let sidecarSynthesis: VisionSynthesisOutput | null = null;
      try {
        const healthy = await this.sidecarProvider.isHealthy();
        if (healthy) {
          sidecarSynthesis = await this.sidecarProvider.synthesize(
            handle,
            verifiedBytes,
            context,
          );
        }
      } catch {
        sidecarSynthesis = null;
      }

      if (sidecarSynthesis !== null) {
        route = "SIDECAR_VISION_MCP";
        synthesis = sidecarSynthesis;
      } else {
        route = "LOCAL_OCR_FALLBACK";
        synthesis = await this.localOcrProvider.synthesize(
          handle,
          verifiedBytes,
          context,
        );
      }
    }

    const injectedTextPromptBlock = buildInjectedTextPromptBlock(
      handle,
      route,
      trappedTextDefault,
      modelConfig,
      synthesis,
    );

    return {
      admitted: true,
      route,
      trappedTextDefault,
      handle,
      synthesis,
      injectedTextPromptBlock,
    };
  }

  async admitEmptyAxCanvas(
    windowId: string,
    canvasPngBytes: Uint8Array,
    modelConfig: ModelModalityConfig,
  ): Promise<VisionBypassAdmissionResult> {
    const safeWindowId = windowId.trim() || "unknown-window";
    return this.admit(
      {
        filename: `canvas-${safeWindowId}.png`,
        mimeType: "image/png",
        bytes: canvasPngBytes,
        source: "empty_ax_canvas",
        windowId: safeWindowId,
      },
      modelConfig,
    );
  }
}
