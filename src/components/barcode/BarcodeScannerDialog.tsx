'use client';

import * as React from 'react';
import dynamic from 'next/dynamic';
import { Camera, Keyboard, Loader2, ScanBarcode } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { FormField } from '@/components/shared/FormField';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import {
  type BarcodeScanMetadata,
  BARCODE_SYMBOLOGY_LABELS,
  type BarcodeScanSource,
  DEFAULT_SCAN_COOLDOWN_MS,
  type SupportedBarcodeFormat,
  createScanDeduplicator,
  getBarcodeReasonMessageKey,
  getIdentityCandidates,
  validateBarcodeFormat,
} from '@/lib/barcode/barcode-utils';

const LazyCameraBarcodeReader = dynamic(() => import('./CameraBarcodeReader'), {
  ssr: false,
  loading: () => (
    <div className="border-border bg-secondary/40 flex aspect-video items-center justify-center rounded-lg border">
      <Loader2 className="text-primary h-6 w-6 animate-spin" aria-hidden="true" />
    </div>
  ),
});

export interface BarcodeScannerFeedback {
  tone: 'error' | 'warning' | 'success';
  message: string;
}

export interface BarcodeScannerDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Invoked with the validated, leading-zero-preserving barcode string and source-aware symbology metadata. Never auto-submits transactions. */
  onScan: (barcode: string, metadata?: BarcodeScanMetadata) => void;
  title?: string;
  description?: string;
  /** Optional inline feedback rendered inside the dialog (e.g. unknown or duplicate barcode). */
  feedback?: BarcodeScannerFeedback | null;
  /** Close dialog automatically once a valid barcode is submitted/detected. Default: true. */
  closeOnScan?: boolean;
  /**
   * Set when the scanned value will be PERSISTED as a product barcode. Any payload that is a valid
   * identity under more than one symbology (e.g. a numeric Code 128 that also passes a GTIN check
   * digit) then requires an explicit type choice instead of an automatic guess. Lookup contexts
   * leave this off because lookup evaluates every candidate identity itself.
   */
  requireSymbologyChoice?: boolean;
}

/**
 * Reusable Barcode Scanner dialog supporting:
 * 1. USB/Bluetooth HID keyboard-wedge & manual barcode entry (default, zero camera overhead).
 *    When an 8-digit entry without AIM symbology metadata is valid as both EAN-8 and UPC-E,
 *    prompts the user to explicitly select EAN-8 or UPC-E instead of silently guessing.
 * 2. Lazy-loaded HTTPS camera scanning via `@zxing/browser` + `@zxing/library`,
 *    preserving decoder-reported symbology format metadata.
 * Supported formats: EAN-13, EAN-8, UPC-A, UPC-E, Code 128.
 */
export function BarcodeScannerDialog({
  open,
  onOpenChange,
  onScan,
  title,
  description,
  feedback,
  closeOnScan = true,
  requireSymbologyChoice = false,
}: BarcodeScannerDialogProps) {
  const t = useTranslations();

  const [activeTab, setActiveTab] = React.useState<'hid' | 'camera'>('hid');
  const [inputValue, setInputValue] = React.useState('');
  const [manualFormatChoice, setManualFormatChoice] = React.useState<'' | SupportedBarcodeFormat>(
    '',
  );
  const [localError, setLocalError] = React.useState<string | null>(null);
  const inputRef = React.useRef<HTMLInputElement | null>(null);
  const deduplicatorRef = React.useRef(createScanDeduplicator(DEFAULT_SCAN_COOLDOWN_MS));

  const unhintedManualValidation = React.useMemo(
    () => (inputValue.trim() ? validateBarcodeFormat(inputValue, { source: 'manual' }) : null),
    [inputValue],
  );

  const liveManualValidation = React.useMemo(
    () =>
      inputValue.trim()
        ? validateBarcodeFormat(inputValue, {
            source: 'manual',
            symbologyHint: manualFormatChoice || null,
          })
        : null,
    [inputValue, manualFormatChoice],
  );

  const ambiguousOptions: SupportedBarcodeFormat[] = React.useMemo(() => {
    const validation = unhintedManualValidation;
    if (!validation?.valid || validation.aimIdentifier) {
      // A supported AIM prefix already states the symbology; nothing to choose.
      return [];
    }
    if (requireSymbologyChoice) {
      const candidates = getIdentityCandidates(validation.normalized);
      return candidates.length > 1 ? candidates : [];
    }
    return validation.ambiguous ? validation.possibleFormats : [];
  }, [unhintedManualValidation, requireSymbologyChoice]);

  const needsExplicitFormatChoice = ambiguousOptions.length > 0;

  React.useEffect(() => {
    if (open) {
      deduplicatorRef.current.reset();
      if (activeTab === 'hid') {
        const timer = setTimeout(() => {
          inputRef.current?.focus();
        }, 50);
        return () => clearTimeout(timer);
      }
    }
  }, [open, activeTab]);

  function handleDialogOpenChange(nextOpen: boolean) {
    setLocalError(null);
    setInputValue('');
    setManualFormatChoice('');
    if (!nextOpen) {
      // Reset back to HID tab on close so camera never auto-starts unexpectedly next time
      setActiveTab('hid');
    }
    deduplicatorRef.current.reset();
    onOpenChange(nextOpen);
  }

  function deliverBarcode(
    raw: string,
    options: {
      source: BarcodeScanSource;
      symbologyHint?: SupportedBarcodeFormat | null;
      skipCooldown?: boolean;
    },
  ) {
    const validated = validateBarcodeFormat(raw, {
      source: options.source,
      symbologyHint: options.symbologyHint ?? null,
    });

    if (!validated.valid || !validated.format) {
      setLocalError(
        t(getBarcodeReasonMessageKey(validated.reason), {
          identifier: validated.aimIdentifier ?? '',
        }),
      );
      return;
    }

    if (validated.ambiguous && options.source !== 'camera') {
      setLocalError(t('barcode.ambiguousSelectRequired'));
      return;
    }

    const dedupeKey = `${validated.format}|${validated.normalized}`;
    if (!options.skipCooldown && !deduplicatorRef.current.shouldAccept(dedupeKey)) {
      return;
    }

    setLocalError(null);
    setInputValue('');
    setManualFormatChoice('');
    onScan(validated.normalized, {
      value: validated.normalized,
      source: options.source,
      format: validated.format,
      possibleFormats: validated.possibleFormats,
      ambiguous: validated.ambiguous,
      canonicalKey: validated.canonicalKey ?? null,
      typed:
        options.source === 'camera' ||
        Boolean(options.symbologyHint) ||
        Boolean(validated.aimIdentifier),
      ...(validated.aimIdentifier ? { aimIdentifier: validated.aimIdentifier } : {}),
    });

    if (closeOnScan) {
      handleDialogOpenChange(false);
    }
  }

  function handleManualSubmit(event: React.FormEvent) {
    event.preventDefault();
    event.stopPropagation();
    deliverBarcode(inputValue, {
      source: 'manual',
      symbologyHint: manualFormatChoice || null,
      skipCooldown: true,
    });
  }

  return (
    <Dialog open={open} onOpenChange={handleDialogOpenChange}>
      <DialogContent closeLabel={t('common.close')} className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <ScanBarcode className="text-primary h-5 w-5" aria-hidden="true" />
            <span>{title ?? t('barcode.dialogTitle')}</span>
          </DialogTitle>
          <DialogDescription>{description ?? t('barcode.dialogDescription')}</DialogDescription>
        </DialogHeader>

        <Tabs
          value={activeTab}
          onValueChange={(value) => {
            setActiveTab(value as 'hid' | 'camera');
            setLocalError(null);
          }}
        >
          <TabsList className="grid w-full grid-cols-2">
            <TabsTrigger value="hid" data-testid="barcode-tab-hid">
              <Keyboard className="mr-1.5 h-4 w-4" aria-hidden="true" />
              <span>{t('barcode.tabHidManual')}</span>
            </TabsTrigger>
            <TabsTrigger value="camera" data-testid="barcode-tab-camera">
              <Camera className="mr-1.5 h-4 w-4" aria-hidden="true" />
              <span>{t('barcode.tabCamera')}</span>
            </TabsTrigger>
          </TabsList>

          {localError ? (
            <Alert variant="destructive" role="alert" className="mt-3">
              <AlertDescription>{localError}</AlertDescription>
            </Alert>
          ) : null}

          {feedback ? (
            <Alert
              variant={
                feedback.tone === 'error'
                  ? 'destructive'
                  : feedback.tone === 'warning'
                    ? 'warning'
                    : 'success'
              }
              role={feedback.tone === 'error' ? 'alert' : 'status'}
              className="mt-3"
              data-testid="barcode-dialog-feedback"
            >
              <AlertDescription>{feedback.message}</AlertDescription>
            </Alert>
          ) : null}

          <TabsContent value="hid" className="mt-3 space-y-3">
            <form onSubmit={handleManualSubmit} className="space-y-3" noValidate>
              <FormField
                id="barcode-scanner-hid-input"
                label={t('barcode.hidInputLabel')}
                description={t('barcode.hidInputHint')}
              >
                <Input
                  ref={inputRef}
                  id="barcode-scanner-hid-input"
                  data-testid="barcode-scanner-input"
                  type="text"
                  inputMode="text"
                  autoComplete="off"
                  spellCheck={false}
                  value={inputValue}
                  onChange={(e) => {
                    setInputValue(e.target.value);
                    setManualFormatChoice('');
                    if (localError) setLocalError(null);
                  }}
                  placeholder={t('barcode.hidInputPlaceholder')}
                />
              </FormField>

              {needsExplicitFormatChoice ? (
                <div className="space-y-2" data-testid="barcode-ambiguous-format-box">
                  <Alert variant="warning" role="status">
                    <AlertDescription>{t('barcode.ambiguousFormatNotice')}</AlertDescription>
                  </Alert>
                  <FormField
                    id="barcode-ambiguous-format-select"
                    label={t('barcode.ambiguousFormatLabel')}
                    required
                  >
                    <Select
                      id="barcode-ambiguous-format-select"
                      data-testid="barcode-ambiguous-format-select"
                      value={manualFormatChoice}
                      onChange={(e) => {
                        setManualFormatChoice(e.target.value as '' | SupportedBarcodeFormat);
                        if (localError) setLocalError(null);
                      }}
                      required
                    >
                      <option value="">{t('barcode.ambiguousFormatPlaceholder')}</option>
                      {ambiguousOptions.map((fmt) => (
                        <option key={fmt} value={fmt}>
                          {BARCODE_SYMBOLOGY_LABELS[fmt]}
                        </option>
                      ))}
                    </Select>
                  </FormField>
                </div>
              ) : liveManualValidation?.valid && liveManualValidation.format ? (
                <p className="text-muted-foreground text-xs" data-testid="barcode-detected-format">
                  {t('barcode.detectedFormatLabel', { format: liveManualValidation.format })}
                </p>
              ) : null}

              <p className="text-muted-foreground text-xs">{t('barcode.supportedFormatsNote')}</p>

              <DialogFooter>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => handleDialogOpenChange(false)}
                >
                  {t('common.cancel')}
                </Button>
                <Button
                  type="submit"
                  data-testid="barcode-scanner-apply"
                  disabled={
                    !inputValue.trim() || (needsExplicitFormatChoice && !manualFormatChoice)
                  }
                >
                  {t('barcode.applyBarcode')}
                </Button>
              </DialogFooter>
            </form>
          </TabsContent>

          <TabsContent value="camera" className="mt-3 space-y-3">
            {open && activeTab === 'camera' ? (
              <LazyCameraBarcodeReader
                active={open && activeTab === 'camera'}
                onDetected={(code, detectedFormat) =>
                  deliverBarcode(code, {
                    source: 'camera',
                    symbologyHint: detectedFormat ?? null,
                    skipCooldown: false,
                  })
                }
                onFallbackToManual={() => setActiveTab('hid')}
              />
            ) : null}
            <p className="text-muted-foreground text-xs">{t('barcode.supportedFormatsNote')}</p>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => handleDialogOpenChange(false)}>
                {t('common.cancel')}
              </Button>
            </DialogFooter>
          </TabsContent>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}
