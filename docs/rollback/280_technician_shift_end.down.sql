-- 回滚 280_technician_shift_end.sql。停服备份后执行。保留历史钟房日志和已有上牌状态。
BEGIN;
ALTER TABLE technician_status DROP COLUMN IF EXISTS shift_result, DROP COLUMN IF EXISTS duty_date;
DELETE FROM store_settings WHERE key = 'technician_shift_end_rule';
DELETE FROM settings WHERE key = 'technician_shift_end_rule';
DELETE FROM schema_migrations WHERE version = '280_technician_shift_end.sql';
COMMIT;
