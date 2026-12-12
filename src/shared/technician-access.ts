import type { Role } from './permissions';
import type { PositionKey } from './positions';

/** 只认店总和保健部负责人。普通钟房权限、其他部门负责人或店主权限不能代替这两个身份。 */
export function canManageTechnicianPerformance(staff: { role: Role; position?: PositionKey | null }): boolean {
  return staff.role === 'store_manager' || staff.position === 'wellness.lead';
}
