import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Download, RefreshCw, Search } from 'lucide-react';
import { PRICE_TIER_LABELS } from '@shared/catalog';
import { describeCommissionBase } from '@shared/clockroom';
import { normalizeQuery } from '@shared/pinyin-initials';
import { matchesTechnician } from '@shared/technician-admin';
import type { PerformanceRow, TechnicianPerformance } from '@shared/technician-performance';
import { DataTable, type DataColumn } from '../../components/DataTable';
import { EmptyState } from '../../components/EmptyState';
import { LoadFailed } from '../../components/LoadFailed';
import { Money } from '../../components/Money';
import { useActiveSubTab } from '../../components/SubNav';
import { Button, Card, Input, Notice, SectionTitle, Skeleton } from '../../components/ui';
import { api, errorMessage } from '../../lib/api';
import { useLivePoll } from '../../lib/livePoll';
import { useSession } from '../../lib/session';
import { downloadUrl } from '../../lib/utils';
import { PeriodPicker, presetRange, type Period } from '../dashboard/charts';
import { techAdminKey } from './queries';

const endpoint = '/api/technician-admin/performance';

export function PerformanceTab() {
  const { today, staff, store } = useSession();
  const tab = useActiveSubTab();
  const [period, setPeriod] = useState<Period>(() => ({ preset: 'today', ...presetRange('today', today) }));
  const range = period.preset === 'custom' ? period : presetRange(period.preset, today);
  const params = `from=${range.from}&to=${range.to}`;
  const visible = tab === null || tab === 'performance';
  const invalid = range.from > range.to || range.to > today;
  const query = useQuery({
    queryKey: [...techAdminKey, 'performance', staff.id, store.id, range.from, range.to],
    queryFn: () => api.get<TechnicianPerformance>(`${endpoint}?${params}`),
    enabled: visible && !invalid,
  });
  const { refetch } = query;
  useLivePoll(
    async () => {
      if (visible && !invalid) await refetch({ cancelRefetch: false });
    },
    [visible, invalid, refetch],
    { intervalMs: 20_000, delayMs: 20_000 },
  );

  return (
    <div className="min-w-0 space-y-4" data-testid="tech-performance">
      <div className="flex flex-wrap items-center justify-between gap-2 [&_[data-testid=period-picker]>span]:max-w-full [&_input[type=date]]:min-w-0">
        <PeriodPicker value={{ ...period, ...range }} onChange={setPeriod} today={today} />
        <Button size="sm" variant="ghost" icon={<RefreshCw className="size-4" />} disabled={invalid} loading={query.isFetching} onClick={() => void refetch()}>
          刷新
        </Button>
      </div>
      {invalid ? (
        <Notice title="请检查起止日期，最晚可选今天的营业日。" tone="warning" />
      ) : query.isPending ? (
        <Skeleton className="h-64" />
      ) : query.isError ? (
        <LoadFailed title={errorMessage(query.error)} onRetry={() => void refetch()} retrying={query.isFetching} />
      ) : (
        <Results key={`${store.id}-${staff.id}-${params}`} report={query.data} params={params} />
      )}
    </div>
  );
}

function Results({ report, params }: { report: TechnicianPerformance; params: string }) {
  const [text, setText] = useState('');
  const [selection, setSelection] = useState<Set<number>>(new Set());
  const query = normalizeQuery(text);
  const { rows, rules } = report;
  const selected = rows.filter((t) => selection.has(t.id));
  const groups = new Map<string, PerformanceRow[]>();
  for (const row of rows) {
    if (!matchesTechnician(query, row) && !normalizeQuery(row.kind).includes(query)) continue;
    const list = groups.get(row.kind) ?? [];
    list.push(row);
    groups.set(row.kind, list);
  }
  const toggle = (list: PerformanceRow[], on: boolean) => {
    const next = new Set(selection);
    for (const t of list) {
      if (on) next.add(t.id);
      else next.delete(t.id);
    }
    setSelection(next);
  };
  const exportSelected = () => downloadUrl(`${endpoint}.csv?${params}&ids=${selected.map((t) => t.id).join(',')}`);
  const sum = (list: PerformanceRow[], field: 'started' | 'extensions' | 'finished' | 'pending' | 'total') => list.reduce((n, t) => n + t[field], 0);

  const columns: DataColumn<PerformanceRow>[] = [
    {
      key: 'choice',
      header: '勾选',
      cell: (t) => (
        <label className="flex size-11 cursor-pointer items-center justify-center">
          <input
            type="checkbox"
            className="size-4 accent-pine"
            aria-label={`勾选 ${t.techNo} 号 ${t.name}`}
            checked={selection.has(t.id)}
            onChange={(e) => toggle([t], e.target.checked)}
            data-testid={`performance-select-${t.techNo}`}
          />
        </label>
      ),
      align: 'center',
    },
    {
      key: 'name',
      header: '工号 / 技师',
      cell: (t) => (
        <>
          <span className="font-bold">
            {t.techNo} 号 {t.name}
          </span>
          <span className="block text-[12px] text-ink-3">
            {PRICE_TIER_LABELS[t.grade]}
            {t.nickname && ` · ${t.nickname}`}
          </span>
        </>
      ),
    },
    { key: 'started', header: '上钟数量', numeric: true, cell: (t) => t.started },
    { key: 'extensions', header: '其中扩钟', numeric: true, cell: (t) => t.extensions },
    { key: 'finished', header: '已下钟', numeric: true, cell: (t) => t.finished },
    { key: 'pending', header: '其中待结算', numeric: true, cell: (t) => t.pending },
    { key: 'settled', header: '净结账钟数', numeric: true, cell: (t) => t.settled },
    { key: 'amount', header: '项目金额', numeric: true, cell: (t) => <Money cents={t.amount} /> },
    { key: 'base', header: '默认提成', numeric: true, cell: (t) => <Money cents={t.base} /> },
    { key: 'itemBase', header: '项目单设提成', numeric: true, cell: (t) => <Money cents={t.itemBase} /> },
    { key: 'bonus', header: '点钟奖励', numeric: true, cell: (t) => <Money cents={t.bonus} /> },
    { key: 'total', header: '提成合计', numeric: true, cell: (t) => <Money cents={t.total} size="key" className="text-pine" /> },
  ];

  return (
    <>
      <Card className="space-y-3 p-4">
        <div className="flex flex-wrap items-baseline gap-x-5 gap-y-1 text-ink-2">
          <strong className="text-ink">在职 {rows.length} 人</strong>
          <span>
            上钟 {sum(rows, 'started')} 钟（含扩钟 {sum(rows, 'extensions')} 钟）
          </span>
          <span>
            已下钟 {sum(rows, 'finished')} 钟（待结算 {sum(rows, 'pending')} 钟）
          </span>
          <strong className="text-pine">
            提成合计 <Money cents={sum(rows, 'total')} size="key" />
          </strong>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <div className="relative min-w-0 flex-1 basis-60">
            <Search className="pointer-events-none absolute top-1/2 left-3.5 size-4 -translate-y-1/2 text-ink-3" aria-hidden />
            <Input
              className="pl-10"
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder="搜姓名、花名、工号或类型"
              aria-label="搜索提成绩效"
              maxLength={20}
              inputMode="search"
              data-testid="performance-search"
            />
          </div>
          {selected.length > 0 && (
            <Button size="sm" variant="ghost" onClick={() => setSelection(new Set())}>
              清空勾选
            </Button>
          )}
          <Button variant="primary" icon={<Download className="size-4" />} disabled={!selected.length} onClick={exportSelected} data-testid="performance-export">
            导出已选 {selected.length} 人
          </Button>
        </div>
        <p className="text-[13px] text-ink-3">上钟和下钟分别按开始、结束的营业日统计。同一钟单追加的钟数计入扩钟。提成按结账时的规则计算，反结账按原规则冲回，待结算的钟暂不计提成。</p>
        <details className="text-[13px] text-ink-2">
          <summary className="cursor-pointer font-bold">
            后台当前规则 · 默认{describeCommissionBase(rules.base)} · 点钟每钟另奖 <Money cents={rules.designatedBonus} />
          </summary>
          <ul className="mt-2 space-y-1">
            {Object.entries(rules.items).map(([id, rule]) => (
              <li key={id}>
                {report.itemNames[id] ?? `项目 ${id}`} · {describeCommissionBase(rule)}
              </li>
            ))}
            {!Object.keys(rules.items).length && <li>所有项目沿用默认提成。</li>}
          </ul>
        </details>
      </Card>
      {[...groups].map(([kind, list]) => {
        const all = list.every((t) => selection.has(t.id));
        const label = kind || '未设类型';
        return (
          <section key={kind} className="min-w-0 space-y-2">
            <SectionTitle
              className="flex-wrap"
              aside={
                <span className="text-[13px] text-ink-2">
                  提成小计 <Money cents={sum(list, 'total')} size="key" />
                </span>
              }
            >
              <label className="inline-flex min-h-11 cursor-pointer items-center gap-2">
                <input type="checkbox" checked={all} className="size-4 accent-pine" onChange={(e) => toggle(list, e.target.checked)} aria-label={`全选${label}当前结果`} />
                {label} · {list.length} 人
              </label>
            </SectionTitle>
            <DataTable onPage caption={`${label}技师提成绩效`} columns={columns} rows={list} rowKey={(t) => t.id} rowTestId={(t) => `performance-row-${t.techNo}`} />
          </section>
        );
      })}
      {!groups.size && <EmptyState art="search" title={rows.length ? '没有符合条件的技师' : '名册里还没有在职技师'} />}
    </>
  );
}
