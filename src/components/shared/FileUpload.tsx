'use client';

import * as React from 'react';
import { ImagePlus, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';

export interface FileUploadProps {
  id: string;
  accept?: string;
  maxSizeBytes?: number;
  previewUrl?: string | null;
  onFileSelect: (file: File | null) => void;
  onRemove?: () => void;
  uploadLabel: string;
  changeLabel: string;
  removeLabel: string;
  helperText: string;
  invalidTypeMessage: string;
  fileTooLargeMessage: string;
  disabled?: boolean;
}

const ALLOWED_MIME = new Set(['image/jpeg', 'image/png', 'image/webp']);

export function FileUpload({
  id,
  accept = 'image/jpeg,image/png,image/webp',
  maxSizeBytes = 5 * 1024 * 1024,
  previewUrl,
  onFileSelect,
  onRemove,
  uploadLabel,
  changeLabel,
  removeLabel,
  helperText,
  invalidTypeMessage,
  fileTooLargeMessage,
  disabled = false,
}: FileUploadProps) {
  const inputRef = React.useRef<HTMLInputElement>(null);
  const [localPreview, setLocalPreview] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    return () => {
      if (localPreview) {
        URL.revokeObjectURL(localPreview);
      }
    };
  }, [localPreview]);

  const activePreview = localPreview ?? previewUrl ?? null;

  function handleChange(event: React.ChangeEvent<HTMLInputElement>) {
    setError(null);
    const file = event.target.files?.[0] ?? null;
    if (!file) {
      return;
    }

    if (!ALLOWED_MIME.has(file.type)) {
      setError(invalidTypeMessage);
      event.target.value = '';
      return;
    }

    if (file.size > maxSizeBytes) {
      setError(fileTooLargeMessage);
      event.target.value = '';
      return;
    }

    if (localPreview) {
      URL.revokeObjectURL(localPreview);
    }

    setLocalPreview(URL.createObjectURL(file));
    onFileSelect(file);
  }

  function handleRemove() {
    if (localPreview) {
      URL.revokeObjectURL(localPreview);
      setLocalPreview(null);
    }
    if (inputRef.current) {
      inputRef.current.value = '';
    }
    setError(null);
    onFileSelect(null);
    onRemove?.();
  }

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-3">
        {activePreview ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={activePreview}
            alt=""
            className="border-border bg-secondary h-16 w-16 rounded-md border object-cover"
          />
        ) : (
          <div className="border-border bg-secondary text-muted-foreground flex h-16 w-16 items-center justify-center rounded-md border">
            <ImagePlus className="h-5 w-5" aria-hidden="true" />
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2">
          <input
            ref={inputRef}
            id={id}
            type="file"
            accept={accept}
            disabled={disabled}
            onChange={handleChange}
            className="sr-only"
          />
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={disabled}
            onClick={() => inputRef.current?.click()}
          >
            {activePreview ? changeLabel : uploadLabel}
          </Button>

          {activePreview ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={disabled}
              onClick={handleRemove}
              className="text-destructive hover:text-destructive"
            >
              <Trash2 className="h-4 w-4" aria-hidden="true" />
              <span>{removeLabel}</span>
            </Button>
          ) : null}
        </div>
      </div>

      <p className="text-muted-foreground text-xs">{helperText}</p>
      {error ? (
        <p role="alert" className="text-destructive text-xs font-medium">
          {error}
        </p>
      ) : null}
    </div>
  );
}
