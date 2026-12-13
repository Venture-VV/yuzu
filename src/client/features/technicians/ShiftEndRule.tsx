import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { canManageTechnicianPerformance } from '@shared/technician-access';
import { LoadFailed } from '../../components/LoadFailed';
import { Card, Notice, SectionTitle, Segmented, Skeleton } from '../../components/ui';
import { api, errorMessage } from '../../lib/api';
import { useSession } from '../../lib/session';

const url = '/api/admin/technicians/shift-end-rule';
type Rule = { enabled: boolean };

export function ShiftEndRule({ inline = false }: { inline?: boolean }) {
  const session = useSession();
  const allowed = canManageTechnicianPerformance(session.staff);
  const queryKey = ['technician-shift-end', session.store.id] as const;
  const qc = useQueryClient();
  const rule = useQuery({ queryKey, queryFn: () => api.get<Rule>(url), enabled: allowed });
  const update = useMutation({
    mutationFn: (enabled: boolean) => api.put<Rule>(url, { enabled }),
    onSuccess: (value) => {
      qc.setQueryData(queryKey, value);
      void qc.invalidateQueries({ queryKey: ['clockroom'] });
      void qc.invalidateQueries({ queryKey: ['admin', 'rules'] });
    },
    onError: () => void rule.refetch(),
  });
  if (!allowed) return null;
  if (rule.isPending) return <Skeleton className={inline ? 'h-10' : 'h-28'} />;
  if (!rule.data) return <LoadFailed title="班次规则加载失败" onRetry={() => void rule.refetch()} retrying={rule.isFetching} />;
  const control = (
    <Segmented
      ariaLabel="班次结束自动下牌"
      value={rule.data.enabled ? 'on' : 'off'}
      onChange={(value) => update.mutate(value === 'on')}
      options={[
        { value: 'on', label: '开启', disabled: update.isPending },
        { value: 'off', label: '关闭', disabled: update.isPending },
      ]}
    />
  );
  const error = update.isError && <Notice tone="error" title={errorMessage(update.error)} className="mt-2" />;
  if (inline)
    return (
      <div data-testid="tech-shift-end-rule">
        {control}
        {error}
      </div>
    );
  return (
    <Card className="p-5" data-testid="tech-shift-end-rule">
      <SectionTitle aside={control}>班次结束自动下牌</SectionTitle>
      <p className="mt-2 text-[13px] leading-6 text-ink-3">
        开启后，班次到点时空闲的技师立即下牌。已有钟单可继续服务或加钟，期间不接新钟、不参与轮钟，最后一单下钟或结账时自动下牌。下钟时若已跨入下一排班（如次日 00:00
        开始的晚班），技师转为当班，保留技师牌，需手动下牌。关闭时由钟房手动下牌。
      </p>
      {error}
    </Card>
  );
}
