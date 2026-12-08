import * as crypto from "node:crypto";
import { describe, expect, test } from "bun:test";
import {
  type AttachmentPayloadInput,
  JanusDshError,
  type ModelModalityConfig,
} from "@janus-dsh/shared-types";
import {
  AttachmentAdmissionGateway,
  AttachmentHandleRegistry,
  DEFAULT_MAX_ATTACHMENT_BYTES,
  extractPrintableAsciiSpans,
  inspectBinaryMagicHeader,
  LocalOcrFallbackProvider,
  MockSidecarVisionProvider,
} from "../src/index.ts";

function makeSyntheticPng(width: number, height: number, embeddedText?: string): Uint8Array {
  const header = new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, // PNG signature
    0x00, 0x00, 0x00, 0x0d, // IHDR length
    0x49, 0x48, 0x44, 0x52, // "IHDR"
    0, 0, 0, 0, // width
    0, 0, 0, 0, // height
    0x08, 0x06, 0x00, 0x00, 0x00, // bit depth, color, etc.
  ]);
  const view = new DataView(header.buffer);
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);

  const binaryNoise = new Uint8Array([0x00, 0xff, 0x80, 0xfe, 0x1b, 0x07, 0x99]);
  const textBytes = embeddedText
    ? new TextEncoder().encode(embeddedText)
    : new Uint8Array(0);
  const tailNoise = new Uint8Array([0x00, 0xc3, 0x28, 0x49, 0x45, 0x4e, 0x44]); // \0 + bad utf8 + IEND

  const out = new Uint8Array(
    header.byteLength + binaryNoise.byteLength + textBytes.byteLength + tailNoise.byteLength,
  );
  out.set(header, 0);
  out.set(binaryNoise, header.byteLength);
  out.set(textBytes, header.byteLength + binaryNoise.byteLength);
  out.set(tailNoise, header.byteLength + binaryNoise.byteLength + textBytes.byteLength);
  return out;
}

function makeSyntheticJpeg(embeddedText = "Camera Capture 2026"): Uint8Array {
  const prefix = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
  const text = new TextEncoder().encode(embeddedText);
  const suffix = new Uint8Array([0x00, 0xff, 0xd9]);
  const out = new Uint8Array(prefix.byteLength + text.byteLength + suffix.byteLength);
  out.set(prefix, 0);
  out.set(text, prefix.byteLength);
  out.set(suffix, prefix.byteLength + text.byteLength);
  return out;
}

function makeSyntheticWebp(embeddedText = "WebP Banner"): Uint8Array {
  const prefix = new TextEncoder().encode("RIFF\x00\x00\x00\x00WEBP");
  const noise = new Uint8Array([0x00, 0xff, 0x81]);
  const text = new TextEncoder().encode(embeddedText);
  const out = new Uint8Array(prefix.byteLength + noise.byteLength + text.byteLength);
  out.set(prefix, 0);
  out.set(noise, prefix.byteLength);
  out.set(text, prefix.byteLength + noise.byteLength);
  return out;
}

function makeSyntheticPdf(bodyText = "Invoice #9042 Total Due"): Uint8Array {
  const prefix = new TextEncoder().encode("%PDF-1.7\n");
  const binaryStream = new Uint8Array([0x00, 0x80, 0xff, 0xfe, 0x0a]);
  const content = new TextEncoder().encode(bodyText);
  const suffix = new Uint8Array([0x0a, 0x00, 0x9f]);
  const out = new Uint8Array(
    prefix.byteLength + binaryStream.byteLength + content.byteLength + suffix.byteLength,
  );
  out.set(prefix, 0);
  out.set(binaryStream, prefix.byteLength);
  out.set(content, prefix.byteLength + binaryStream.byteLength);
  out.set(suffix, prefix.byteLength + binaryStream.byteLength + content.byteLength);
  return out;
}

describe("AttachmentHandleRegistry", () => {
  test("stores defensive copy, assigns att_<16 hex> handleId, and verifies SHA-256", () => {
    let clock = 1_700_000_000_000;
    const registry = new AttachmentHandleRegistry({ nowMs: () => ++clock });
    const raw = makeSyntheticPng(640, 480, "Login Screen");
    const originalCopy = raw.slice();
    const expectedSha = crypto.createHash("sha256").update(originalCopy).digest("hex");

    const handle = registry.register({
      filename: "login.png",
      mimeType: "image/png",
      bytes: raw,
      source: "user_upload",
    });

    // Mutate caller's input buffer after registration
    raw[0] = 0x00;
    raw[10] = 0xaa;

    expect(handle.handleId).toMatch(/^att_[0-9a-f]{16}$/);
    expect(handle.filename).toBe("login.png");
    expect(handle.mimeType).toBe("image/png");
    expect(handle.byteLength).toBe(originalCopy.byteLength);
    expect(handle.sha256).toBe(expectedSha);
    expect(handle.source).toBe("user_upload");
    expect(handle.createdAtMs).toBe(1_700_000_000_001);
    expect(Object.isFrozen(handle)).toBe(true);

    expect(registry.getHandle(handle.handleId)).toEqual(handle);
    expect(registry.getHandle("att_0000000000000000")).toBeUndefined();
    expect(registry.listHandles()).toEqual([handle]);

    const verified = registry.readVerifiedBytes(handle.handleId);
    expect(verified).toEqual(originalCopy);

    // Mutating returned readVerifiedBytes buffer must not corrupt stored bytes
    verified[0] = 0x11;
    expect(registry.readVerifiedBytes(handle.handleId)).toEqual(originalCopy);
  });

  test("detects tampered bytes via corruptStoredBytesForTest and throws HANDLE_INTEGRITY_MISMATCH", () => {
    const registry = new AttachmentHandleRegistry();
    const bytes = makeSyntheticPng(320, 240, "Safe");
    const handle = registry.register({
      filename: "safe.png",
      mimeType: "image/png",
      bytes,
      source: "browser_capture",
    });

    const mutated = bytes.slice();
    mutated[mutated.length - 1] = (mutated[mutated.length - 1] ?? 0) ^ 0xff;
    registry.corruptStoredBytesForTest(handle.handleId, mutated);

    try {
      registry.readVerifiedBytes(handle.handleId);
      expect.unreachable("Expected HANDLE_INTEGRITY_MISMATCH");
    } catch (err) {
      expect(err).toBeInstanceOf(JanusDshError);
      expect((err as JanusDshError).code).toBe("HANDLE_INTEGRITY_MISMATCH");
    }
  });

  test("enforces EMPTY_ATTACHMENT, ATTACHMENT_TOO_LARGE, UNSUPPORTED_MIME_TYPE, and HANDLE_NOT_FOUND", () => {
    const registry = new AttachmentHandleRegistry({ maxBytes: 128 });
    expect(DEFAULT_MAX_ATTACHMENT_BYTES).toBe(10 * 1024 * 1024);

    expect(() =>
      registry.register({
        filename: "empty.png",
        mimeType: "image/png",
        bytes: new Uint8Array(0),
        source: "user_upload",
      }),
    ).toThrow(JanusDshError);

    try {
      registry.register({
        filename: "empty.png",
        mimeType: "image/png",
        bytes: new Uint8Array(0),
        source: "user_upload",
      });
    } catch (err) {
      expect((err as JanusDshError).code).toBe("EMPTY_ATTACHMENT");
    }

    try {
      registry.register({
        filename: "huge.png",
        mimeType: "image/png",
        bytes: new Uint8Array(129),
        source: "user_upload",
      });
      expect.unreachable("Expected ATTACHMENT_TOO_LARGE");
    } catch (err) {
      expect(err).toBeInstanceOf(JanusDshError);
      expect((err as JanusDshError).code).toBe("ATTACHMENT_TOO_LARGE");
    }

    try {
      registry.register({
        filename: "notes.txt",
        mimeType: "text/plain" as unknown as AttachmentPayloadInput["mimeType"],
        bytes: new Uint8Array([1, 2, 3]),
        source: "user_upload",
      });
      expect.unreachable("Expected UNSUPPORTED_MIME_TYPE");
    } catch (err) {
      expect(err).toBeInstanceOf(JanusDshError);
      expect((err as JanusDshError).code).toBe("UNSUPPORTED_MIME_TYPE");
    }

    try {
      registry.readVerifiedBytes("att_deadbeefcafebabe");
      expect.unreachable("Expected HANDLE_NOT_FOUND");
    } catch (err) {
      expect(err).toBeInstanceOf(JanusDshError);
      expect((err as JanusDshError).code).toBe("HANDLE_NOT_FOUND");
    }
  });
});

describe("AttachmentAdmissionGateway & Vision Bypass", () => {
  test("never rejects text-only models (llm-deepseek / llm-pi-ai) with MODEL_DOES_NOT_SUPPORT_IMAGES", async () => {
    const gateway = new AttachmentAdmissionGateway();
    const png = makeSyntheticPng(800, 600, "Dashboard Overview");

    const deepseekTextOnly: ModelModalityConfig = {
      modelId: "deepseek-chat",
      adapter: "llm-deepseek",
      inputModalities: ["text"],
    };
    const piAiTextOnly: ModelModalityConfig = {
      modelId: "pi-text-v1",
      adapter: "llm-pi-ai",
      inputModalities: ["text"],
    };

    const res1 = await gateway.admit(
      {
        filename: "dashboard.png",
        mimeType: "image/png",
        bytes: png,
        source: "user_upload",
      },
      deepseekTextOnly,
    );
    expect(res1.admitted).toBe(true);
    expect(res1.route).toBe("SIDECAR_VISION_MCP");
    expect(res1.trappedTextDefault).toBe(false);
    expect(res1.synthesis.provider).toBe("sidecar_vision_mcp");
    expect(res1.synthesis.extractedText).toContain("Dashboard Overview");
    expect(res1.injectedTextPromptBlock).toContain(res1.handle.handleId);
    expect(res1.injectedTextPromptBlock).toContain("Dashboard Overview");

    const res2 = await gateway.admit(
      {
        filename: "photo.jpg",
        mimeType: "image/jpeg",
        bytes: makeSyntheticJpeg("Receipt #44"),
        source: "user_upload",
      },
      piAiTextOnly,
    );
    expect(res2.admitted).toBe(true);
    expect(res2.route).toBe("SIDECAR_VISION_MCP");
    expect(res2.synthesis.extractedText).toContain("Receipt #44");
  });

  test("defaults missing or empty inputModalities to ['text'] with trappedTextDefault: true", async () => {
    const gateway = new AttachmentAdmissionGateway();
    const png = makeSyntheticPng(400, 300, "Trapped Default");

    const emptyModalities: ModelModalityConfig = {
      modelId: "deepseek-chat",
      adapter: "llm-deepseek",
      inputModalities: [],
    };
    const missingModalities = {
      modelId: "deepseek-chat",
      adapter: "llm-deepseek",
    } as unknown as ModelModalityConfig;

    const resEmpty = await gateway.admit(
      {
        filename: "empty-mod.png",
        mimeType: "image/png",
        bytes: png,
        source: "user_upload",
      },
      emptyModalities,
    );
    expect(resEmpty.admitted).toBe(true);
    expect(resEmpty.trappedTextDefault).toBe(true);
    expect(resEmpty.route).toBe("SIDECAR_VISION_MCP");

    const resMissing = await gateway.admit(
      {
        filename: "missing-mod.png",
        mimeType: "image/png",
        bytes: png,
        source: "user_upload",
      },
      missingModalities,
    );
    expect(resMissing.admitted).toBe(true);
    expect(resMissing.trappedTextDefault).toBe(true);
    expect(resMissing.route).toBe("SIDECAR_VISION_MCP");
  });

  test("enforces MIME-to-required-modality so ['text','image'] routes PDF via sidecar/OCR, not native vision", async () => {
    const sidecar = new MockSidecarVisionProvider({ healthy: true });
    const gateway = new AttachmentAdmissionGateway({ sidecarProvider: sidecar });
    const imageOnlyVisionModel: ModelModalityConfig = {
      modelId: "vision-no-pdf",
      adapter: "custom",
      inputModalities: ["text", "image"],
    };

    const imgRes = await gateway.admit(
      {
        filename: "banner.webp",
        mimeType: "image/webp",
        bytes: makeSyntheticWebp("Promo Banner"),
        source: "browser_capture",
      },
      imageOnlyVisionModel,
    );
    expect(imgRes.route).toBe("PASS_THROUGH_NATIVE_VISION");
    expect(imgRes.trappedTextDefault).toBe(false);
    expect(imgRes.synthesis.provider).toBe("native_vision");

    const pdfResSidecar = await gateway.admit(
      {
        filename: "contract.pdf",
        mimeType: "application/pdf",
        bytes: makeSyntheticPdf("Section 4 Confidentiality"),
        source: "user_upload",
      },
      imageOnlyVisionModel,
    );
    expect(pdfResSidecar.admitted).toBe(true);
    expect(pdfResSidecar.route).toBe("SIDECAR_VISION_MCP");
    expect(pdfResSidecar.synthesis.provider).toBe("sidecar_vision_mcp");
    expect(pdfResSidecar.synthesis.extractedText).toContain("Section 4 Confidentiality");

    // When sidecar goes offline, PDF still routes via LOCAL_OCR_FALLBACK
    sidecar.setHealthy(false);
    const pdfResOcr = await gateway.admit(
      {
        filename: "contract.pdf",
        mimeType: "application/pdf",
        bytes: makeSyntheticPdf("Section 4 Confidentiality"),
        source: "user_upload",
      },
      imageOnlyVisionModel,
    );
    expect(pdfResOcr.admitted).toBe(true);
    expect(pdfResOcr.route).toBe("LOCAL_OCR_FALLBACK");
    expect(pdfResOcr.synthesis.provider).toBe("local_ocr_fallback");

    // If model explicitly supports pdf modality, pass through native
    const fullMultimodal: ModelModalityConfig = {
      modelId: "omni-model",
      adapter: "custom",
      inputModalities: ["text", "image", "pdf"],
    };
    const pdfNative = await gateway.admit(
      {
        filename: "contract.pdf",
        mimeType: "application/pdf",
        bytes: makeSyntheticPdf("Native PDF"),
        source: "user_upload",
      },
      fullMultimodal,
    );
    expect(pdfNative.route).toBe("PASS_THROUGH_NATIVE_VISION");
    expect(pdfNative.synthesis.provider).toBe("native_vision");
  });

  test("falls back cleanly to LOCAL_OCR_FALLBACK when sidecar is offline or throws", async () => {
    const failingSidecar = new MockSidecarVisionProvider({
      healthy: true,
      shouldFail: true,
      failureMessage: "Simulated RPC timeout",
    });
    const gateway = new AttachmentAdmissionGateway({
      sidecarProvider: failingSidecar,
    });

    const result = await gateway.admit(
      {
        filename: "receipt.png",
        mimeType: "image/png",
        bytes: makeSyntheticPng(1024, 768, "Total Amount: $199.00"),
        source: "user_upload",
      },
      {
        modelId: "deepseek-chat",
        adapter: "llm-deepseek",
        inputModalities: ["text"],
      },
    );

    expect(result.admitted).toBe(true);
    expect(result.route).toBe("LOCAL_OCR_FALLBACK");
    expect(result.synthesis.provider).toBe("local_ocr_fallback");
    expect(result.synthesis.extractedText).toContain("Total Amount: $199.00");
    expect(result.synthesis.summary).toContain("PNG 1024x768");

    // Also test a sidecar whose isHealthy() throws synchronously/asynchronously
    const throwingHealthGateway = new AttachmentAdmissionGateway({
      sidecarProvider: {
        isHealthy() {
          throw new Error("Connection refused");
        },
        synthesize() {
          throw new Error("Should not be called");
        },
      },
    });
    const res2 = await throwingHealthGateway.admit(
      {
        filename: "invoice.pdf",
        mimeType: "application/pdf",
        bytes: makeSyntheticPdf("Invoice #777"),
        source: "user_upload",
      },
      {
        modelId: "deepseek-chat",
        adapter: "llm-deepseek",
        inputModalities: [],
      },
    );
    expect(res2.admitted).toBe(true);
    expect(res2.route).toBe("LOCAL_OCR_FALLBACK");
    expect(res2.trappedTextDefault).toBe(true);
  });

  test("admitEmptyAxCanvas emits empty_ax_canvas handle and candidate UI element tokens", async () => {
    const gateway = new AttachmentAdmissionGateway({
      sidecarProvider: new MockSidecarVisionProvider({ healthy: false }),
    });
    const canvasPng = makeSyntheticPng(1280, 720, "Confirm Checkout");

    const res = await gateway.admitEmptyAxCanvas(
      "win_figma_canvas",
      canvasPng,
      {
        modelId: "deepseek-chat",
        adapter: "llm-deepseek",
        inputModalities: ["text"],
      },
    );

    expect(res.admitted).toBe(true);
    expect(res.route).toBe("LOCAL_OCR_FALLBACK");
    expect(res.handle.source).toBe("empty_ax_canvas");
    expect(res.handle.mimeType).toBe("image/png");
    expect(res.synthesis.detectedElements.length).toBeGreaterThanOrEqual(1);
    expect(res.synthesis.detectedElements[0]?.suggestedToken).toBeTruthy();
    expect(res.synthesis.detectedElements[0]?.label).toBe("Confirm Checkout");
    expect(res.injectedTextPromptBlock).toContain(res.handle.handleId);
  });
});

describe("Binary-safe magic header & ASCII extraction", () => {
  test("inspects PNG, JPEG, WebP, PDF, and unknown binary headers safely", () => {
    expect(inspectBinaryMagicHeader(makeSyntheticPng(1920, 1080))).toEqual({
      format: "PNG",
      width: 1920,
      height: 1080,
    });
    expect(inspectBinaryMagicHeader(makeSyntheticJpeg())).toEqual({
      format: "JPEG",
    });
    expect(inspectBinaryMagicHeader(makeSyntheticWebp())).toEqual({
      format: "WEBP",
    });
    expect(inspectBinaryMagicHeader(makeSyntheticPdf())).toEqual({
      format: "PDF",
      pdfVersion: "1.7",
    });
    expect(inspectBinaryMagicHeader(new Uint8Array([0x01, 0x02, 0x03]))).toEqual({
      format: "UNKNOWN_BINARY",
    });
  });

  test("extractPrintableAsciiSpans avoids garbled binary output and control chars", () => {
    const raw = makeSyntheticPng(512, 512, "Clean ASCII Text");
    const spans = extractPrintableAsciiSpans(raw);

    expect(spans).toContain("Clean ASCII Text");
    expect(spans).not.toContain("IHDR");
    expect(spans).not.toContain("IEND");
    for (const span of spans) {
      expect(span.includes("\uFFFD")).toBe(false);
      expect(/[\x00-\x1f\x7f]/.test(span)).toBe(false);
    }

    const ocr = new LocalOcrFallbackProvider();
    const synthesis = ocr.synthesize(
      {
        handleId: "att_0123456789abcdef",
        filename: "binary.png",
        mimeType: "image/png",
        byteLength: raw.byteLength,
        sha256: "a".repeat(64),
        source: "browser_capture",
        createdAtMs: 1000,
      },
      raw,
    );
    expect(synthesis.provider).toBe("local_ocr_fallback");
    expect(synthesis.summary).toContain("PNG 512x512");
    expect(synthesis.extractedText).toContain("Clean ASCII Text");
  });
});
