import { ShieldCheck } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { StatusBadge } from '@/components/shared/StatusBadge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';

export default function LoginPage() {
  const t = useTranslations();

  return (
    <Card className="w-full max-w-md">
      <CardHeader className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <CardTitle className="text-lg">{t('pages.login.title')}</CardTitle>
          <StatusBadge tone="neutral" label={t('status.pending')} />
        </div>
        <CardDescription>{t('pages.login.description')}</CardDescription>
      </CardHeader>
      <CardContent>
        <div className="bg-secondary/70 border-border flex items-start gap-3 rounded-md border p-3.5 text-sm">
          <ShieldCheck className="text-primary mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <p className="text-muted-foreground leading-relaxed">{t('pages.login.securityNote')}</p>
        </div>
      </CardContent>
    </Card>
  );
}
