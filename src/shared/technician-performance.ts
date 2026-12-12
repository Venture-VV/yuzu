import type { CommissionRules } from './clockroom';
import type { Technician } from './technicians';

/** 只取名册中展示需要的字段，不带个人备注、客人或原账单。 */
export interface PerformanceRow extends Pick<Technician, 'id' | 'techNo' | 'name' | 'nickname' | 'kind' | 'grade'> {
  started: number;
  extensions: number;
  finished: number;
  pending: number;
  settled: number;
  amount: number;
  base: number;
  itemBase: number;
  bonus: number;
  total: number;
}

export interface TechnicianPerformance {
  from: string;
  to: string;
  rows: PerformanceRow[];
  rules: CommissionRules;
  itemNames: Record<string, string>;
}
