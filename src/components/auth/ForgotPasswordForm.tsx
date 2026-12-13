'use client';

import * as React from 'react';
import { zodResolver } from '@hookform/resolvers/zod';
import { ArrowLeft, Loader2 } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { useForm } from 'react-hook-form';
import { FormField } from '@/components/shared/FormField';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { requestPasswordResetAction } from '@/lib/actions/auth';
import type { AppLocale } from '@/lib/constants/app';
import { Link } from '@/lib/i18n/navigation';
import { type ForgotPasswordInput, forgotPasswordSchema } from '@/lib/validations/auth';

export function ForgotPasswordForm() {
  const t = useTranslations();
  const locale = useLocale() as AppLocale;
  const [submitted, setSubmitted] = React.useState(false);

  const {
    register,
    handleSubmit,
    formState: { errors, isSubmitting },
  } = useForm<ForgotPasswordInput>({
    resolver: zodResolver(forgotPasswordSchema),
    defaultValues: { email: '' },
  });

  async function onSubmit(values: ForgotPasswordInput) {
    await requestPasswordResetAction({ email: values.email, locale });
    setSubmitted(true);
  }

  return (
    <form onSubmit={handleSubmit(onSubmit)} className="space-y-4" noValidate>
      {submitted ? (
        <Alert variant="success">
          <AlertDescription>{t('auth.resetEmailSent')}</AlertDescription>
        </Alert>
      ) : null}

      <FormField
        id="forgot-email"
        label={t('auth.emailLabel')}
        required
        error={errors.email?.message ? t(errors.email.message) : undefined}
      >
        <Input
          id="forgot-email"
          type="email"
          autoComplete="email"
          placeholder={t('auth.emailPlaceholder')}
          aria-invalid={Boolean(errors.email)}
          disabled={isSubmitting}
          {...register('email')}
        />
      </FormField>

      <Button type="submit" className="w-full" disabled={isSubmitting}>
        {isSubmitting ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : null}
        <span>{t('auth.sendResetLink')}</span>
      </Button>

      <div className="text-center">
        <Link
          href="/login"
          className="text-muted-foreground hover:text-foreground inline-flex items-center gap-1.5 text-xs font-medium"
        >
          <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
          <span>{t('auth.backToLogin')}</span>
        </Link>
      </div>
    </form>
  );
}
