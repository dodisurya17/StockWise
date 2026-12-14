'use client';

import * as React from 'react';
import { BrowserMultiFormatReader, type IScannerControls } from '@zxing/browser';
import { BarcodeFormat, DecodeHintType } from '@zxing/library';
import { Camera, CameraOff, Loader2, RefreshCw } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Select } from '@/components/ui/select';
import {
  type CameraErrorKind,
  DEFAULT_SCAN_COOLDOWN_MS,
  type SupportedBarcodeFormat,
  classifyCameraError,
  createScanDeduplicator,
  isCameraSecureContext,
  normalizeBarcodeInput,
} from '@/lib/barcode/barcode-utils';

export interface CameraBarcodeReaderProps {
  /** Must be true while dialog is open & camera tab is selected. */
  active: boolean;
  /** Called once per deduplicated barcode decode with the authoritative ZXing symbology format. */
  onDetected: (barcode: string, detectedFormat?: SupportedBarcodeFormat) => void;
  /** Stops camera automatically after a successful scan. Default: true. */
  stopOnDetect?: boolean;
  /** Optional fallback callback to switch user to HID / manual tab. */
  onFallbackToManual?: () => void;
}

const RETAIL_DECODE_HINTS = new Map<DecodeHintType, unknown>([
  [
    DecodeHintType.POSSIBLE_FORMATS,
    [
      BarcodeFormat.EAN_13,
      BarcodeFormat.EAN_8,
      BarcodeFormat.UPC_A,
      BarcodeFormat.UPC_E,
      BarcodeFormat.CODE_128,
    ],
  ],
]);

export function mapZxingFormatToSupported(
  format: BarcodeFormat,
): SupportedBarcodeFormat | undefined {
  switch (format) {
    case BarcodeFormat.EAN_13:
      return 'EAN_13';
    case BarcodeFormat.EAN_8:
      return 'EAN_8';
    case BarcodeFormat.UPC_A:
      return 'UPC_A';
    case BarcodeFormat.UPC_E:
      return 'UPC_E';
    case BarcodeFormat.CODE_128:
      return 'CODE_128';
    default:
      return undefined;
  }
}

/**
 * Picks a labeled rear/environment camera ONLY when real device labels are available.
 * Before permission is granted (when labels are blank), returns `undefined` so the browser
 * receives `{ facingMode: { ideal: 'environment' } }` instead of blindly opening `devices[0]`.
 */
export function findLabeledRearCameraId(devices: MediaDeviceInfo[]): string | undefined {
  const labeledDevices = devices.filter((d) => Boolean(d.label?.trim()) && Boolean(d.deviceId));
  if (labeledDevices.length === 0) {
    return undefined;
  }
  const rear = labeledDevices.find((d) => /back|rear|environment/i.test(d.label));
  return rear?.deviceId;
}

function getActiveVideoTrackDeviceId(videoEl: HTMLVideoElement | null): string | undefined {
  const stream = videoEl?.srcObject as { getVideoTracks?: () => MediaStreamTrack[] } | null;
  const track = stream?.getVideoTracks?.()[0];
  if (!track || typeof track.getSettings !== 'function') {
    return undefined;
  }
  const settings = track.getSettings();
  return typeof settings.deviceId === 'string' && settings.deviceId ? settings.deviceId : undefined;
}

/**
 * Isolated ZXing-JS camera barcode reader adapter (MUST be dynamically imported with `ssr: false`).
 * - Enforces secure context and handles permission denial / unavailable cameras cleanly.
 * - Preserves authoritative ZXing `Result.getBarcodeFormat()` symbology metadata (distinguishing UPC-E vs EAN-8).
 * - Requests `facingMode: { ideal: 'environment' }` before labels exist, then switches cleanly to a
 *   rear camera once labels become available without leaving any prior stream active.
 * - Deterministically stops all MediaStreamTracks on stop, detection, switch, error, or unmount.
 */
export default function CameraBarcodeReader({
  active,
  onDetected,
  stopOnDetect = true,
  onFallbackToManual,
}: CameraBarcodeReaderProps) {
  const t = useTranslations();

  const videoRef = React.useRef<HTMLVideoElement | null>(null);
  const controlsRef = React.useRef<IScannerControls | null>(null);
  const streamRef = React.useRef<MediaStream | null>(null);
  const sessionRef = React.useRef(0);
  const mountedRef = React.useRef(true);
  const userSelectedDeviceRef = React.useRef(false);
  const deduplicatorRef = React.useRef(createScanDeduplicator(DEFAULT_SCAN_COOLDOWN_MS));
  const onDetectedRef = React.useRef(onDetected);

  React.useEffect(() => {
    onDetectedRef.current = onDetected;
  }, [onDetected]);

  const [status, setStatus] = React.useState<'idle' | 'starting' | 'scanning' | 'error'>('idle');
  const [errorKind, setErrorKind] = React.useState<CameraErrorKind | null>(null);
  const [devices, setDevices] = React.useState<MediaDeviceInfo[]>([]);
  const [selectedDeviceId, setSelectedDeviceId] = React.useState('');

  const stopCamera = React.useCallback(() => {
    sessionRef.current += 1;

    try {
      controlsRef.current?.stop();
    } catch {
      // Ignore cleanup errors from already-closed ZXing controls
    }
    controlsRef.current = null;

    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) {
        try {
          track.stop();
        } catch {
          // Ignore individual track stop errors
        }
      }
      streamRef.current = null;
    }

    const video = videoRef.current;
    if (video) {
      const currentStream = video.srcObject as { getTracks?: () => MediaStreamTrack[] } | null;
      if (currentStream && typeof currentStream.getTracks === 'function') {
        for (const track of currentStream.getTracks()) {
          try {
            track.stop();
          } catch {
            // Ignore
          }
        }
      }
      video.srcObject = null;
    }

    if (mountedRef.current) {
      setStatus((prev) => (prev === 'error' ? prev : 'idle'));
    }
  }, []);

  const startCamera = React.useCallback(
    async (options?: { preferredDeviceId?: string; allowRearAutoSwitch?: boolean }) => {
      async function run(runOptions?: {
        preferredDeviceId?: string;
        allowRearAutoSwitch?: boolean;
      }): Promise<void> {
        const preferredDeviceId = runOptions?.preferredDeviceId;
        const allowRearAutoSwitch = runOptions?.allowRearAutoSwitch ?? true;

        stopCamera();
        const mySession = sessionRef.current;

        if (!isCameraSecureContext()) {
          setErrorKind('insecure_context');
          setStatus('error');
          return;
        }

        if (
          typeof navigator === 'undefined' ||
          !navigator.mediaDevices ||
          typeof navigator.mediaDevices.getUserMedia !== 'function'
        ) {
          setErrorKind('unsupported');
          setStatus('error');
          return;
        }

        setErrorKind(null);
        setStatus('starting');

        try {
          const reader = new BrowserMultiFormatReader(RETAIL_DECODE_HINTS);
          let availableDevices: MediaDeviceInfo[] = [];
          try {
            availableDevices = await BrowserMultiFormatReader.listVideoInputDevices();
          } catch {
            availableDevices = [];
          }

          if (!mountedRef.current || mySession !== sessionRef.current) {
            return;
          }

          setDevices(availableDevices);
          // Before permission (blank labels), do NOT pick devices[0] — use facingMode: environment.
          const labeledRearId = findLabeledRearCameraId(availableDevices);
          const targetDeviceId =
            preferredDeviceId ?? (userSelectedDeviceRef.current ? selectedDeviceId : labeledRearId);

          if (targetDeviceId) {
            setSelectedDeviceId(targetDeviceId);
          }

          const videoEl = videoRef.current;
          if (!videoEl) {
            setStatus('idle');
            return;
          }

          const constraints: MediaStreamConstraints = {
            audio: false,
            video: targetDeviceId
              ? { deviceId: { exact: targetDeviceId } }
              : { facingMode: { ideal: 'environment' } },
          };

          const controls = await reader.decodeFromConstraints(
            constraints,
            videoEl,
            (result, _err, activeControls) => {
              if (!mountedRef.current || mySession !== sessionRef.current) {
                activeControls.stop();
                return;
              }
              if (!result) {
                return;
              }
              const rawText = result.getText();
              const normalized = normalizeBarcodeInput(rawText);
              if (!normalized || !deduplicatorRef.current.shouldAccept(normalized)) {
                return;
              }
              const detectedFormat =
                typeof result.getBarcodeFormat === 'function'
                  ? mapZxingFormatToSupported(result.getBarcodeFormat())
                  : undefined;

              if (stopOnDetect) {
                try {
                  activeControls.stop();
                } catch {
                  // Ignore
                }
                stopCamera();
              }
              onDetectedRef.current(normalized, detectedFormat);
            },
          );

          if (!mountedRef.current || mySession !== sessionRef.current) {
            controls.stop();
            stopCamera();
            return;
          }

          controlsRef.current = controls;
          const attachedStream = videoEl.srcObject as {
            getTracks?: () => MediaStreamTrack[];
          } | null;
          if (attachedStream && typeof attachedStream.getTracks === 'function') {
            streamRef.current = attachedStream as MediaStream;
          }

          // Refresh device labels after permission is granted; if we started with blank labels
          // and the active camera is not a labeled rear camera, cleanly stop and switch to rear.
          const hadBlankLabels =
            availableDevices.length === 0 || availableDevices.every((d) => !d.label?.trim());
          if (hadBlankLabels) {
            try {
              const refreshed = await BrowserMultiFormatReader.listVideoInputDevices();
              if (!mountedRef.current || mySession !== sessionRef.current) {
                return;
              }
              setDevices(refreshed);

              const activeDeviceId = getActiveVideoTrackDeviceId(videoEl);
              const postGrantRearId = findLabeledRearCameraId(refreshed);

              if (
                allowRearAutoSwitch &&
                !userSelectedDeviceRef.current &&
                postGrantRearId &&
                postGrantRearId !== activeDeviceId
              ) {
                setSelectedDeviceId(postGrantRearId);
                // Cleanly switch to the discovered rear camera without leaking the initial stream
                await run({
                  preferredDeviceId: postGrantRearId,
                  allowRearAutoSwitch: false,
                });
                return;
              }

              if (activeDeviceId) {
                setSelectedDeviceId(activeDeviceId);
              } else if (postGrantRearId) {
                setSelectedDeviceId(postGrantRearId);
              }
            } catch {
              // Optional label refresh failure is non-fatal
            }
          }

          setStatus('scanning');
        } catch (err) {
          stopCamera();
          // Safe fallback: if a specific deviceId failed, retry once using generic facingMode
          if (preferredDeviceId && allowRearAutoSwitch && mountedRef.current) {
            await run({ allowRearAutoSwitch: false });
            return;
          }
          if (mountedRef.current) {
            setErrorKind(classifyCameraError(err));
            setStatus('error');
          }
        }
      }

      await run(options);
    },
    [selectedDeviceId, stopCamera, stopOnDetect],
  );

  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      stopCamera();
    };
  }, [stopCamera]);

  React.useEffect(() => {
    if (!active) {
      stopCamera();
    }
  }, [active, stopCamera]);

  function getErrorMessage(kind: CameraErrorKind): string {
    switch (kind) {
      case 'insecure_context':
        return t('barcode.cameraInsecureContext');
      case 'permission_denied':
        return t('barcode.cameraPermissionDenied');
      case 'not_found':
        return t('barcode.cameraNotFound');
      case 'not_readable':
        return t('barcode.cameraNotReadable');
      case 'unsupported':
        return t('barcode.cameraUnsupported');
      default:
        return t('barcode.cameraGenericError');
    }
  }

  return (
    <div className="space-y-3" data-testid="camera-barcode-reader">
      {errorKind ? (
        <Alert variant="destructive" role="alert" data-testid="camera-barcode-error">
          <AlertDescription className="space-y-2">
            <span className="block">{getErrorMessage(errorKind)}</span>
            {onFallbackToManual ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={onFallbackToManual}
                data-testid="camera-fallback-manual"
              >
                {t('barcode.switchToHidManual')}
              </Button>
            ) : null}
          </AlertDescription>
        </Alert>
      ) : null}

      <div className="border-border bg-secondary/40 relative overflow-hidden rounded-lg border">
        <video
          ref={videoRef}
          className="aspect-video w-full bg-black object-cover"
          muted
          playsInline
          autoPlay
          aria-label={t('barcode.cameraPreviewLabel')}
        />
        {status !== 'scanning' ? (
          <div className="bg-background/85 absolute inset-0 flex flex-col items-center justify-center gap-2 p-4 text-center">
            {status === 'starting' ? (
              <>
                <Loader2 className="text-primary h-6 w-6 animate-spin" aria-hidden="true" />
                <p className="text-muted-foreground text-xs">{t('barcode.cameraStarting')}</p>
              </>
            ) : (
              <>
                <Camera className="text-muted-foreground h-7 w-7" aria-hidden="true" />
                <p className="text-muted-foreground max-w-xs text-xs">
                  {t('barcode.cameraIdleHint')}
                </p>
              </>
            )}
          </div>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        {devices.length > 1 ? (
          <Select
            aria-label={t('barcode.selectCamera')}
            value={selectedDeviceId}
            onChange={(e) => {
              const nextId = e.target.value;
              userSelectedDeviceRef.current = true;
              setSelectedDeviceId(nextId);
              if (status === 'scanning') {
                void startCamera({ preferredDeviceId: nextId, allowRearAutoSwitch: false });
              }
            }}
            className="max-w-xs flex-1"
            disabled={status === 'starting'}
          >
            {devices.map((device, index) => (
              <option key={device.deviceId || String(index)} value={device.deviceId}>
                {device.label || t('barcode.cameraDeviceFallback', { number: index + 1 })}
              </option>
            ))}
          </Select>
        ) : null}

        <div className="flex flex-wrap items-center gap-2">
          {status === 'scanning' ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={stopCamera}
              data-testid="camera-stop-button"
            >
              <CameraOff className="h-4 w-4" aria-hidden="true" />
              <span>{t('barcode.stopCamera')}</span>
            </Button>
          ) : (
            <Button
              type="button"
              size="sm"
              onClick={() => void startCamera()}
              disabled={status === 'starting'}
              data-testid="camera-start-button"
            >
              {status === 'error' ? (
                <RefreshCw className="h-4 w-4" aria-hidden="true" />
              ) : (
                <Camera className="h-4 w-4" aria-hidden="true" />
              )}
              <span>
                {status === 'error' ? t('barcode.retryCamera') : t('barcode.startCamera')}
              </span>
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}
