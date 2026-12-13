import { MessageCircle } from 'lucide-react';

import { cn } from '@/lib/utils';

// Channel marker for the inbox (fork addition, migration 071). WhatsApp
// threads get no badge in the list by default, so the existing look is
// unchanged for single-channel installs; Messenger and Instagram
// threads are marked on the avatar.

export type InboxChannel = 'whatsapp' | 'messenger' | 'instagram';

const STYLE: Record<InboxChannel, { label: string; className: string }> = {
  whatsapp: { label: 'WhatsApp', className: 'bg-emerald-500 text-white' },
  messenger: { label: 'Messenger', className: 'bg-blue-600 text-white' },
  instagram: {
    label: 'Instagram',
    className: 'bg-gradient-to-tr from-amber-400 via-pink-500 to-purple-600 text-white',
  },
};

export function channelLabel(channel: InboxChannel | null | undefined): string {
  return STYLE[channel ?? 'whatsapp']?.label ?? 'WhatsApp';
}

export function ChannelBadge({
  channel,
  showLabel = false,
  className,
}: {
  channel: InboxChannel | null | undefined;
  showLabel?: boolean;
  className?: string;
}) {
  const style = STYLE[channel ?? 'whatsapp'] ?? STYLE.whatsapp;
  if (showLabel) {
    return (
      <span
        className={cn(
          'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium',
          style.className,
          className,
        )}
      >
        <MessageCircle className="size-3" />
        {style.label}
      </span>
    );
  }
  return (
    <span
      title={style.label}
      aria-label={style.label}
      className={cn(
        'inline-flex size-4 items-center justify-center rounded-full ring-2 ring-background',
        style.className,
        className,
      )}
    >
      <MessageCircle className="size-2.5" />
    </span>
  );
}
