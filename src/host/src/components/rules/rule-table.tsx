'use client';

import type { ReactNode } from 'react';
import { Pager } from '@cdk/pager';
import { sortControls } from '@cdk/sort';
import { Table, type Column } from '@cdk/table';
import type { RuleActivity } from '@/lib/rules/library-contract';
import { note } from './styles';

const labels = {
  reads:'Most read', applies:'Most triggered', recent:'Most recent',
  useful:'Most helpful votes', cost:'Most repeated text',
};
export type RuleSort = keyof typeof labels;

export function ruleSorting(value:RuleSort, change:(next:RuleSort)=>void) {
  return sortControls<RuleSort>({labels, value, change});
}

export function rulePageOffset(offset:number, total:number, limit:number) {
  return Math.min(offset, Math.max(0, Math.ceil(total/limit)-1)*limit);
}

function columns({value:sort, column}:ReturnType<typeof ruleSorting>):Column[] {
  const metric = sort==='cost' ? 'Reads · Repeated' : sort==='useful' ? 'Reads · Helpful' : 'Reads';
  return [
    {key:'summary', header:'Action', min:152, className:'py-2 pr-4'},
    {key:'condition', header:'Condition', min:144, className:'py-2 pr-4'},
    {key:'applies', ...column('applies','Triggered'), min:86, className:'w-24 pr-3 text-center'},
    {key:'applied', header:'Applied', min:78, className:'w-24 pr-3 text-center'},
    {key:'reads', ...column(sort==='cost'||sort==='useful'?sort:'reads',metric), min:86, className:'w-28 pr-3 text-center'},
    {key:'recent', ...column('recent','Last activity'), min:96, className:'w-36 pr-3 text-center'},
    {key:'tools', label:'Rule actions', header:<span className="sr-only">Rule actions</span>, min:112, className:'w-32'},
  ];
}

export function RuleTable({data, sorting, offset, change, children}:{
  data:RuleActivity; sorting:ReturnType<typeof ruleSorting>; offset:number; change:(offset:number)=>void; children:ReactNode;
}) {
  const {pageSize, total, rules} = data;
  const page = 1+offset/pageSize;
  return <div className="min-w-0">
    <div className="flex flex-wrap items-center justify-between gap-2 py-1">
      <p role="status" className={note+' tabular-nums'}>{offset+1}–{offset+rules.length} of {total} {total===1?'rule':'rules'}</p>
      <Pager label="rules" page={page} total={total} limit={pageSize} change={next=>change((next-1)*pageSize)} />
    </div>
    <Table label="Published rules" storageKey="pcp_rules_columns" resizeAt="xl" columns={columns(sorting)}
      className="block w-full table-fixed text-left text-sm tabular-nums [overflow-wrap:anywhere] xl:table"
      headClassName="sr-only text-xs text-slate-600 max-xl:[&_button]:hidden xl:not-sr-only dark:text-slate-300"
      rowClassName="border-y border-slate-200 bg-slate-50 dark:border-slate-700 dark:bg-slate-950/60"
      bodyClassName="block xl:table-row-group">{children}</Table>
  </div>;
}
