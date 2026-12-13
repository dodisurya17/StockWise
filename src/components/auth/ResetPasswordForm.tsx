'use client';

import * as React from 'react';
import { zodResolver } from '@hookform/resolvers/zod';
import { Loader2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useForm } from 'react-hook-form';
import { toast } from 'sonner';
import { FormField } from '@/components/shared/FormField';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { resetPasswordAction } from '@/lib/actions/auth';
import { useRouter } from '@/lib/i18n/navigation';
import { type ResetPasswordInput, resetPasswordSchema } from '@/lib/validations/auth';

export function ResetPasswordForm() {
  const t = useTranslations();
  const router = useRouter();
  const [serverError, setServerError] = React.useState<string | null>(null);

  const {
    register,
    handleSubmit,
    formState: { errors, isSubmitting },
  } = useForm<ResetPasswordInput>({
    resolver: zodResolver(resetPasswordSchema),
    defaultValues: { password: '', confirmPassword: '' },
  });

  async function onSubmit(values: ResetPasswordInput) {
    setServerError(null);
    const result = await resetPasswordAction(values);

    if (!result.ok) {
      setServerError(t(result.messageKey));
      return;
    }

    toast.success(t('auth.passwordUpdated'));
    router.replace('/login');
    router.refresh();
  }

  return (
    <form onSubmit={handleSubmit(onSubmit)} className="space-y-4" noValidate>
      {serverError ? (
        <Alert variant="destructive">
          <AlertDescription>{serverError}</AlertDescription>
        </Alert>
      ) : null}

      <FormField
        id="reset-password"
        label={t('auth.newPasswordLabel')}
        required
        description={t('auth.passwordRequirements')}
        error={errors.password?.message ? t(errors.password.message) : undefined}
      >
        <Input
          id="reset-password"
          type="password"
          autoComplete="new-password"
          aria-invalid={Boolean(errors.password)}
          disabled={isSubmitting}
          {...register('password')}
        />
      </FormField>

      <FormField
        id="reset-confirm-password"
        label={t('auth.confirmPasswordLabel')}
        required
        error={errors.confirmPassword?.message ? t(errors.confirmPassword.message) : undefined}
      >
        <Input
          id="reset-confirm-password"
          type="password"
          autoComplete="new-password"
          aria-invalid={Boolean(errors.confirmPassword)}
          disabled={isSubmitting}
          {...register('confirmPassword')}
        />
      </FormField>

      <Button type="submit" className="w-full" disabled={isSubmitting}>
        {isSubmitting ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : null}
        <span>{t('auth.updatePasswordButton')}</span>
      </Button>
    </form>
  );
}
