'use client';

import * as React from 'react';
import { Check, ChevronsUpDown, Search } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils/cn';

export interface ProductOption {
  id: string;
  sku: string;
  name: string;
  barcodes: string[];
  baseUnitSymbol: string;
  quantityOnHand: string;
  tracksExpiry: boolean;
  isActive: boolean;
}

export interface ProductComboboxProps {
  id?: string;
  options: ProductOption[];
  value: string;
  onChange: (productId: string) => void;
  placeholder: string;
  searchPlaceholder: string;
  emptyMessage: string;
  stockLabel: string;
  closeLabel?: string;
  description?: string;
  disabled?: boolean;
}

export function ProductCombobox({
  id,
  options,
  value,
  onChange,
  placeholder,
  searchPlaceholder,
  emptyMessage,
  stockLabel,
  closeLabel,
  description,
  disabled = false,
}: ProductComboboxProps) {
  const reactId = React.useId();
  const listboxId = `${id ?? reactId}-listbox`;

  const [open, setOpen] = React.useState(false);
  const [query, setQuery] = React.useState('');
  const [activeIndex, setActiveIndex] = React.useState(0);
  const optionRefs = React.useRef<(HTMLButtonElement | null)[]>([]);

  const selected = React.useMemo(
    () => options.find((item) => item.id === value) ?? null,
    [options, value],
  );

  const filtered = React.useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) {
      return options.slice(0, 60);
    }
    return options
      .filter(
        (item) =>
          item.name.toLowerCase().includes(q) ||
          item.sku.toLowerCase().includes(q) ||
          item.barcodes.some((b) => b.toLowerCase().includes(q)),
      )
      .slice(0, 60);
  }, [options, query]);

  const boundedActiveIndex =
    filtered.length === 0 ? -1 : Math.min(Math.max(activeIndex, 0), filtered.length - 1);
  const activeOption = boundedActiveIndex >= 0 ? filtered[boundedActiveIndex] : null;
  const activeOptionId = activeOption ? `${listboxId}-opt-${activeOption.id}` : undefined;

  React.useEffect(() => {
    if (!open || boundedActiveIndex < 0) return;
    optionRefs.current[boundedActiveIndex]?.scrollIntoView({ block: 'nearest' });
  }, [open, boundedActiveIndex]);

  function selectProduct(productId: string) {
    onChange(productId);
    setOpen(false);
    setQuery('');
    setActiveIndex(0);
  }

  function handleSearchKeyDown(event: React.KeyboardEvent<HTMLInputElement>) {
    if (filtered.length === 0) {
      return;
    }

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActiveIndex((prev) => (prev + 1) % filtered.length);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActiveIndex((prev) => (prev - 1 + filtered.length) % filtered.length);
    } else if (event.key === 'Home') {
      event.preventDefault();
      setActiveIndex(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      setActiveIndex(filtered.length - 1);
    } else if (event.key === 'Enter' && activeOption) {
      event.preventDefault();
      selectProduct(activeOption.id);
    }
  }

  function handleOpenChange(nextOpen: boolean) {
    setOpen(nextOpen);
    if (nextOpen) {
      const selectedIdx = filtered.findIndex((item) => item.id === value);
      setActiveIndex(selectedIdx >= 0 ? selectedIdx : 0);
    } else {
      setQuery('');
      setActiveIndex(0);
    }
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogTrigger asChild>
        <Button
          id={id}
          type="button"
          variant="outline"
          disabled={disabled}
          aria-haspopup="dialog"
          aria-expanded={open}
          className="h-10 w-full justify-between font-normal"
        >
          <span className="truncate text-left">
            {selected ? `${selected.sku} — ${selected.name}` : placeholder}
          </span>
          <ChevronsUpDown className="text-muted-foreground h-4 w-4 shrink-0" aria-hidden="true" />
        </Button>
      </DialogTrigger>
      <DialogContent className="max-w-xl" closeLabel={closeLabel}>
        <DialogHeader>
          <DialogTitle>{placeholder}</DialogTitle>
          <DialogDescription className="sr-only">
            {description ?? searchPlaceholder}
          </DialogDescription>
        </DialogHeader>
        <div className="relative">
          <Search
            className="text-muted-foreground pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2"
            aria-hidden="true"
          />
          <Input
            autoFocus
            role="combobox"
            aria-label={searchPlaceholder}
            aria-expanded={open}
            aria-controls={listboxId}
            aria-autocomplete="list"
            aria-activedescendant={activeOptionId}
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setActiveIndex(0);
            }}
            onKeyDown={handleSearchKeyDown}
            placeholder={searchPlaceholder}
            className="pl-9"
          />
        </div>
        <div
          id={listboxId}
          role="listbox"
          aria-label={placeholder}
          className="max-h-72 space-y-1 overflow-y-auto pr-1"
        >
          {filtered.length === 0 ? (
            <p className="text-muted-foreground py-6 text-center text-sm">{emptyMessage}</p>
          ) : (
            filtered.map((item, idx) => {
              const isSelected = item.id === value;
              const isActive = idx === boundedActiveIndex;
              return (
                <button
                  key={item.id}
                  id={`${listboxId}-opt-${item.id}`}
                  ref={(el) => {
                    optionRefs.current[idx] = el;
                  }}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={() => selectProduct(item.id)}
                  className={cn(
                    'border-border hover:bg-secondary flex w-full items-center justify-between gap-3 rounded-md border px-3 py-2.5 text-left text-sm transition-colors',
                    isSelected && 'bg-accent border-primary/40',
                    isActive && 'ring-ring ring-2 ring-offset-1',
                  )}
                >
                  <div className="min-w-0">
                    <p className="text-foreground truncate font-medium">{item.name}</p>
                    <p className="text-muted-foreground truncate text-xs">
                      SKU: {item.sku}
                      {item.barcodes[0] ? ` · ${item.barcodes[0]}` : ''}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <span className="text-muted-foreground text-xs tabular-nums">
                      {stockLabel}: {item.quantityOnHand} {item.baseUnitSymbol}
                    </span>
                    {isSelected ? (
                      <Check className="text-primary h-4 w-4" aria-hidden="true" />
                    ) : null}
                  </div>
                </button>
              );
            })
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
