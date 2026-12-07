import { useState, type FC } from 'react';

import { CopyButton } from '@/components/common/copy-button';
import { StatusLabel, type Status } from '@/components/common/status';
import { formatDate, formatDateTime, formatRelative } from '@/lib/format';

interface GatewayTls {
  hostname: string;
  address: string | null;
  issuedAt: string | null;
  notAfter: string | null;
  attemptedAt: string | null;
  error: string | null;
}

interface CertificateStanding {
  status: Status;
  words: string;
}

function standingOf(tls: GatewayTls, now: number): CertificateStanding {
  if (tls.notAfter !== null && Date.parse(tls.notAfter) > now) {
    return { status: 'ok', words: `Certificate until ${formatDate(tls.notAfter)}` };
  }
  if (tls.notAfter !== null)
    return { status: 'failing', words: `Certificate expired ${formatRelative(tls.notAfter, now)}` };
  if (tls.error !== null) return { status: 'failing', words: 'No certificate yet' };
  return { status: 'unknown', words: 'Issuing a certificate' };
}

export interface GatewayHostnameProps {
  /** The gateway's hostname and certificate: null until it has been given one. */
  tls: GatewayTls | null;
}

export const GatewayHostname: FC<GatewayHostnameProps> = ({ tls }) => {
  const [now] = useState(Date.now);
  if (!tls) {
    return (
      <p className="text-custom-12 text-custom-text-secondary">
        No hostname yet. The studio gives it one when its agent next asks for its configuration.
      </p>
    );
  }
  const standing = standingOf(tls, now);
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
        <span className="flex min-w-0 items-center gap-1">
          <span className="truncate font-mono text-custom-12 text-foreground" title={tls.hostname}>
            {tls.hostname}
          </span>
          <CopyButton value={tls.hostname} label="Copy hostname" />
        </span>
        <StatusLabel status={standing.status}>{standing.words}</StatusLabel>
        {tls.address !== null && (
          <span className="text-custom-12 text-custom-text-secondary">Points at {tls.address}</span>
        )}
      </div>
      {tls.error !== null && tls.attemptedAt !== null && (
        <p className="text-custom-12 text-destructive" title={formatDateTime(tls.attemptedAt)}>
          Last attempt {formatRelative(tls.attemptedAt, now)} failed: {tls.error}
        </p>
      )}
    </div>
  );
};
