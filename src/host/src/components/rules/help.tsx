'use client';

import { HelpTip, type HelpTipProps } from '@cdk/help';
import { createPortal } from 'react-dom';
import { Info } from 'lucide-react';
import { button, focus, primary, touchTarget } from './styles';

// Neither source labels nor their explanations should enter the selected prompt.
const portal: HelpTipProps['portal'] = panel => createPortal(panel, document.body);
type HelpProps = Pick<HelpTipProps, 'name' | 'children' | 'mode'> & { label?: string };

export function Help({ name, label, children, mode }: HelpProps) {
  const trigger = mode ? name : label ? <>
    <span aria-hidden data-label={label} className="line-clamp-2 min-w-0 whitespace-normal [overflow-wrap:anywhere] before:content-[attr(data-label)]" />
    <Info size={16} className="shrink-0" aria-hidden />
  </> : <Info size={17} aria-hidden />;
  return <HelpTip name={name} trigger={trigger} mode={mode} portal={portal}
    className={mode ? (mode.selected ? primary : button) :
      (label ? 'flex min-h-11 w-full select-none items-center justify-between gap-2 rounded-t-md px-3 py-2 text-left font-sans text-xs font-semibold leading-5 hover:bg-black/5 dark:hover:bg-white/10' :
      'inline-flex min-h-9 min-w-9 shrink-0 items-center justify-center rounded-md text-sky-800 hover:bg-sky-100 dark:text-sky-300 dark:hover:bg-sky-900 '+touchTarget) + focus}
    panelClassName="z-[90] w-[calc(100vw_-_1rem)] max-w-sm space-y-2 rounded-lg border border-slate-300 bg-white p-3 text-sm leading-5 text-slate-900 shadow-xl dark:border-slate-600 dark:bg-slate-800 dark:text-slate-50">
    {children}
  </HelpTip>;
}
