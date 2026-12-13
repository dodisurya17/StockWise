'use client';

import * as React from 'react';
import { Loader2, Pencil, Plus } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { FormField } from '@/components/shared/FormField';
import { StatusBadge } from '@/components/shared/StatusBadge';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select } from '@/components/ui/select';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { createUnitAction, updateUnitAction } from '@/lib/actions/settings';
import { UNIT_DIMENSIONS, type UnitDimension } from '@/lib/constants/presets';
import { useRouter } from '@/lib/i18n/navigation';

export interface UnitRecord {
  id: string;
  name: string;
  code: string;
  symbol: string;
  dimension: UnitDimension;
  allowsDecimal: boolean;
  isActive: boolean;
}

export interface UnitsManagerProps {
  units: UnitRecord[];
  defaultUnitId: string | null;
}

export function UnitsManager({ units, defaultUnitId }: UnitsManagerProps) {
  const t = useTranslations();
  const router = useRouter();

  const [open, setOpen] = React.useState(false);
  const [editing, setEditing] = React.useState<UnitRecord | null>(null);
  const [pending, setPending] = React.useState(false);

  const [name, setName] = React.useState('');
  const [code, setCode] = React.useState('');
  const [symbol, setSymbol] = React.useState('');
  const [dimension, setDimension] = React.useState<UnitDimension>('count');
  const [allowsDecimal, setAllowsDecimal] = React.useState(false);
  const [isActive, setIsActive] = React.useState(true);

  function openCreate() {
    setEditing(null);
    setName('');
    setCode('');
    setSymbol('');
    setDimension('count');
    setAllowsDecimal(false);
    setIsActive(true);
    setOpen(true);
  }

  function openEdit(unit: UnitRecord) {
    setEditing(unit);
    setName(unit.name);
    setCode(unit.code);
    setSymbol(unit.symbol);
    setDimension(unit.dimension);
    setAllowsDecimal(unit.allowsDecimal);
    setIsActive(unit.isActive);
    setOpen(true);
  }

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    setPending(true);

    const payload = {
      name,
      code,
      symbol,
      dimension,
      allowsDecimal,
      isActive,
    };

    const res = editing
      ? await updateUnitAction(editing.id, payload)
      : await createUnitAction(payload);

    setPending(false);

    if (!res.ok) {
      toast.error(t(res.messageKey));
      return;
    }

    toast.success(t(res.messageKey ?? 'units.updatedToast'));
    setOpen(false);
    router.refresh();
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-foreground text-base font-semibold">{t('units.title')}</h3>
        <Button type="button" size="sm" onClick={openCreate}>
          <Plus className="h-4 w-4" aria-hidden="true" />
          <span>{t('units.addUnit')}</span>
        </Button>
      </div>

      <div className="border-border overflow-hidden rounded-lg border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t('units.name')}</TableHead>
              <TableHead>{t('units.code')}</TableHead>
              <TableHead>{t('units.symbol')}</TableHead>
              <TableHead>{t('units.dimension')}</TableHead>
              <TableHead>{t('units.allowsDecimal')}</TableHead>
              <TableHead>{t('common.status')}</TableHead>
              <TableHead className="text-right">{t('common.actions')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {units.map((unit) => {
              const isDefault = unit.id === defaultUnitId;
              return (
                <TableRow key={unit.id}>
                  <TableCell className="font-medium">
                    <div className="flex flex-wrap items-center gap-2">
                      <span>{unit.name}</span>
                      {isDefault ? <Badge variant="info">{t('units.defaultBadge')}</Badge> : null}
                    </div>
                  </TableCell>
                  <TableCell className="font-mono text-xs">{unit.code}</TableCell>
                  <TableCell>{unit.symbol}</TableCell>
                  <TableCell>{t(`units.dimensions.${unit.dimension}`)}</TableCell>
                  <TableCell>{unit.allowsDecimal ? t('common.yes') : t('common.no')}</TableCell>
                  <TableCell>
                    <StatusBadge
                      tone={unit.isActive ? 'success' : 'neutral'}
                      label={unit.isActive ? t('common.active') : t('common.inactive')}
                    />
                  </TableCell>
                  <TableCell className="text-right">
                    <Button type="button" variant="ghost" size="sm" onClick={() => openEdit(unit)}>
                      <Pencil className="h-4 w-4" aria-hidden="true" />
                      <span>{t('common.edit')}</span>
                    </Button>
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </div>

      <Dialog open={open} onOpenChange={(next) => !pending && setOpen(next)}>
        <DialogContent closeLabel={t('common.close')}>
          <DialogHeader>
            <DialogTitle>{editing ? t('units.editUnit') : t('units.addUnit')}</DialogTitle>
          </DialogHeader>
          <form onSubmit={handleSubmit} className="space-y-4">
            <FormField id="unit-name" label={t('units.name')} required>
              <Input
                id="unit-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                required
                disabled={pending}
              />
            </FormField>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <FormField id="unit-code" label={t('units.code')} required>
                <Input
                  id="unit-code"
                  value={code}
                  onChange={(e) => setCode(e.target.value)}
                  required
                  disabled={pending}
                />
              </FormField>
              <FormField id="unit-symbol" label={t('units.symbol')} required>
                <Input
                  id="unit-symbol"
                  value={symbol}
                  onChange={(e) => setSymbol(e.target.value)}
                  required
                  disabled={pending}
                />
              </FormField>
            </div>

            <FormField id="unit-dimension" label={t('units.dimension')} required>
              <Select
                id="unit-dimension"
                value={dimension}
                onChange={(e) => setDimension(e.target.value as UnitDimension)}
                disabled={pending}
              >
                {UNIT_DIMENSIONS.map((d) => (
                  <option key={d} value={d}>
                    {t(`units.dimensions.${d}`)}
                  </option>
                ))}
              </Select>
            </FormField>

            <div className="flex items-center gap-2">
              <Checkbox
                id="unit-decimal"
                checked={allowsDecimal}
                onChange={(e) => setAllowsDecimal(e.target.checked)}
                disabled={pending}
              />
              <Label htmlFor="unit-decimal">{t('units.allowsDecimal')}</Label>
            </div>

            {editing ? (
              <div className="flex items-center gap-2">
                <Checkbox
                  id="unit-active"
                  checked={isActive}
                  onChange={(e) => setIsActive(e.target.checked)}
                  disabled={pending || editing.id === defaultUnitId}
                />
                <Label htmlFor="unit-active">{t('common.active')}</Label>
              </div>
            ) : null}

            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => setOpen(false)}
                disabled={pending}
              >
                {t('common.cancel')}
              </Button>
              <Button type="submit" disabled={pending}>
                {pending ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : null}
                <span>{t('common.save')}</span>
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
