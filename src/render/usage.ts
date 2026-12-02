import type { MessageKey } from '../i18n/types.ts';
import { t } from '../i18n/index.ts';
import { isLimitReached } from '../types.ts';
import { FIVE_HOUR_WINDOW_MS, SEVEN_DAY_WINDOW_MS, resolveUsagePaces, type UsagePace } from '../usage-pace.ts';
import type { Frame, Layout } from './frame.ts';
import { critical, formatQuotaPercent, label, quotaBar, remainingQuotaBar } from './colors.ts';
import { barLabel, type LabelAlign } from './labels.ts';
import { formatResetTime, formatWindowTime, limitTimeFormat, wallClock } from './time.ts';

interface UsageWindow {
  label: string;
  labelKey?: MessageKey;
  percent: number | null;
  exactRemaining?: number | null;
  resetAt: Date | null;
  windowMs: number;
  pace: UsagePace | null;
  forceLabel?: boolean;
  durationLabel?: string;
}

function formatWindow(f: Frame, layout: Layout, w: UsageWindow, align: LabelAlign): string {
  const display = f.config?.display;
  const colors = f.config?.colors;
  const timeFormat = display?.timeFormat ?? 'relative';
  const decimals = display?.usageDecimals === true;
  const percent = formatQuotaPercent(w.percent, colors, display?.usageValue ?? 'percent', w.pace, w.exactRemaining ?? null, decimals, f.unicode);
  // Only Antigravity sets the exact remaining value, and its full buckets can carry a sliding reset.
  const resetAt = w.exactRemaining === 100 ? null : w.resetAt;
  const reset = formatWindowTime(resetAt, w.windowMs, timeFormat, wallClock(display), f.now);

  if (display?.usageCompact) {
    return reset
      ? `${label(`${w.label}:`, colors)} ${percent} ${label(`(${reset})`, colors)}`
      : `${label(`${w.label}:`, colors)} ${percent}`;
  }

  const elapsedMode = timeFormat === 'elapsed' || timeFormat === 'elapsedAndAbsolute';
  const wording = (display?.showResetLabel ?? true) && !elapsedMode;
  const resetText = reset && wording ? `${t(timeFormat === 'absolute' ? 'format.resets' : 'format.resetsIn')} ${reset}` : reset;
  const styledLabel = w.labelKey ? barLabel(w.labelKey, colors, align) : label(w.label, colors);

  if (display?.usageBarEnabled ?? true) {
    const barReset = layout === 'compact' && timeFormat === 'relative' && reset
      ? `${reset} / ${w.durationLabel ?? w.label}`
      : resetText;
    const barPercent = w.percent ?? 0;
    const bar = (display?.usageValue ?? 'percent') === 'remaining'
      ? remainingQuotaBar(w.exactRemaining ?? (100 - barPercent), barPercent, f.barWidth, colors, w.pace, f.unicode)
      : quotaBar(barPercent, f.barWidth, colors, w.pace, f.unicode);
    const body = `${bar} ${percent}${barReset ? ` (${barReset})` : ''}`;
    return w.forceLabel ? `${styledLabel} ${body}` : body;
  }
  return `${styledLabel} ${percent}${resetText ? ` (${resetText})` : ''}`;
}

function pickActiveLimitReset(usage: NonNullable<Frame['usageData']>, now: number): Date | null {
  const isUnexpired = (resetAt: Date | null): boolean => resetAt == null || resetAt.getTime() > now;
  const fiveActive = usage.fiveHour === 100 && isUnexpired(usage.fiveHourResetAt);
  const sevenActive = usage.sevenDay === 100 && isUnexpired(usage.sevenDayResetAt);
  if (fiveActive && sevenActive) {
    if (usage.fiveHourResetAt && usage.sevenDayResetAt) {
      return usage.fiveHourResetAt.getTime() >= usage.sevenDayResetAt.getTime()
        ? usage.fiveHourResetAt
        : usage.sevenDayResetAt;
    }
    return usage.fiveHourResetAt ?? usage.sevenDayResetAt ?? null;
  }
  if (fiveActive) return usage.fiveHourResetAt ?? null;
  if (sevenActive) return usage.sevenDayResetAt ?? null;
  return null;
}

function limitNotice(f: Frame): string {
  const display = f.config?.display;
  const usage = f.usageData!;
  const format = limitTimeFormat(display?.timeFormat ?? 'relative');
  const resetAt = pickActiveLimitReset(usage, f.now);
  const reset = formatResetTime(resetAt, format, wallClock(display), f.now);
  const warn = f.unicode ? '⚠' : '!';
  if (display?.usageCompact) {
    return critical(`${warn} Limit${reset ? ` (${reset})` : ''}`, f.config?.colors);
  }
  const resetsKey = format === 'absolute' ? 'format.resets' : 'format.resetsIn';
  const suffix = reset ? ((display?.showResetLabel ?? true) ? ` (${t(resetsKey)} ${reset})` : ` (${reset})`) : '';
  return critical(`${warn} ${t('status.limitReached')}${suffix}`, f.config?.colors);
}

export function usageParts(f: Frame, layout: Layout, align: LabelAlign = {}): string[] | null {
  const display = f.config?.display;
  const usage = f.usageData;
  if (display?.showUsage === false || !usage) return null;

  const colors = f.config?.colors;
  const compact = layout === 'compact';
  const usageLabel = barLabel('label.usage', colors, align);
  const withLabel = (part: string): string => `${usageLabel} ${part}`;
  const balance = usage.balanceLabel ?? null;
  const withBalance = (parts: string[]): string[] => (balance ? [...parts, balance] : parts);
  const scopedWindows = display?.showModelScopedUsage === false ? [] : usage.scopedWindows ?? [];
  const hasWindowData = usage.fiveHour !== null || usage.sevenDay !== null || scopedWindows.length > 0;

  if (balance && !hasWindowData) return [withLabel(balance)];

  const paces = resolveUsagePaces(usage, scopedWindows, display, f.now);
  const scoped = scopedWindows.map((w, i) => formatWindow(f, layout, {
    label: w.label,
    percent: w.percent,
    resetAt: w.resetAt,
    windowMs: SEVEN_DAY_WINDOW_MS,
    pace: paces.scoped[i],
    forceLabel: true,
    durationLabel: '7d',
  }, align));

  if (isLimitReached(usage, f.now)) {
    const notice = limitNotice(f);
    return withBalance([compact || display?.usageCompact ? notice : withLabel(notice), ...scoped]);
  }

  const style = display?.quotaStyle ?? 'minimal';
  const hasAgyQuotaTable = (style === 'table' || style === 'models')
    && Boolean(f.agyQuota && (f.agyQuota.models.length > 0 || f.agyQuota.providerQuota));
  if (hasAgyQuotaTable && !paces.alert) {
    return balance ? [compact ? balance : withLabel(balance)] : null;
  }

  const effectiveUsage = Math.max(usage.fiveHour ?? 0, usage.sevenDay ?? 0, ...scopedWindows.map((w) => w.percent ?? 0));
  if (effectiveUsage < (display?.usageThreshold ?? 0) && !paces.alert) {
    return balance ? [compact ? balance : withLabel(balance)] : null;
  }

  const fiveHour = (): string => formatWindow(f, layout, {
    label: '5h',
    percent: usage.fiveHour,
    exactRemaining: usage.fiveHourRemainingExact,
    resetAt: usage.fiveHourResetAt,
    windowMs: FIVE_HOUR_WINDOW_MS,
    pace: paces.fiveHour,
  }, align);

  const sevenDay = (): string => formatWindow(f, layout, {
    label: usage.sevenDayLabel ?? (display?.usageCompact ? '7d' : t('label.weekly')),
    labelKey: usage.sevenDayLabel ? undefined : 'label.weekly',
    percent: usage.sevenDay,
    exactRemaining: usage.sevenDayRemainingExact,
    resetAt: usage.sevenDayResetAt,
    windowMs: SEVEN_DAY_WINDOW_MS,
    pace: paces.sevenDay,
    forceLabel: true,
  }, align);

  if (display?.usageCompact) {
    const windows = [
      usage.fiveHour !== null ? fiveHour() : null,
      usage.sevenDay !== null && (usage.fiveHour === null || paces.showSevenDay) ? sevenDay() : null,
    ].filter((part): part is string => part !== null);
    const parts = [...windows, ...scoped];
    return parts.length > 0 ? withBalance(parts) : null;
  }

  if (usage.fiveHour === null && usage.sevenDay === null) {
    const [first, ...rest] = scoped;
    return first ? withBalance([withLabel(first), ...rest]) : balance ? [withLabel(balance)] : null;
  }

  if (usage.fiveHour === null) {
    const weekly = sevenDay();
    return withBalance([compact ? weekly : withLabel(weekly), ...scoped]);
  }

  const parts = [withLabel(fiveHour())];
  if (paces.showSevenDay) parts.push(sevenDay());
  return withBalance([...parts, ...scoped]);
}
