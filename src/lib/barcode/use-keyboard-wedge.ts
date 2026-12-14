'use client';

import * as React from 'react';
import {
  type BarcodeScanMetadata,
  type BarcodeValidationResult,
  DEFAULT_SCAN_COOLDOWN_MS,
  createScanDeduplicator,
  normalizeBarcodeInput,
  parseAimSymbologyPrefix,
  validateBarcodeFormat,
} from '@/lib/barcode/barcode-utils';

export { parseAimSymbologyPrefix };

export interface UseKeyboardWedgeOptions {
  /** Only listen when the barcode_scanner feature is enabled and active for this view. */
  enabled: boolean;
  /** Called with the normalized barcode string (preserving leading zeros) and source-aware metadata. */
  onScan: (barcode: string, metadata?: BarcodeScanMetadata) => void;
  /** Optional callback invoked when a scanner burst is rejected (e.g. unsupported AIM identifier like `]C1` GS1-128 or invalid check digit). */
  onRejected?: (validation: BarcodeValidationResult) => void;
  /** Maximum inter-keystroke interval (ms) considered a hardware HID burst. Default: 60ms. */
  maxInterKeyMs?: number;
  /** Minimum character count to recognize a valid HID scanner burst. Default: 4. */
  minLength?: number;
  /** Deduplication cooldown (ms) preventing duplicate rapid reads. Default: 1200ms. */
  cooldownMs?: number;
  /**
   * When false (default), ignores keystrokes while focus is inside form inputs/textareas/selects
   * so normal typing and keyboard navigation are never disrupted.
   */
  captureInsideInputs?: boolean;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') {
    return false;
  }
  const el = target as { tagName?: string; isContentEditable?: boolean };
  if (el.isContentEditable) {
    return true;
  }
  const tag = (el.tagName ?? '').toUpperCase();
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

/**
 * Listens for USB/Bluetooth HID keyboard-wedge barcode scanners without interfering with
 * normal keyboard navigation (`Tab`, `Escape`, shortcuts) or text field input.
 * Supports ISO/IEC 15424 AIM symbology prefixes (`]E4` EAN-8, `]E0` 13-digit EAN/UPC family,
 * `]C0` Code 128), explicitly rejects unsupported identifiers (`]C1` GS1-128, `]C2`, `]C4`, add-ons)
 * and malformed payloads through `onRejected`, and preserves `ambiguous: true` metadata when an
 * 8-digit scan lacks definitive symbology metadata. Emitted metadata sets `typed` only when an AIM
 * identifier established the symbology, so an un-prefixed burst is never treated as typed.
 */
export function useKeyboardWedge({
  enabled,
  onScan,
  onRejected,
  maxInterKeyMs = 60,
  minLength = 4,
  cooldownMs = DEFAULT_SCAN_COOLDOWN_MS,
  captureInsideInputs = false,
}: UseKeyboardWedgeOptions) {
  const onScanRef = React.useRef(onScan);
  const onRejectedRef = React.useRef(onRejected);

  React.useEffect(() => {
    onScanRef.current = onScan;
  }, [onScan]);

  React.useEffect(() => {
    onRejectedRef.current = onRejected;
  }, [onRejected]);

  React.useEffect(() => {
    if (!enabled || typeof window === 'undefined') {
      return;
    }

    let buffer = '';
    let lastKeyAt = 0;
    const deduplicator = createScanDeduplicator(cooldownMs);

    function resetBuffer() {
      buffer = '';
      lastKeyAt = 0;
    }

    function handleKeyDown(event: KeyboardEvent) {
      if (event.ctrlKey || event.altKey || event.metaKey) {
        resetBuffer();
        return;
      }

      if (!captureInsideInputs && isEditableTarget(event.target)) {
        resetBuffer();
        return;
      }

      const now = Date.now();

      if (event.key === 'Enter' || event.key === 'Tab') {
        const elapsed = lastKeyAt > 0 ? now - lastKeyAt : Number.POSITIVE_INFINITY;
        if (buffer.length >= minLength && elapsed <= maxInterKeyMs * 2) {
          event.preventDefault();
          const rawCandidate = normalizeBarcodeInput(buffer);
          resetBuffer();

          const validated = validateBarcodeFormat(rawCandidate, { source: 'hid' });
          if (!validated.valid || !validated.format) {
            onRejectedRef.current?.(validated);
            return;
          }

          const dedupeKey = `${validated.aimIdentifier ?? ''}|${validated.format}|${validated.normalized}`;
          if (
            validated.normalized.length >= minLength &&
            deduplicator.shouldAccept(dedupeKey, now)
          ) {
            onScanRef.current(validated.normalized, {
              value: validated.normalized,
              source: 'hid',
              format: validated.format,
              possibleFormats: validated.possibleFormats,
              ambiguous: validated.ambiguous,
              canonicalKey: validated.canonicalKey ?? null,
              typed: Boolean(validated.aimIdentifier),
              ...(validated.aimIdentifier ? { aimIdentifier: validated.aimIdentifier } : {}),
            });
          }
          return;
        }
        resetBuffer();
        return;
      }

      if (event.key.length === 1) {
        if (lastKeyAt > 0 && now - lastKeyAt > maxInterKeyMs) {
          buffer = event.key;
        } else {
          buffer += event.key;
        }
        lastKeyAt = now;
        return;
      }

      // Modifier keys (e.g. Shift for uppercase Code 128 or AIM prefix `]`) do not break a burst
      if (event.key === 'Shift') {
        return;
      }

      resetBuffer();
    }

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      resetBuffer();
      deduplicator.reset();
    };
  }, [enabled, maxInterKeyMs, minLength, cooldownMs, captureInsideInputs]);
}
