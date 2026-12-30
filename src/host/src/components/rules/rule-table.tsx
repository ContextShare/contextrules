'use client';

import type { ReactNode } from 'react';
import { Pager } from '@cdk/pager';
import { Table, type Column } from '@cdk/table';
import type { RuleActivity } from '@/lib/rules/library-contract';
import { note } from './styles';

export function rulePageOffset(offset:number, total:number, limit:number) {
  return Math.min(offset, Math.max(0, Math.ceil(total/limit)-1)*limit);
}

function columns(sort:string):Column[] {
  const metric = sort==='cost' ? 'Reads · Repeated' : sort==='useful' ? 'Reads · Helpful' : 'Reads';
  return [
    {key:'summary', header:'Action', min:152, className:'py-2 pr-4'},
    {key:'condition', header:'Condition', min:144, className:'py-2 pr-4'},
    {key:'applies', header:'Triggered', min:86, className:'w-24 pr-3 text-center', sort:sort==='applies'?'descending':undefined},
    {key:'applied', header:'Applied', min:78, className:'w-24 pr-3 text-center'},
    {key:'reads', header:metric, min:86, className:'w-28 pr-3 text-center',
      sort:['reads','cost','useful'].includes(sort)?'descending':undefined},
    {key:'recent', header:'Last activity', min:96, className:'w-36 pr-3 text-center', sort:sort==='recent'?'descending':undefined},
    {key:'tools', label:'Rule actions', header:<span className="sr-only">Rule actions</span>, min:112, className:'w-32'},
  ];
}

export function RuleTable({data, sort, offset, change, children}:{
  data:RuleActivity; sort:string; offset:number; change:(offset:number)=>void; children:ReactNode;
}) {
  const {pageSize, total, rules} = data;
  const page = 1+offset/pageSize;
  return <div className="min-w-0">
    <div className="flex flex-wrap items-center justify-between gap-2 py-1">
      <p role="status" className={note+' tabular-nums'}>{offset+1}–{offset+rules.length} of {total} {total===1?'rule':'rules'}</p>
      <Pager label="rules" page={page} total={total} limit={pageSize} change={next=>change((next-1)*pageSize)} />
    </div>
    <Table label="Published rules" storageKey="pcp_rules_columns" resizeAt="xl" columns={columns(sort)}
      className="block w-full table-fixed text-left text-sm tabular-nums [overflow-wrap:anywhere] xl:table"
      headClassName="sr-only text-xs text-slate-600 xl:not-sr-only dark:text-slate-300"
      rowClassName="border-y border-slate-200 bg-slate-50 dark:border-slate-700 dark:bg-slate-950/60"
      bodyClassName="block xl:table-row-group">{children}</Table>
  </div>;
}
