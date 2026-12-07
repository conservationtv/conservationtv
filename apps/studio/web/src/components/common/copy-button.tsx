import { useState, type FC } from 'react';
import { CheckIcon, CopyIcon } from '@phosphor-icons/react';
import { Button } from '@conservationtv/ui/components/button';

const COPIED_MS = 1_500;

export interface CopyButtonProps {
  value: string;
  label: string;
}

export const CopyButton: FC<CopyButtonProps> = ({ value, label }) => {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    await navigator.clipboard.writeText(value);
    setCopied(true);
    setTimeout(() => setCopied(false), COPIED_MS);
  };
  return (
    <Button variant="ghost" size="icon-xs" aria-label={label} onClick={copy}>
      {copied ? <CheckIcon /> : <CopyIcon />}
    </Button>
  );
};
