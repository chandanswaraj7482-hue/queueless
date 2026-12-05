import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { API_BASE_URL } from '../config/api';

export interface OfferBarConfig {
  enabled: boolean;
  icon: string;
  text: string;
  badgeText: string;
  couponCode: string;
  ctaText: string;
  ctaUrl: string;
  bgColor: string;
  textColor: string;
  badgeBgColor: string;
  badgeTextColor: string;
  sticky: boolean;
}

export const OfferBar: React.FC = () => {
  const [config, setConfig] = useState<OfferBarConfig | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    fetch(`${API_BASE_URL}/api/v1/clinics/offer-bar`)
      .then((r) => r.json())
      .then((j) => {
        if (j?.success && j.data) setConfig(j.data);
      })
      .catch(() => {});
  }, []);

  if (!config || !config.enabled) return null;

  const handleCopy = () => {
    if (!config.couponCode) return;
    navigator.clipboard?.writeText(config.couponCode);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <div
      style={{ backgroundColor: config.bgColor || '#0F172A', color: config.textColor || '#FFFFFF' }}
      className={`${config.sticky ? 'sticky top-0 z-[60]' : 'relative z-40'} w-full px-3 py-2 text-xs font-semibold shadow-sm border-b border-white/10`}
    >
      <div className="max-w-7xl mx-auto flex flex-wrap items-center justify-center gap-2 sm:gap-3 text-center">
        {config.icon && <span className="text-sm leading-none">{config.icon}</span>}
        <span className="font-bold tracking-tight">{config.text}</span>
        {config.badgeText && (
          <button
            type="button"
            onClick={handleCopy}
            title={config.couponCode ? 'Click to copy coupon code' : undefined}
            style={{
              backgroundColor: config.badgeBgColor || '#10B981',
              color: config.badgeTextColor || '#FFFFFF',
            }}
            className="px-2.5 py-0.5 rounded-full text-[11px] font-black tracking-wider uppercase shadow-xs hover:opacity-90 transition-opacity cursor-pointer"
          >
            {copied ? '✓ COPIED!' : config.badgeText}
          </button>
        )}
        {config.ctaText && config.ctaUrl && (
          config.ctaUrl.startsWith('http') ? (
            <a
              href={config.ctaUrl}
              target="_blank"
              rel="noreferrer"
              className="underline underline-offset-2 font-black hover:opacity-80 ml-1"
            >
              {config.ctaText}
            </a>
          ) : (
            <Link
              to={config.ctaUrl}
              className="underline underline-offset-2 font-black hover:opacity-80 ml-1"
            >
              {config.ctaText}
            </Link>
          )
        )}
      </div>
    </div>
  );
};
