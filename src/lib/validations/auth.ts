import { z } from 'zod';
import { SUPPORTED_LOCALES } from '@/lib/constants/app';

export const appLocaleSchema = z.enum(SUPPORTED_LOCALES);

export const passwordStrengthSchema = z
  .string()
  .min(8, 'validation.passwordMin')
  .max(128, 'validation.passwordMax')
  .refine((val) => /[a-z]/.test(val), 'validation.passwordLowercase')
  .refine((val) => /[A-Z]/.test(val), 'validation.passwordUppercase')
  .refine((val) => /\d/.test(val), 'validation.passwordDigit');

export const loginSchema = z.object({
  email: z.string().trim().email('validation.emailInvalid'),
  password: z.string().min(1, 'validation.required'),
});

export const forgotPasswordSchema = z.object({
  email: z.string().trim().email('validation.emailInvalid'),
});

export const resetPasswordSchema = z
  .object({
    password: passwordStrengthSchema,
    confirmPassword: z.string().min(1, 'validation.required'),
  })
  .refine((data) => data.password === data.confirmPassword, {
    path: ['confirmPassword'],
    message: 'validation.passwordMismatch',
  });

export const changePasswordSchema = z
  .object({
    currentPassword: z.string().min(1, 'validation.required'),
    newPassword: passwordStrengthSchema,
    confirmPassword: z.string().min(1, 'validation.required'),
  })
  .refine((data) => data.newPassword === data.confirmPassword, {
    path: ['confirmPassword'],
    message: 'validation.passwordMismatch',
  });

export type LoginInput = z.infer<typeof loginSchema>;
export type ForgotPasswordInput = z.infer<typeof forgotPasswordSchema>;
export type ResetPasswordInput = z.infer<typeof resetPasswordSchema>;
export type ChangePasswordInput = z.infer<typeof changePasswordSchema>;
