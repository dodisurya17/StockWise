'use client';

import * as React from 'react';
import { zodResolver } from '@hookform/resolvers/zod';
import { Eye, EyeOff, Loader2, ShieldCheck } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { useForm } from 'react-hook-form';
import { toast } from 'sonner';
import { FormField } from '@/components/shared/FormField';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { signInAction } from '@/lib/actions/auth';
import type { AppLocale } from '@/lib/constants/app';
import { Link, useRouter } from '@/lib/i18n/navigation';
import { type LoginInput, loginSchema } from '@/lib/validations/auth';

export interface LoginFormProps {
  callbackError?: string;
}

export function LoginForm({ callbackError }: LoginFormProps) {
  const t = useTranslations();
  const locale = useLocale() as AppLocale;
  const router = useRouter();
  const [showPassword, setShowPassword] = React.useState(false);
  const [serverError, setServerError] = React.useState<string | null>(
    callbackError ? t('auth.callbackError') : null,
  );

  const {
    register,
    handleSubmit,
    formState: { errors, isSubmitting },
  } = useForm<LoginInput>({
    resolver: zodResolver(loginSchema),
    defaultValues: {
      email: '',
      password: '',
    },
  });

  async function onSubmit(values: LoginInput) {
    setServerError(null);
    const result = await signInAction({
      email: values.email,
      password: values.password,
      locale,
    });

    if (!result.ok) {
      setServerError(t(result.messageKey));
      return;
    }

    toast.success(t('auth.signInSuccess'));
    const nextHref = result.data.redirectTo.endsWith('/setup') ? '/setup' : '/dashboard';
    router.replace(nextHref, { locale: result.data.preferredLanguage });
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
        id="login-email"
        label={t('auth.emailLabel')}
        required
        error={errors.email?.message ? t(errors.email.message) : undefined}
      >
        <Input
          id="login-email"
          type="email"
          autoComplete="email"
          placeholder={t('auth.emailPlaceholder')}
          aria-invalid={Boolean(errors.email)}
          disabled={isSubmitting}
          {...register('email')}
        />
      </FormField>

      <FormField
        id="login-password"
        label={t('auth.passwordLabel')}
        required
        error={errors.password?.message ? t(errors.password.message) : undefined}
      >
        <div className="relative">
          <Input
            id="login-password"
            type={showPassword ? 'text' : 'password'}
            autoComplete="current-password"
            placeholder="••••••••"
            aria-invalid={Boolean(errors.password)}
            disabled={isSubmitting}
            className="pr-10"
            {...register('password')}
          />
          <button
            type="button"
            onClick={() => setShowPassword((prev) => !prev)}
            aria-label={showPassword ? t('auth.hidePassword') : t('auth.showPassword')}
            className="text-muted-foreground hover:text-foreground absolute top-1/2 right-2.5 inline-flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-sm"
          >
            {showPassword ? (
              <EyeOff className="h-4 w-4" aria-hidden="true" />
            ) : (
              <Eye className="h-4 w-4" aria-hidden="true" />
            )}
          </button>
        </div>
      </FormField>

      <div className="flex items-center justify-end">
        <Link href="/forgot-password" className="text-primary text-xs font-medium hover:underline">
          {t('auth.forgotPasswordLink')}
        </Link>
      </div>

      <Button type="submit" className="w-full" disabled={isSubmitting}>
        {isSubmitting ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : null}
        <span>{isSubmitting ? t('auth.signingIn') : t('auth.signInButton')}</span>
      </Button>

      <div className="bg-secondary/70 border-border flex items-start gap-2.5 rounded-md border p-3 text-xs">
        <ShieldCheck className="text-primary mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
        <p className="text-muted-foreground leading-relaxed">{t('pages.login.securityNote')}</p>
      </div>
    </form>
  );
}
