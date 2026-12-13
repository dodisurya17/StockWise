'use client';

import * as React from 'react';
import { Loader2, Wand2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { FileUpload } from '@/components/shared/FileUpload';
import { FormField } from '@/components/shared/FormField';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { createProductAction, updateProductAction } from '@/lib/actions/products';
import { Link, useRouter } from '@/lib/i18n/navigation';
import { generateCandidateSku } from '@/lib/validations/master-data';

export interface ProductFormProps {
  mode: 'create' | 'edit';
  productId?: string;
  hasHistory?: boolean;
  expiryFeatureEnabled: boolean;
  categories: { id: string; name: string }[];
  units: { id: string; name: string; symbol: string }[];
  defaultValues: {
    sku: string;
    name: string;
    categoryId: string;
    baseUnitId: string;
    description: string;
    purchasePrice: string;
    sellingPrice: string;
    minStockLevel: string;
    tracksExpiry: boolean;
    primaryBarcode: string;
    imageUrl: string | null;
  };
}

export function ProductForm({
  mode,
  productId,
  hasHistory = false,
  expiryFeatureEnabled,
  categories,
  units,
  defaultValues,
}: ProductFormProps) {
  const t = useTranslations();
  const router = useRouter();

  const [sku, setSku] = React.useState(defaultValues.sku);
  const [name, setName] = React.useState(defaultValues.name);
  const [categoryId, setCategoryId] = React.useState(defaultValues.categoryId);
  const [baseUnitId, setBaseUnitId] = React.useState(defaultValues.baseUnitId);
  const [description, setDescription] = React.useState(defaultValues.description);
  const [purchasePrice, setPurchasePrice] = React.useState(defaultValues.purchasePrice);
  const [sellingPrice, setSellingPrice] = React.useState(defaultValues.sellingPrice);
  const [minStockLevel, setMinStockLevel] = React.useState(defaultValues.minStockLevel);
  const [tracksExpiry, setTracksExpiry] = React.useState(defaultValues.tracksExpiry);
  const [primaryBarcode, setPrimaryBarcode] = React.useState(defaultValues.primaryBarcode);
  const [imageFile, setImageFile] = React.useState<File | null>(null);
  const [removeImage, setRemoveImage] = React.useState(false);

  const [pending, setPending] = React.useState(false);
  const [serverError, setServerError] = React.useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = React.useState<Record<string, string>>({});

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    setServerError(null);
    setFieldErrors({});
    setPending(true);

    const fd = new FormData();
    fd.set('sku', sku);
    fd.set('name', name);
    fd.set('categoryId', categoryId);
    fd.set('baseUnitId', baseUnitId);
    fd.set('description', description);
    fd.set('purchasePrice', purchasePrice || '0');
    fd.set('sellingPrice', sellingPrice || '0');
    fd.set('minStockLevel', minStockLevel || '0');
    fd.set('tracksExpiry', String(tracksExpiry));
    fd.set('primaryBarcode', primaryBarcode);
    fd.set('removeImage', String(removeImage));
    if (imageFile) {
      fd.set('image', imageFile);
    }

    const res =
      mode === 'edit' && productId
        ? await updateProductAction(productId, fd)
        : await createProductAction(fd);

    setPending(false);

    if (!res.ok) {
      const mapped: Record<string, string> = {};
      for (const [key, list] of Object.entries(res.fieldErrors ?? {})) {
        if (list[0]) mapped[key] = t(list[0]);
      }
      setFieldErrors(mapped);
      setServerError(t(res.messageKey));
      return;
    }

    toast.success(t(res.messageKey ?? 'products.updatedToast'));
    if (mode === 'create' && res.data && 'id' in res.data) {
      router.push(`/products/${res.data.id}`);
    } else if (productId) {
      router.push(`/products/${productId}`);
    } else {
      router.push('/products');
    }
    router.refresh();
  }

  return (
    <Card>
      <CardContent className="pt-6">
        <form onSubmit={handleSubmit} className="max-w-3xl space-y-5" noValidate>
          {mode === 'create' ? (
            <Alert variant="info">
              <AlertDescription>{t('products.zeroStockNotice')}</AlertDescription>
            </Alert>
          ) : null}

          {mode === 'edit' && hasHistory ? (
            <Alert variant="warning">
              <AlertDescription>{t('products.historyLockedNotice')}</AlertDescription>
            </Alert>
          ) : null}

          {serverError ? (
            <Alert variant="destructive">
              <AlertDescription>{serverError}</AlertDescription>
            </Alert>
          ) : null}

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <FormField id="prod-name" label={t('products.name')} required error={fieldErrors.name}>
              <Input
                id="prod-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                aria-invalid={Boolean(fieldErrors.name)}
                required
                disabled={pending}
              />
            </FormField>

            <FormField id="prod-sku" label={t('products.sku')} required error={fieldErrors.sku}>
              <div className="flex gap-2">
                <Input
                  id="prod-sku"
                  value={sku}
                  onChange={(e) => setSku(e.target.value)}
                  aria-invalid={Boolean(fieldErrors.sku)}
                  required
                  disabled={pending}
                />
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={pending}
                  onClick={() => setSku(generateCandidateSku(name))}
                  title={t('products.generateSku')}
                >
                  <Wand2 className="h-4 w-4" aria-hidden="true" />
                  <span className="sr-only sm:not-sr-only">{t('products.generateSku')}</span>
                </Button>
              </div>
            </FormField>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <FormField id="prod-category" label={t('products.category')}>
              <Select
                id="prod-category"
                value={categoryId}
                onChange={(e) => setCategoryId(e.target.value)}
                disabled={pending}
              >
                <option value="">{t('common.none')}</option>
                {categories.map((cat) => (
                  <option key={cat.id} value={cat.id}>
                    {cat.name}
                  </option>
                ))}
              </Select>
            </FormField>

            <FormField
              id="prod-base-unit"
              label={t('products.baseUnit')}
              required
              error={fieldErrors.baseUnitId}
            >
              <Select
                id="prod-base-unit"
                value={baseUnitId}
                onChange={(e) => setBaseUnitId(e.target.value)}
                aria-invalid={Boolean(fieldErrors.baseUnitId)}
                disabled={pending || hasHistory}
                required
              >
                {units.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.name} ({u.symbol})
                  </option>
                ))}
              </Select>
            </FormField>
          </div>

          {mode === 'create' ? (
            <FormField
              id="prod-barcode"
              label={t('products.primaryBarcode')}
              error={fieldErrors.primaryBarcode ?? fieldErrors.barcode}
            >
              <Input
                id="prod-barcode"
                value={primaryBarcode}
                onChange={(e) => setPrimaryBarcode(e.target.value)}
                placeholder={t('products.barcodePlaceholder')}
                aria-invalid={Boolean(fieldErrors.primaryBarcode || fieldErrors.barcode)}
                disabled={pending}
              />
            </FormField>
          ) : null}

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <FormField
              id="prod-purchase-price"
              label={t('products.purchasePrice')}
              error={fieldErrors.purchasePrice}
            >
              <Input
                id="prod-purchase-price"
                type="number"
                min="0"
                step="0.01"
                value={purchasePrice}
                onChange={(e) => setPurchasePrice(e.target.value)}
                aria-invalid={Boolean(fieldErrors.purchasePrice)}
                disabled={pending}
              />
            </FormField>

            <FormField
              id="prod-selling-price"
              label={t('products.sellingPrice')}
              error={fieldErrors.sellingPrice}
            >
              <Input
                id="prod-selling-price"
                type="number"
                min="0"
                step="0.01"
                value={sellingPrice}
                onChange={(e) => setSellingPrice(e.target.value)}
                aria-invalid={Boolean(fieldErrors.sellingPrice)}
                disabled={pending}
              />
            </FormField>

            <FormField
              id="prod-min-stock"
              label={t('products.minStockLevel')}
              error={fieldErrors.minStockLevel}
            >
              <Input
                id="prod-min-stock"
                type="number"
                min="0"
                step="0.0001"
                value={minStockLevel}
                onChange={(e) => setMinStockLevel(e.target.value)}
                aria-invalid={Boolean(fieldErrors.minStockLevel)}
                disabled={pending}
              />
            </FormField>
          </div>
          <p className="text-muted-foreground -mt-3 text-xs">{t('products.priceRefHelper')}</p>

          <div className="border-border space-y-2 rounded-lg border p-3.5">
            <div className="flex items-start gap-2.5">
              <Checkbox
                id="prod-tracks-expiry"
                checked={tracksExpiry}
                onChange={(e) => setTracksExpiry(e.target.checked)}
                disabled={pending || hasHistory}
                className="mt-0.5"
              />
              <div className="space-y-0.5">
                <Label htmlFor="prod-tracks-expiry">{t('products.tracksExpiry')}</Label>
                <p className="text-muted-foreground text-xs">{t('products.tracksExpiryHelper')}</p>
                {!expiryFeatureEnabled ? (
                  <p className="text-xs text-amber-700">
                    {t('products.expiryFeatureDisabledNote')}
                  </p>
                ) : null}
              </div>
            </div>
          </div>

          <FormField id="prod-description" label={t('common.description')}>
            <Textarea
              id="prod-description"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              disabled={pending}
            />
          </FormField>

          <FormField id="prod-image" label={t('common.uploadImage')}>
            <FileUpload
              id="prod-image"
              previewUrl={removeImage ? null : defaultValues.imageUrl}
              onFileSelect={(file) => {
                setImageFile(file);
                if (file) setRemoveImage(false);
              }}
              onRemove={() => setRemoveImage(true)}
              uploadLabel={t('common.uploadImage')}
              changeLabel={t('common.changeImage')}
              removeLabel={t('common.removeImage')}
              helperText={t('common.imageHelper')}
              invalidTypeMessage={t('errors.imageUnsupportedType')}
              fileTooLargeMessage={t('errors.imageTooLarge')}
              disabled={pending}
            />
          </FormField>

          <div className="flex flex-wrap items-center justify-end gap-2 pt-2">
            <Button type="button" variant="outline" asChild>
              <Link href={productId ? `/products/${productId}` : '/products'}>
                {t('common.cancel')}
              </Link>
            </Button>
            <Button type="submit" disabled={pending}>
              {pending ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : null}
              <span>{pending ? t('common.saving') : t('common.save')}</span>
            </Button>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}
