-- 先停服务、备份。若已有呼叫记录，保留明细并拒绝直接删除。
BEGIN;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM room_service_calls) THEN
    RAISE EXCEPTION '请先归档包房呼叫并核对未关闭的呼叫';
  END IF;
END $$;
DROP TRIGGER notify_clock_event ON technician_events;
DROP TRIGGER notify_technician_roster ON technicians;
DROP TRIGGER notify_technician_group ON technician_groups;
DROP TABLE room_service_calls;
DROP FUNCTION notify_technician_change();
DELETE FROM schema_migrations WHERE version = '282_room_service_calls.sql';
COMMIT;
