-- 停服备份后执行。已有新入口预约时拒绝回滚，避免丢失客人登记信息。
BEGIN;
LOCK TABLE bookings IN ACCESS EXCLUSIVE MODE;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM bookings WHERE technician_booking IS NOT NULL) THEN
    RAISE EXCEPTION '已有技师管理预约，不能移除预约资料，请保留迁移 281';
  END IF;
END $$;
ALTER TABLE bookings DROP CONSTRAINT bookings_technician_target;
ALTER TABLE bookings ADD CHECK (kind <> 'technician' OR (item_id IS NOT NULL AND space_id IS NULL AND room_type_id IS NULL));
ALTER TABLE bookings DROP COLUMN technician_booking;
DELETE FROM schema_migrations WHERE version = '281_technician_bookings.sql';
COMMIT;
