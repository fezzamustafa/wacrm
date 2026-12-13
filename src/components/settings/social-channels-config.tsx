'use client';

import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { CheckCircle2, Copy, Loader2, Unplug } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { useAuth } from '@/hooks/use-auth';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { SettingsPanelHead } from './settings-panel-head';
import { ChannelBadge } from '@/components/inbox/channel-badge';

// Settings → Messenger & Instagram (fork addition, migration 071).
// Paste a Page ID + token; the server finds the linked Instagram
// account, subscribes the Page to the app's webhooks and saves both.

interface ChannelInfo {
  channel: 'messenger' | 'instagram';
  external_id: string;
  page_id: string;
  name: string | null;
  username: string | null;
  status: string;
  connected_at: string | null;
}

interface ConfigResponse {
  channels: ChannelInfo[];
  verify_token: string | null;
  webhook_path: string;
  instagram_linked?: boolean;
  error?: string;
}

export function SocialChannelsConfig() {
  const t = useTranslations('Settings.social');
  const { canEditSettings, profileLoading } = useAuth();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [data, setData] = useState<ConfigResponse | null>(null);
  const [pageId, setPageId] = useState('');
  const [token, setToken] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [origin, setOrigin] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/social/config');
      const json = (await res.json()) as ConfigResponse;
      if (res.ok) setData(json);
      else setError(json.error ?? t('loadFailed'));
    } catch {
      setError(t('loadFailed'));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    setOrigin(window.location.origin);
    if (!profileLoading && canEditSettings) void load();
    else if (!profileLoading) setLoading(false);
  }, [profileLoading, canEditSettings, load]);

  const connect = async () => {
    setSaving(true);
    setError(null);
    try {
      const res = await fetch('/api/social/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ page_id: pageId, access_token: token }),
      });
      const json = (await res.json()) as ConfigResponse;
      if (!res.ok) {
        setError(json.error ?? t('connectFailed'));
        return;
      }
      setData(json);
      setToken('');
      toast.success(json.instagram_linked ? t('connectedBoth') : t('connectedMessengerOnly'));
    } catch {
      setError(t('connectFailed'));
    } finally {
      setSaving(false);
    }
  };

  const disconnect = async (channel: ChannelInfo['channel']) => {
    const res = await fetch(`/api/social/config?channel=${channel}`, { method: 'DELETE' });
    if (res.ok) {
      toast.success(t('disconnected'));
      void load();
    } else {
      toast.error(t('disconnectFailed'));
    }
  };

  const copy = (value: string) => {
    void navigator.clipboard.writeText(value).then(() => toast.success(t('copied')));
  };

  if (!profileLoading && !canEditSettings) {
    return (
      <div>
        <SettingsPanelHead title={t('title')} description={t('description')} />
        <Alert>
          <AlertDescription>{t('adminOnly')}</AlertDescription>
        </Alert>
      </div>
    );
  }

  const webhookUrl = origin && data ? `${origin}${data.webhook_path}` : '';

  return (
    <div className="space-y-6">
      <SettingsPanelHead title={t('title')} description={t('description')} />

      {loading ? (
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" /> {t('loading')}
        </div>
      ) : (
        <>
          {data && data.channels.length > 0 && (
            <Card>
              <CardHeader>
                <CardTitle className="text-foreground">{t('connectedTitle')}</CardTitle>
              </CardHeader>
              <CardContent className="space-y-3">
                {data.channels.map((c) => (
                  <div
                    key={c.channel}
                    className="flex items-center justify-between gap-3 rounded-md border border-border p-3"
                  >
                    <div className="flex min-w-0 items-center gap-3">
                      <ChannelBadge channel={c.channel} showLabel />
                      <div className="min-w-0">
                        <p className="truncate text-sm font-medium text-foreground">
                          {c.name ?? c.external_id}
                          {c.username ? ` (@${c.username})` : ''}
                        </p>
                        <p className="text-xs text-muted-foreground">ID {c.external_id}</p>
                      </div>
                      <CheckCircle2 className="size-4 shrink-0 text-emerald-500" />
                    </div>
                    <Button variant="ghost" size="sm" onClick={() => disconnect(c.channel)}>
                      <Unplug className="mr-1 size-4" /> {t('disconnect')}
                    </Button>
                  </div>
                ))}
              </CardContent>
            </Card>
          )}

          <Card>
            <CardHeader>
              <CardTitle className="text-foreground">
                {data?.channels.length ? t('reconnectTitle') : t('connectTitle')}
              </CardTitle>
              <CardDescription>{t('connectDesc')}</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="space-y-2">
                <Label htmlFor="social-page-id">{t('pageId')}</Label>
                <Input
                  id="social-page-id"
                  inputMode="numeric"
                  value={pageId}
                  onChange={(e) => setPageId(e.target.value)}
                  placeholder="1234567890"
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="social-token">{t('token')}</Label>
                <Input
                  id="social-token"
                  type="password"
                  autoComplete="off"
                  value={token}
                  onChange={(e) => setToken(e.target.value)}
                  placeholder="EAAG…"
                />
                <p className="text-xs text-muted-foreground">{t('tokenHint')}</p>
              </div>
              {error && (
                <Alert variant="destructive">
                  <AlertDescription>{error}</AlertDescription>
                </Alert>
              )}
              <Button onClick={connect} disabled={saving || !pageId || !token}>
                {saving && <Loader2 className="mr-2 size-4 animate-spin" />}
                {t('connect')}
              </Button>
            </CardContent>
          </Card>

          {data?.verify_token && (
            <Card>
              <CardHeader>
                <CardTitle className="text-foreground">{t('webhookTitle')}</CardTitle>
                <CardDescription>{t('webhookDesc')}</CardDescription>
              </CardHeader>
              <CardContent className="space-y-3">
                {[
                  { label: t('callbackUrl'), value: webhookUrl },
                  { label: t('verifyToken'), value: data.verify_token },
                ].map((f) => (
                  <div key={f.label} className="space-y-1">
                    <Label>{f.label}</Label>
                    <div className="flex gap-2">
                      <Input readOnly value={f.value} className="font-mono text-xs" />
                      <Button variant="outline" size="icon" onClick={() => copy(f.value)} aria-label={t('copy')}>
                        <Copy className="size-4" />
                      </Button>
                    </div>
                  </div>
                ))}
                <p className="text-xs text-muted-foreground">{t('webhookFields')}</p>
              </CardContent>
            </Card>
          )}
        </>
      )}
    </div>
  );
}
