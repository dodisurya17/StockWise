import { z } from 'zod';
import { SUPPORTED_CURRENCIES, SUPPORTED_LOCALES } from '@/lib/constants/app';
import { V1_FEATURE_KEYS } from '@/lib/constants/features';

export const localeSchema = z.enum(SUPPORTED_LOCALES);

export const currencyCodeSchema = z.enum(SUPPORTED_CURRENCIES);

export const featureKeySchema = z.enum(V1_FEATURE_KEYS);

export const uuidSchema = z.string().uuid();

export const paginationSchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});
